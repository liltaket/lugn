//! The coordinator: turns signals into modes, modes into "collectors on/off"
//! and "publisher up/down". Portable; tested with a fake platform and publisher.
use crate::{
    config::Config,
    home::HomeRule,
    idle::Sampler,
    mode::{Mode, ModeMachine},
    platform::{Platform, Signal},
    state::{Device, Event, Observations},
};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{
    mpsc::{UnboundedReceiver, UnboundedSender},
    oneshot, watch,
};
use tokio::task::JoinHandle;

/// Starts a publisher for one active period; it ends when `stop` fires.
pub type Spawn = Box<
    dyn Fn(
            Config,
            watch::Receiver<Observations>,
            Arc<dyn Sampler>,
            String,
            oneshot::Receiver<()>,
        ) -> JoinHandle<()>
        + Send
        + Sync,
>;
/// How long collectors get to report their first values before connecting.
const SETTLE: Duration = Duration::from_millis(1200);

struct Running {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}
fn fresh(form: Option<String>) -> Observations {
    Observations {
        device: Some(Device {
            form,
            ..Device::default()
        }),
        ..Observations::default()
    }
}
#[allow(clippy::too_many_arguments)]
pub async fn run(
    config: Config,
    rule: Option<HomeRule>,
    platform: Arc<dyn Platform>,
    mut signals: UnboundedReceiver<Signal>,
    mut events: UnboundedReceiver<Event>,
    idle_events: UnboundedSender<Event>,
    spawn: Spawn,
    shutdown: impl Future<Output = ()>,
) {
    tokio::pin!(shutdown);
    // LUGN_TRACE=1 logs which kind of event arrived, for diagnosing a Mac.
    let trace = std::env::var_os("LUGN_TRACE").is_some();
    let started = tokio::time::Instant::now();
    let mono = move || started.elapsed().as_millis() as u64;
    let mut machine = ModeMachine::new(
        rule.is_some(),
        Duration::from_secs(config.home.away_grace_secs),
    );
    let (states_tx, states_rx) = watch::channel(fresh(None));
    let (watching_tx, watching_rx) = watch::channel(true);
    tokio::spawn(crate::idle::run(
        platform.sampler(),
        crate::idle::Plan {
            threshold: Duration::from_secs(u64::from(config.idle_secs)),
            resume_poll: Duration::from_secs(u64::from(config.idle_resume_secs)),
        },
        idle_events,
        watching_rx,
    ));
    let mut running: Option<Running> = None;
    let mut start_at: Option<tokio::time::Instant> = None;
    let mut form: Option<String> = None;
    // The last home verdict survives passive periods: the network collector only
    // reports a change, so a wake on an unchanged network would otherwise leave it
    // unknown for good.
    let mut home: Option<bool> = None;

    // Begin in Active: collectors first, then (after they settled) the publisher.
    platform.set_collecting(true);
    start_at = start_at.or(Some(tokio::time::Instant::now() + SETTLE));

    loop {
        let deadline = machine
            .deadline_ms()
            .map(|t| tokio::time::Instant::now() + Duration::from_millis(t.saturating_sub(mono())));
        enum Work {
            Signal(Option<Signal>),
            Event(Option<Event>),
            Timer,
            Start,
            Stop,
        }
        let work = tokio::select! {
            s = signals.recv() => Work::Signal(s),
            e = events.recv() => Work::Event(e),
            _ = async { tokio::time::sleep_until(deadline.unwrap()).await }, if deadline.is_some() => Work::Timer,
            _ = async { tokio::time::sleep_until(start_at.unwrap()).await }, if start_at.is_some() => Work::Start,
            _ = &mut shutdown => Work::Stop,
        };
        let mut change: Option<Mode> = None;
        let mut sleep_ack = None;
        match work {
            Work::Stop => {
                watching_tx.send_replace(false);
                stop_publisher(&mut running).await;
                platform.set_collecting(false);
                return;
            }
            Work::Signal(None) | Work::Event(None) => return,
            Work::Signal(Some(signal)) => match signal {
                Signal::Network(network) => {
                    let at_home = rule.as_ref().map(|r| r.at_home(&network));
                    home = at_home;
                    states_tx.send_modify(|o| {
                        o.apply(Event::AtHome(at_home));
                    });
                    change = machine.set_home(mono(), at_home);
                }
                Signal::WillSleep(ack) => {
                    change = machine.system_will_sleep(mono());
                    sleep_ack = Some(ack);
                }
                Signal::Woke { user } => change = machine.system_woke(mono(), user),
                Signal::UserArrived => change = machine.user_arrived(mono()),
            },
            Work::Event(Some(event)) => {
                if trace {
                    // Variant name only: never a title, a name or an address.
                    eprintln!("event {}", event.name());
                }
                if let Event::Form(f) = &event {
                    form = f.clone();
                }
                states_tx.send_modify(|o| {
                    o.apply(event);
                });
                let o = states_tx.borrow();
                let watching = o.locked != Some(true)
                    && o.device.as_ref().and_then(|d| d.display_awake) != Some(false);
                drop(o);
                watching_tx.send_if_modified(|w| std::mem::replace(w, watching) != watching);
            }
            Work::Timer => change = machine.tick(mono()),
            Work::Start => {
                start_at = None;
                if machine.mode() == Mode::Active && running.is_none() {
                    running = Some(start_publisher(&config, &states_rx, &platform, &spawn));
                }
            }
        }
        match change {
            Some(Mode::Active) => {
                states_tx.send_replace(fresh(form.clone()));
                if home.is_some() {
                    states_tx.send_modify(|o| {
                        o.apply(Event::AtHome(home));
                    });
                }
                watching_tx.send_replace(true);
                platform.set_collecting(true);
                start_at = Some(tokio::time::Instant::now() + SETTLE);
            }
            Some(_) => {
                start_at = None;
                watching_tx.send_replace(false);
                stop_publisher(&mut running).await;
                platform.set_collecting(false);
            }
            None => {}
        }
        // The system waits for this: offline has been published (or there was
        // nothing to publish) before it is allowed to sleep.
        if let Some(ack) = sleep_ack {
            ack.done();
        }
    }
}
fn start_publisher(
    config: &Config,
    states: &watch::Receiver<Observations>,
    platform: &Arc<dyn Platform>,
    spawn: &Spawn,
) -> Running {
    let (stop, stopped) = oneshot::channel();
    let task = spawn(
        config.clone(),
        states.clone(),
        platform.sampler(),
        uuid::Uuid::new_v4().to_string(),
        stopped,
    );
    Running { stop, task }
}
async fn stop_publisher(running: &mut Option<Running>) {
    if let Some(r) = running.take() {
        let _ = r.stop.send(());
        let _ = tokio::time::timeout(Duration::from_secs(5), r.task).await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::home::Network;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::mpsc::unbounded_channel;

    #[derive(Default)]
    struct FakePlatform {
        log: Mutex<Vec<bool>>,
    }
    struct FakeSampler;
    impl Sampler for FakeSampler {
        fn input_idle_ms(&self) -> Option<u64> {
            Some(0)
        }
        fn blocks_idle(&self) -> bool {
            false
        }
    }
    impl Platform for FakePlatform {
        fn set_collecting(&self, on: bool) {
            self.log.lock().unwrap().push(on);
        }
        fn sampler(&self) -> Arc<dyn Sampler> {
            Arc::new(FakeSampler)
        }
    }
    fn config(home: bool) -> Config {
        let mut c: Config = toml::from_str("device_id = \"macbook\"\nmqtt_host = \"h\"\n").unwrap();
        if home {
            c.home.subnets = vec!["192.168.10.0/24".into()];
            c.home.away_grace_secs = 60;
        }
        c
    }
    struct Harness {
        platform: Arc<FakePlatform>,
        signals: tokio::sync::mpsc::UnboundedSender<Signal>,
        events: tokio::sync::mpsc::UnboundedSender<Event>,
        starts: Arc<AtomicUsize>,
        stops: Arc<AtomicUsize>,
        homes: Arc<Mutex<Vec<Option<bool>>>>,
        done: oneshot::Sender<()>,
        task: JoinHandle<()>,
    }
    fn harness(home: bool) -> Harness {
        let platform = Arc::new(FakePlatform::default());
        let (signals, signals_rx) = unbounded_channel();
        let (events, events_rx) = unbounded_channel();
        let idle_events = events.clone();
        let starts = Arc::new(AtomicUsize::new(0));
        let stops = Arc::new(AtomicUsize::new(0));
        let homes = Arc::new(Mutex::new(Vec::new()));
        let (s, st, hm) = (starts.clone(), stops.clone(), homes.clone());
        let spawn: Spawn = Box::new(move |_c, states, _sampler, _session, stop| {
            hm.lock()
                .unwrap()
                .push(states.borrow().device.as_ref().and_then(|d| d.at_home));
            s.fetch_add(1, Ordering::SeqCst);
            let st = st.clone();
            tokio::spawn(async move {
                let _ = stop.await;
                st.fetch_add(1, Ordering::SeqCst);
            })
        });
        let c = config(home);
        let rule = HomeRule::new(&c.home.subnets, &c.home.gateways).unwrap();
        let (done, done_rx) = oneshot::channel::<()>();
        let task = tokio::spawn(run(
            c,
            rule,
            platform.clone(),
            signals_rx,
            events_rx,
            idle_events,
            spawn,
            async {
                let _ = done_rx.await;
            },
        ));
        Harness {
            platform,
            signals,
            events,
            starts,
            stops,
            homes,
            done,
            task,
        }
    }
    fn net(ip: &str) -> Signal {
        Signal::Network(Network {
            addresses: vec![ip.parse().unwrap()],
            gateway: None,
        })
    }
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    #[tokio::test(start_paused = true)]
    async fn starts_active_goes_passive_away_and_returns() {
        let h = harness(true);
        h.signals.send(net("192.168.10.5")).unwrap();
        settle().await;
        assert_eq!(h.starts.load(Ordering::SeqCst), 1);
        // Leaves home: still active during the grace, passive after it.
        h.signals.send(net("10.1.1.4")).unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert_eq!(h.stops.load(Ordering::SeqCst), 0);
        tokio::time::sleep(Duration::from_secs(40)).await;
        assert_eq!(h.stops.load(Ordering::SeqCst), 1);
        assert_eq!(h.platform.log.lock().unwrap().last(), Some(&false));
        // Back home: collectors first, publisher after they settled.
        h.signals.send(net("192.168.10.5")).unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(h.platform.log.lock().unwrap().last(), Some(&true));
        assert_eq!(h.starts.load(Ordering::SeqCst), 1);
        settle().await;
        assert_eq!(h.starts.load(Ordering::SeqCst), 2);
        let _ = h.done.send(());
        h.task.await.unwrap();
        assert_eq!(h.stops.load(Ordering::SeqCst), 2);
    }
    #[tokio::test(start_paused = true)]
    async fn the_home_verdict_survives_a_passive_period() {
        let h = harness(true);
        h.signals.send(net("192.168.10.5")).unwrap();
        settle().await;
        // Sleep and wake on an unchanged network: no new network signal arrives.
        h.signals
            .send(Signal::WillSleep(crate::platform::SleepAck::new(|| {})))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        h.signals.send(Signal::Woke { user: true }).unwrap();
        settle().await;
        assert_eq!(*h.homes.lock().unwrap(), vec![Some(true), Some(true)]);
        let _ = h.done.send(());
        h.task.await.unwrap();
    }
    #[tokio::test(start_paused = true)]
    async fn offline_is_published_before_the_system_is_allowed_to_sleep() {
        let h = harness(false);
        settle().await;
        assert_eq!(h.starts.load(Ordering::SeqCst), 1);
        let order = Arc::new(Mutex::new(Vec::new()));
        let o = order.clone();
        let stops = h.stops.clone();
        h.signals
            .send(Signal::WillSleep(crate::platform::SleepAck::new(
                move || {
                    o.lock().unwrap().push(stops.load(Ordering::SeqCst));
                },
            )))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The ack ran after the publisher had stopped.
        assert_eq!(*order.lock().unwrap(), vec![1]);
        // A dark wake stays passive; the display coming on brings it back.
        h.signals.send(Signal::Woke { user: false }).unwrap();
        settle().await;
        assert_eq!(h.starts.load(Ordering::SeqCst), 1);
        h.signals.send(Signal::UserArrived).unwrap();
        settle().await;
        assert_eq!(h.starts.load(Ordering::SeqCst), 2);
        let _ = h.done.send(());
        h.task.await.unwrap();
    }
    #[tokio::test(start_paused = true)]
    async fn events_do_not_reach_the_publisher_while_passive_and_state_resets() {
        let h = harness(false);
        settle().await;
        h.events.send(Event::Lock(Some(true))).unwrap();
        h.signals
            .send(Signal::WillSleep(crate::platform::SleepAck::new(|| {})))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(h.stops.load(Ordering::SeqCst), 1);
        let _ = h.done.send(());
        h.task.await.unwrap();
    }
}
