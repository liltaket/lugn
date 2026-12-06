//! Native, event-driven Wayland idle notifications.
//!
//! Unsupported compositors stay unknown. We keep their registry connection open
//! so that a seat or idle notifier advertised later can become usable.
//! The v1 protocol honors compositor idle inhibitors (for example video players).
//!
//! *Input-only* notifications are kept per seat on request
//! (`ext_idle_notifier_v1` version 2). They ignore idle inhibitors, so a playing
//! video or a busy agent does not look like someone typing. Each request has its
//! own timeout and channel: display control waits long before it trusts that
//! nobody is typing, the device block wants to know after a few seconds.

use std::{collections::BTreeMap, thread, time::Duration};

use crate::control::now_ms;

use tokio::sync::{mpsc::Sender, watch};
use wayland_client::{
    Connection, Dispatch, Proxy, QueueHandle,
    protocol::{wl_registry, wl_seat},
};
use wayland_protocols::ext::idle_notify::v1::client::{
    ext_idle_notification_v1::{self, ExtIdleNotificationV1},
    ext_idle_notifier_v1::ExtIdleNotifierV1,
};

use crate::state::Event;

/// Input-only idle on one channel: whether there has been no
/// keyboard or pointer input for the configured time, and since when (an
/// estimate of the last input, from the idled event minus the timeout).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InputIdle {
    pub idle: Option<bool>,
    pub since_ms: Option<u64>,
}

/// Start a dedicated blocking Wayland dispatch thread. No input events or
/// periodic idle queries are needed; only connection failures trigger retries.
pub fn spawn(tx: Sender<Event>, timeout_secs: u32, inputs: Vec<(watch::Sender<InputIdle>, u32)>) {
    let failure_tx = tx.clone();
    let (input_txs, input_secs): (Vec<_>, Vec<_>) = inputs.into_iter().unzip();
    if let Err(error) = thread::Builder::new()
        .name("wayland-idle".into())
        .spawn(move || {
            let mut output = Output {
                tx,
                last: None,
                input_txs,
            };
            let mut backoff = Duration::from_secs(1);
            output.send(None);
            while !output.tx.is_closed() {
                if let Err(error) =
                    run_session(&mut output, timeout_secs, &input_secs, &mut backoff)
                {
                    output.send(None);
                    output.clear_inputs();
                    if output.tx.is_closed() {
                        break;
                    }
                    eprintln!("Wayland idle unavailable: {error}; retrying in {backoff:?}");
                    thread::sleep(backoff);
                    backoff = (backoff * 2).min(Duration::from_secs(60));
                } else {
                    break;
                }
            }
        })
    {
        eprintln!("Could not start Wayland idle collector: {error}");
        let _ = failure_tx.try_send(Event::Idle(None));
    }
}

struct Output {
    tx: Sender<Event>,
    // The outer Option distinguishes no publication from published unknown.
    last: Option<Option<bool>>,
    input_txs: Vec<watch::Sender<InputIdle>>,
}

impl Output {
    fn send(&mut self, idle: Option<bool>) {
        if self.last != Some(idle) && self.tx.blocking_send(Event::Idle(idle)).is_ok() {
            self.last = Some(idle);
        }
    }
}

impl Output {
    fn send_inputs(&self, state: &IdleState) {
        for (channel, tx) in self.input_txs.iter().enumerate() {
            publish(tx, state.input_idle(channel));
        }
    }

    fn clear_inputs(&self) {
        for tx in &self.input_txs {
            publish(tx, InputIdle::default());
        }
    }
}

fn publish(tx: &watch::Sender<InputIdle>, input: InputIdle) {
    tx.send_if_modified(|current| {
        let changed = *current != input;
        *current = input;
        changed
    });
}

fn run_session(
    output: &mut Output,
    timeout_secs: u32,
    input_secs: &[u32],
    backoff: &mut Duration,
) -> Result<(), String> {
    let connection = Connection::connect_to_env().map_err(|e| e.to_string())?;
    let mut queue = connection.new_event_queue::<IdleState>();
    let qh = queue.handle();
    let _registry = connection.display().get_registry(&qh, ());
    let mut state = IdleState {
        timeout_ms: timeout_secs.saturating_mul(1000),
        input_timeouts_ms: input_secs
            .iter()
            .map(|secs| secs.saturating_mul(1000))
            .collect(),
        notifier: None,
        seats: BTreeMap::new(),
    };

    // First discover globals, then confirm the resulting notification requests
    // reached the compositor before publishing the protocol's initial state.
    queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
    queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
    *backoff = Duration::from_secs(1);
    output.send(state.idle());
    output.send_inputs(&state);

    while !output.tx.is_closed() {
        queue
            .blocking_dispatch(&mut state)
            .map_err(|e| e.to_string())?;
        output.send(state.idle());
        output.send_inputs(&state);
    }
    Ok(())
}

