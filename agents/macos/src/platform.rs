//! The seam between the portable agent and the operating system.
use crate::{home::Network, idle::Sampler, state::Event};
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

/// Calls `done` exactly once (also on drop) to let the system go to sleep.
pub struct SleepAck(Option<Box<dyn FnOnce() + Send>>);
impl SleepAck {
    pub fn new(done: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(done)))
    }
    pub fn done(mut self) {
        if let Some(done) = self.0.take() {
            done();
        }
    }
}
impl Drop for SleepAck {
    fn drop(&mut self) {
        if let Some(done) = self.0.take() {
            done();
        }
    }
}
/// Things that can change what the agent is allowed to do. These stay
/// subscribed even while passive.
pub enum Signal {
    Network(Network),
    WillSleep(SleepAck),
    /// `user`: the display came on with the wake (a person), not a dark wake.
    Woke {
        user: bool,
    },
    /// The display came on or the user's session became active.
    UserArrived,
}
pub trait Platform: Send + Sync + 'static {
    /// Start or stop every collector. Idempotent. Starting makes each collector
    /// report its current value once through the event channel.
    fn set_collecting(&self, on: bool);
    fn sampler(&self) -> Arc<dyn Sampler>;
}
pub struct Channels {
    pub events: UnboundedSender<Event>,
    pub signals: UnboundedSender<Signal>,
}
