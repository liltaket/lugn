//! Idle detection without polling the whole time.
//!
//! The OS can say how long ago the last keyboard or pointer input was, but not
//! tell us when input stops or resumes. Instead of sampling every few seconds
//! the task computes when the answer could next change and sleeps until then:
//! while someone works it wakes about once per `idle_secs`; only while idle does
//! it look every few seconds for input coming back, and not at all while the
//! screen is locked or asleep (those have their own events).
use crate::state::Event;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};

pub trait Sampler: Send + Sync + 'static {
    /// Milliseconds since the last keyboard or pointer input.
    fn input_idle_ms(&self) -> Option<u64>;
    /// An assertion that keeps the display awake (a playing video, a call).
    fn blocks_idle(&self) -> bool;
    /// Whether the display is on, read when a snapshot is assembled. The OS
    /// does not reliably announce display sleep to a background process, so
    /// this is sampled with each publication instead of waiting for an event.
    fn display_awake(&self) -> Option<bool> {
        None
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Step {
    pub idle: bool,
    pub next_check: Duration,
}
#[derive(Clone, Copy, Debug)]
pub struct Plan {
    pub threshold: Duration,
    pub resume_poll: Duration,
}
const SLACK: Duration = Duration::from_millis(250);
impl Plan {
    /// `age`: time since the last input. `blocked`: the display is held awake.
    pub fn step(&self, age: Duration, blocked: bool) -> Step {
        if age >= self.threshold {
            // Idle, unless a video or call holds the screen awake. Either way
            // input could return at any time, so look soon.
            Step {
                idle: !blocked,
                next_check: self.resume_poll,
            }
        } else {
            Step {
                idle: false,
                next_check: self.threshold - age + SLACK,
            }
        }
    }
}
pub async fn run(
    sampler: Arc<dyn Sampler>,
    plan: Plan,
    events: mpsc::UnboundedSender<Event>,
    mut watching: watch::Receiver<bool>,
) {
    let mut reported: Option<Option<bool>> = None;
    loop {
        // Locked, asleep or passive: nothing to measure, wait for the next event.
        while !*watching.borrow_and_update() {
            if reported != Some(None) {
                reported = Some(None);
                let _ = events.send(Event::Idle(None));
            }
            if watching.changed().await.is_err() {
                return;
            }
        }
        let step = match sampler.input_idle_ms() {
            Some(ms) => plan.step(Duration::from_millis(ms), sampler.blocks_idle()),
            None => Step {
                idle: false,
                next_check: Duration::from_secs(60),
            },
        };
        let value = sampler.input_idle_ms().map(|_| step.idle);
        if reported != Some(value) {
            reported = Some(value);
            let _ = events.send(Event::Idle(value));
        }
        tokio::select! {
            _ = tokio::time::sleep(step.next_check) => {}
            result = watching.changed() => { if result.is_err() { return; } }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    const PLAN: Plan = Plan {
        threshold: Duration::from_secs(300),
        resume_poll: Duration::from_secs(5),
    };
    #[test]
    fn active_user_is_checked_once_per_threshold_not_every_few_seconds() {
        let step = PLAN.step(Duration::from_secs(2), false);
        assert!(!step.idle);
        assert_eq!(step.next_check, Duration::from_millis(298_250));
    }
    #[test]
    fn idle_threshold_is_hit_without_early_wakes() {
        // Last checked at 2 s of input age, user then stopped: the check lands
        // at ~300 s and finds the age already at the threshold or just below.
        let step = PLAN.step(Duration::from_secs(298), false);
        assert_eq!(step.next_check, Duration::from_millis(2_250));
        assert!(PLAN.step(Duration::from_secs(300), false).idle);
    }
    #[test]
    fn a_video_holding_the_display_awake_is_not_idle() {
        let step = PLAN.step(Duration::from_secs(900), true);
        assert!(!step.idle);
        assert_eq!(step.next_check, Duration::from_secs(5));
    }
    struct Fake(AtomicU64);
    impl Sampler for Fake {
        fn input_idle_ms(&self) -> Option<u64> {
            Some(self.0.load(Ordering::SeqCst))
        }
        fn blocks_idle(&self) -> bool {
            false
        }
    }
    #[tokio::test(start_paused = true)]
    async fn reports_idle_then_active_and_goes_silent_when_not_watching() {
        let fake = Arc::new(Fake(AtomicU64::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (watch_tx, watch_rx) = watch::channel(true);
        tokio::spawn(run(fake.clone(), PLAN, tx, watch_rx));
        assert!(matches!(rx.recv().await, Some(Event::Idle(Some(false)))));
        fake.0.store(310_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(301)).await;
        assert!(matches!(rx.recv().await, Some(Event::Idle(Some(true)))));
        fake.0.store(1_000, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(6)).await;
        assert!(matches!(rx.recv().await, Some(Event::Idle(Some(false)))));
        watch_tx.send(false).unwrap();
        assert!(matches!(rx.recv().await, Some(Event::Idle(None))));
        // Not watching: no further events however long we wait.
        tokio::time::sleep(Duration::from_secs(3600)).await;
        assert!(rx.try_recv().is_err());
    }
}