struct Seat {
    proxy: wl_seat::WlSeat,
    notification: Option<ExtIdleNotificationV1>,
    idle: Option<bool>,
    /// One per requested input timeout, in the same order.
    inputs: Vec<SeatInput>,
}

#[derive(Default)]
struct SeatInput {
    notification: Option<ExtIdleNotificationV1>,
    idle: Option<bool>,
    /// Estimated time of the last input, set when the seat went idle.
    since_ms: Option<u64>,
}

struct IdleState {
    timeout_ms: u32,
    input_timeouts_ms: Vec<u32>,
    /// Bound notifier global name and version.
    notifier: Option<(u32, u32, ExtIdleNotifierV1)>,
    seats: BTreeMap<u32, Seat>,
}

impl IdleState {
    fn add_notifications(&mut self, qh: &QueueHandle<Self>) {
        let Some((_, version, notifier)) = &self.notifier else {
            return;
        };
        for (&name, seat) in &mut self.seats {
            seat.inputs
                .resize_with(self.input_timeouts_ms.len(), SeatInput::default);
            for (channel, (input, &timeout)) in seat
                .inputs
                .iter_mut()
                .zip(&self.input_timeouts_ms)
                .enumerate()
            {
                if input.notification.is_none() && *version >= 2 {
                    input.notification = Some(notifier.get_input_idle_notification(
                        timeout,
                        &seat.proxy,
                        qh,
                        (name, Some(channel)),
                    ));
                    input.idle = Some(false);
                    input.since_ms = None;
                }
            }
            if seat.notification.is_none() {
                seat.notification = Some(notifier.get_idle_notification(
                    self.timeout_ms,
                    &seat.proxy,
                    qh,
                    (name, None),
                ));
                // ext-idle-notify explicitly starts each notification not idle;
                // its timer starts on creation, rather than reporting past input.
                // This is protocol state, not an inferred last-input timestamp.
                seat.idle = Some(false);
            }
        }
    }

    fn idle(&self) -> Option<bool> {
        aggregate_idle(self.seats.values().map(|seat| seat.idle))
    }

    /// Unknown unless input idle was requested and the compositor supports it.
    fn input_idle(&self, channel: usize) -> InputIdle {
        let Some(&timeout) = self.input_timeouts_ms.get(channel) else {
            return InputIdle::default();
        };
        fn input(seat: &Seat, channel: usize) -> Option<&SeatInput> {
            seat.inputs.get(channel)
        }
        let idle = aggregate_idle(
            self.seats
                .values()
                .map(|seat| input(seat, channel).and_then(|input| input.idle)),
        );
        // The most recent last-input across seats; only meaningful while idle.
        let since_ms = if idle == Some(true) {
            self.seats
                .values()
                .filter_map(|seat| input(seat, channel).and_then(|input| input.since_ms))
                .max()
                .or_else(|| Some(now_ms().saturating_sub(u64::from(timeout))))
        } else {
            None
        };
        InputIdle { idle, since_ms }
    }
}

/// One active seat makes the session active; idle requires every seat to be
/// known idle. An absent seat or incomplete observation remains unknown.
fn aggregate_idle(states: impl Iterator<Item = Option<bool>>) -> Option<bool> {
    let mut any = false;
    let mut unknown = false;
    for idle in states {
        any = true;
        match idle {
            Some(false) => return Some(false),
            Some(true) => {}
            None => unknown = true,
        }
    }
    if any && !unknown { Some(true) } else { None }
}

