//! A latest-state publisher for one *active period*. Each period has its own
//! session id and sequence; leaving it publishes `offline` and disconnects so
//! a passive agent holds no connection and sends no keepalives.
use crate::{
    config::Config,
    idle::Sampler,
    state::{Availability, ChangeNotification, Observations, Snapshot, classify},
};
use anyhow::{Result, ensure};
use rumqttc::{AsyncClient, Event, EventLoop, LastWill, MqttOptions, Packet, QoS, Transport};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

/// A longer keepalive than the Linux agent: fewer radio wakeups on battery.
/// The broker notices a vanished client after 1.5 times this (the Last Will).
const KEEPALIVE: Duration = Duration::from_secs(45);

struct Broker {
    client: AsyncClient,
    events: EventLoop,
    queued: u64,
    acknowledged: u64,
}
impl Broker {
    fn new(config: &Config, session: &str) -> Result<Self> {
        let mut options = MqttOptions::new(
            format!("lugn-{}", config.device_id),
            &config.mqtt_host,
            config.mqtt_port,
        );
        options
            .set_clean_session(true)
            .set_keep_alive(KEEPALIVE)
            .set_inflight(1)
            .set_max_packet_size(262144, 262144);
        if let Some(user) = &config.mqtt_username {
            options.set_credentials(user, config.mqtt_password.as_deref().unwrap_or(""));
        }
        // Plain TCP: the broker is on the home LAN. TLS is a follow-up.
        options.set_transport(Transport::Tcp);
        options.set_last_will(LastWill::new(
            config.topic("availability"),
            availability(config, session, "offline")?,
            QoS::AtLeastOnce,
            true,
        ));
        let (client, mut events) = AsyncClient::new(options, 8);
        events.network_options.set_connection_timeout(5);
        Ok(Self {
            client,
            events,
            queued: 0,
            acknowledged: 0,
        })
    }
    async fn poll(&mut self) -> Result<Event> {
        let event = self.events.poll().await?;
        if matches!(event, Event::Incoming(Packet::PubAck(_))) {
            self.acknowledged += 1;
        }
        Ok(event)
    }
    async fn publish(&mut self, topic: String, payload: Vec<u8>, retain: bool) -> Result<()> {
        ensure!(
            payload.len() <= 256 * 1024 - 1024,
            "telemetry exceeds MQTT payload budget"
        );
        self.client
            .publish(topic, QoS::AtLeastOnce, retain, payload)
            .await?;
        self.queued += 1;
        let target = self.queued;
        tokio::time::timeout(Duration::from_secs(10), async {
            while self.acknowledged < target {
                self.poll().await?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        Ok(())
    }
}
fn availability(c: &Config, session: &str, status: &str) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&Availability {
        schema_version: 1,
        device_id: c.device_id.clone(),
        session_id: session.into(),
        status: status.into(),
    })?)
}
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
pub fn snapshot(
    c: &Config,
    session: &str,
    sequence: &mut u64,
    reason: &str,
    mut observations: Observations,
    sampler: &dyn Sampler,
) -> Result<Snapshot> {
    *sequence += 1;
    ensure!(*sequence <= 9_007_199_254_740_991, "sequence exhausted");
    if let Some(device) = &mut observations.device {
        device.input_idle_ms = sampler.input_idle_ms();
        if let Some(awake) = sampler.display_awake() {
            device.display_awake = Some(awake);
        }
    }
    Ok(Snapshot {
        schema_version: 1,
        device_id: c.device_id.clone(),
        session_id: session.into(),
        sequence: *sequence,
        timestamp_ms: now_ms(),
        reason: reason.into(),
        heartbeat_interval_ms: c.heartbeat_secs * 1000,
        inference: classify(
            &observations,
            &c.gaming_app_ids,
            &c.video_app_ids,
            &c.music_app_ids,
        ),
        observations,
    })
}
async fn connected(
    b: &mut Broker,
    c: &Config,
    session: &str,
    states: &mut watch::Receiver<Observations>,
    sampler: &Arc<dyn Sampler>,
    sequence: &mut u64,
    connected_once: &mut bool,
) -> Result<()> {
    loop {
        if matches!(b.poll().await?, Event::Incoming(Packet::ConnAck(_))) {
            break;
        }
    }
    let initial_reason = if *connected_once {
        "reconnect"
    } else {
        "startup"
    };
    *connected_once = true;
    b.publish(
        c.topic("availability"),
        availability(c, session, "online")?,
        true,
    )
    .await?;
    let mut last = states.borrow_and_update().clone();
    let first = snapshot(
        c,
        session,
        sequence,
        initial_reason,
        last.clone(),
        &**sampler,
    )?;
    b.publish(c.topic("state"), serde_json::to_vec(&first)?, true)
        .await?;
    let interval = Duration::from_secs(c.heartbeat_secs);
    let debounce = Duration::from_millis(c.debounce_ms);
    let mut deadline = tokio::time::Instant::now() + interval;
    loop {
        enum Work {
            Change,
            Heartbeat,
        }
        let work = tokio::select! {
            result = states.changed() => { result?; Work::Change },
            _ = tokio::time::sleep_until(deadline) => Work::Heartbeat,
            result = b.poll() => { result?; continue; }
        };
        let reason = match work {
            Work::Change => {
                // A burst (app switch + audio + media) becomes one publication.
                let burst_end = tokio::time::Instant::now() + Duration::from_secs(1);
                loop {
                    tokio::select! {
                        result = states.changed() => { result?; if tokio::time::Instant::now() >= burst_end { break; } },
                        _ = tokio::time::sleep(debounce) => break,
                        result = b.poll() => { result?; }
                    }
                }
                "change"
            }
            Work::Heartbeat => "heartbeat",
        };
        let current = states.borrow_and_update().clone();
        if reason == "change" && current == last {
            continue;
        }
        let message = snapshot(c, session, sequence, reason, current.clone(), &**sampler)?;
        b.publish(c.topic("state"), serde_json::to_vec(&message)?, true)
            .await?;
        if reason == "change" {
            let notification = ChangeNotification {
                schema_version: 1,
                device_id: c.device_id.clone(),
                session_id: session.into(),
                sequence: message.sequence,
                timestamp_ms: message.timestamp_ms,
                r#type: "state_changed".into(),
            };
            b.publish(c.topic("events"), serde_json::to_vec(&notification)?, false)
                .await?;
        }
        last = current;
        deadline = tokio::time::Instant::now() + interval;
    }
}
/// Runs until `shutdown` completes, then publishes `offline` and disconnects.
/// Reconnects with bounded backoff while the broker is unreachable.
pub async fn run(
    c: Config,
    mut states: watch::Receiver<Observations>,
    sampler: Arc<dyn Sampler>,
    session: String,
    shutdown: impl Future<Output = ()>,
) -> Result<()> {
    let mut sequence = 0;
    let mut connected_once = false;
    let mut retry = Duration::from_secs(1);
    tokio::pin!(shutdown);
    loop {
        let mut broker = Broker::new(&c, &session)?;
        let start = tokio::time::Instant::now();
        tokio::select! {
            result = connected(&mut broker, &c, &session, &mut states, &sampler, &mut sequence, &mut connected_once) => {
                // Error text names the failure (refused, not authorized, timeout), never a credential.
                if let Err(error) = result { eprintln!("MQTT connection lost/unavailable ({error}); retrying"); }
            }
            _ = &mut shutdown => {
                let _ = tokio::time::timeout(Duration::from_secs(3), async {
                    broker.publish(c.topic("availability"), availability(&c, &session, "offline")?, true).await?;
                    broker.client.disconnect().await?;
                    loop { if matches!(broker.poll().await?, Event::Outgoing(rumqttc::Outgoing::Disconnect)) { break; } }
                    Ok::<_, anyhow::Error>(())
                }).await;
                return Ok(());
            }
        }
        // A connection that lived a while resets the backoff.
        if start.elapsed() > Duration::from_secs(30) {
            retry = Duration::from_secs(1);
        }
        tokio::select! {
            _ = tokio::time::sleep(retry) => {}
            _ = &mut shutdown => return Ok(()),
        }
        retry = (retry * 2).min(Duration::from_secs(60));
    }
}