impl Dispatch<wl_registry::WlRegistry, ()> for IdleState {
    fn event(
        state: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            wl_registry::Event::Global {
                name,
                interface,
                version,
            } if version > 0 => {
                match interface.as_str() {
                    "ext_idle_notifier_v1" if state.notifier.is_none() => {
                        // v1 suffices for plain idle; v2 adds input-only idle.
                        let wanted = if state.input_timeouts_ms.is_empty() {
                            1
                        } else {
                            2
                        };
                        let bound = version.min(wanted);
                        state.notifier = Some((name, bound, registry.bind(name, bound, qh, ())));
                    }
                    "wl_seat" => {
                        let proxy = registry.bind(name, version.min(5), qh, ());
                        state.seats.insert(
                            name,
                            Seat {
                                proxy,
                                notification: None,
                                idle: None,
                                inputs: Vec::new(),
                            },
                        );
                    }
                    _ => {}
                }
                state.add_notifications(qh);
            }
            wl_registry::Event::GlobalRemove { name } => {
                if state
                    .notifier
                    .as_ref()
                    .is_some_and(|(id, _, _)| *id == name)
                {
                    for seat in state.seats.values_mut() {
                        if let Some(notification) = seat.notification.take() {
                            notification.destroy();
                        }
                        for input in seat.inputs.drain(..) {
                            if let Some(notification) = input.notification {
                                notification.destroy();
                            }
                        }
                        seat.idle = None;
                    }
                    if let Some((_, _, notifier)) = state.notifier.take() {
                        notifier.destroy();
                    }
                }
                if let Some(seat) = state.seats.remove(&name) {
                    if let Some(notification) = seat.notification {
                        notification.destroy();
                    }
                    for input in seat.inputs {
                        if let Some(notification) = input.notification {
                            notification.destroy();
                        }
                    }
                    if seat.proxy.version() >= 5 {
                        seat.proxy.release();
                    }
                }
            }
            _ => {}
        }
    }
}

/// User data: seat global name and, for an input-only notification, its channel.
impl Dispatch<ExtIdleNotificationV1, (u32, Option<usize>)> for IdleState {
    fn event(
        state: &mut Self,
        notification: &ExtIdleNotificationV1,
        event: ext_idle_notification_v1::Event,
        (name, channel): &(u32, Option<usize>),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let timeout = channel
            .and_then(|channel| state.input_timeouts_ms.get(channel))
            .map_or(0, |&timeout| u64::from(timeout));
        let Some(seat) = state.seats.get_mut(name) else {
            return;
        };
        let idled = match event {
            ext_idle_notification_v1::Event::Idled => true,
            ext_idle_notification_v1::Event::Resumed => false,
            _ => return,
        };
        // Discard queued events from notifications destroyed after global loss.
        let id = Some(notification.id());
        match channel {
            None => {
                if seat.notification.as_ref().map(Proxy::id) == id {
                    seat.idle = Some(idled);
                }
            }
            Some(channel) => {
                let Some(input) = seat.inputs.get_mut(*channel) else {
                    return;
                };
                if input.notification.as_ref().map(Proxy::id) == id {
                    input.idle = Some(idled);
                    input.since_ms = idled.then(|| now_ms().saturating_sub(timeout));
                }
            }
        }
    }
}

wayland_client::delegate_noop!(IdleState: ignore wl_seat::WlSeat);
wayland_client::delegate_noop!(IdleState: ignore ExtIdleNotifierV1);

#[cfg(test)]
mod tests {
    use super::{Output, aggregate_idle};
    use crate::state::Event;

    #[test]
    fn missing_or_unobserved_seats_are_unknown() {
        assert_eq!(aggregate_idle([].into_iter()), None);
        assert_eq!(aggregate_idle([None].into_iter()), None);
        assert_eq!(aggregate_idle([Some(true), None].into_iter()), None);
    }

    #[test]
    fn idle_requires_every_seat_but_activity_on_any_seat_wins() {
        assert_eq!(
            aggregate_idle([Some(true), Some(true)].into_iter()),
            Some(true)
        );
        assert_eq!(
            aggregate_idle([Some(true), Some(false)].into_iter()),
            Some(false)
        );
        assert_eq!(aggregate_idle([None, Some(false)].into_iter()), Some(false));
        assert_eq!(aggregate_idle([Some(false), None].into_iter()), Some(false));
    }

    #[test]
    fn transitions_publish_once_and_connection_loss_clears_known_state() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        let mut output = Output {
            tx,
            last: None,
            input_txs: Vec::new(),
        };
        for value in [None, None, Some(false), Some(false), Some(true), None, None] {
            output.send(value);
        }
        assert!(matches!(rx.try_recv(), Ok(Event::Idle(None))));
        assert!(matches!(rx.try_recv(), Ok(Event::Idle(Some(false)))));
        assert!(matches!(rx.try_recv(), Ok(Event::Idle(Some(true)))));
        assert!(matches!(rx.try_recv(), Ok(Event::Idle(None))));
        assert!(rx.try_recv().is_err());
    }
}
