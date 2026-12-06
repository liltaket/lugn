//! When the agent is allowed to be busy.
//!
//! `Active`: collectors run and the MQTT connection is up. `Away` (not on the
//! home network) and `Asleep` (system sleep, or a dark wake where nobody is at
//! the machine) are passive: no collectors, no connection, no timers; the only
//! things still listening are the kernel's network and power notifications.
//!
//! Pure and driven by explicit timestamps, so every transition is a unit test.
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Active,
    Away,
    Asleep,
}
#[derive(Clone, Debug)]
pub struct ModeMachine {
    /// None: no home rule configured, never away.
    home_known: bool,
    away_grace_ms: u64,
    system_asleep: bool,
    /// After a wake the agent stays passive until someone is actually there.
    user_present: bool,
    at_home: Option<bool>,
    away_since_ms: Option<u64>,
    mode: Mode,
}
impl ModeMachine {
    /// `home_rule`: whether a home network rule is configured.
    pub fn new(home_rule: bool, away_grace: Duration) -> Self {
        Self {
            home_known: home_rule,
            away_grace_ms: away_grace.as_millis() as u64,
            system_asleep: false,
            user_present: true,
            at_home: None,
            away_since_ms: None,
            mode: Mode::Active,
        }
    }
    pub fn mode(&self) -> Mode {
        self.mode
    }
    /// `Some(false)` includes "no network at all".
    pub fn set_home(&mut self, now_ms: u64, at_home: Option<bool>) -> Option<Mode> {
        self.at_home = at_home;
        if at_home == Some(false) {
            self.away_since_ms.get_or_insert(now_ms);
        } else {
            self.away_since_ms = None;
        }
        self.settle(now_ms)
    }
    pub fn system_will_sleep(&mut self, now_ms: u64) -> Option<Mode> {
        self.system_asleep = true;
        self.user_present = false;
        self.settle(now_ms)
    }
    /// `user`: the wake came with the display on (a person), not a dark wake.
    pub fn system_woke(&mut self, now_ms: u64, user: bool) -> Option<Mode> {
        self.system_asleep = false;
        self.user_present = user;
        self.settle(now_ms)
    }
    /// The display came on or the user session became active.
    pub fn user_arrived(&mut self, now_ms: u64) -> Option<Mode> {
        self.user_present = true;
        self.settle(now_ms)
    }
    /// The next moment the machine would change by itself.
    pub fn deadline_ms(&self) -> Option<u64> {
        if self.mode == Mode::Active && self.is_away_condition() {
            self.away_since_ms.map(|t| t + self.away_grace_ms)
        } else {
            None
        }
    }
    pub fn tick(&mut self, now_ms: u64) -> Option<Mode> {
        self.settle(now_ms)
    }
    fn is_away_condition(&self) -> bool {
        self.home_known && self.at_home == Some(false)
    }
    fn target(&self, now_ms: u64) -> Mode {
        if self.system_asleep || !self.user_present {
            return Mode::Asleep;
        }
        if self.is_away_condition() {
            // Leaving needs the grace; once passive, coming back is immediate.
            let waited = self
                .away_since_ms
                .is_some_and(|t| now_ms.saturating_sub(t) >= self.away_grace_ms);
            if waited || self.mode == Mode::Away {
                return Mode::Away;
            }
        }
        Mode::Active
    }
    fn settle(&mut self, now_ms: u64) -> Option<Mode> {
        let target = self.target(now_ms);
        if target == self.mode {
            return None;
        }
        self.mode = target;
        Some(target)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn machine() -> ModeMachine {
        ModeMachine::new(true, Duration::from_secs(60))
    }
    #[test]
    fn leaving_home_needs_the_grace_and_returning_is_immediate() {
        let mut m = machine();
        assert_eq!(m.set_home(0, Some(true)), None);
        // A Wi-Fi roam: gone for 20 s, back again. Never goes passive.
        assert_eq!(m.set_home(1_000, Some(false)), None);
        assert_eq!(m.deadline_ms(), Some(61_000));
        assert_eq!(m.set_home(21_000, Some(true)), None);
        assert_eq!(m.deadline_ms(), None);
        // Really leaving.
        m.set_home(100_000, Some(false));
        assert_eq!(m.tick(159_999), None);
        assert_eq!(m.tick(160_000), Some(Mode::Away));
        assert_eq!(m.deadline_ms(), None);
        // Coming back is immediate.
        assert_eq!(m.set_home(500_000, Some(true)), Some(Mode::Active));
    }
    #[test]
    fn without_a_home_rule_the_agent_never_goes_away() {
        let mut m = ModeMachine::new(false, Duration::from_secs(60));
        m.set_home(0, Some(false));
        assert_eq!(m.tick(10_000_000), None);
        assert_eq!(m.mode(), Mode::Active);
    }
    #[test]
    fn unknown_home_status_is_not_away() {
        let mut m = machine();
        assert_eq!(m.set_home(0, None), None);
        assert_eq!(m.tick(1_000_000), None);
    }
    #[test]
    fn sleep_is_passive_at_once_and_a_dark_wake_stays_passive() {
        let mut m = machine();
        assert_eq!(m.system_will_sleep(0), Some(Mode::Asleep));
        // Power Nap / maintenance wake: nobody is there.
        assert_eq!(m.system_woke(1_000, false), None);
        assert_eq!(m.mode(), Mode::Asleep);
        // The display comes on: a person.
        assert_eq!(m.user_arrived(5_000), Some(Mode::Active));
        // A normal wake with the display on goes straight to active.
        m.system_will_sleep(10_000);
        assert_eq!(m.system_woke(20_000, true), Some(Mode::Active));
    }
    #[test]
    fn waking_away_from_home_goes_to_away_not_active() {
        let mut m = machine();
        m.set_home(0, Some(true));
        m.system_will_sleep(1_000);
        m.set_home(2_000, Some(false));
        // Woke somewhere else: the away condition began at 2 000; after the
        // grace it is away, and until then it is briefly active (no flapping
        // on a roam), which is the same rule as awake.
        assert_eq!(m.system_woke(3_000, true), Some(Mode::Active));
        assert_eq!(m.tick(62_000), Some(Mode::Away));
    }
    #[test]
    fn away_stays_away_through_a_sleep_and_a_wake_without_network() {
        let mut m = machine();
        m.set_home(0, Some(false));
        m.tick(60_000);
        assert_eq!(m.mode(), Mode::Away);
        assert_eq!(m.system_will_sleep(70_000), Some(Mode::Asleep));
        assert_eq!(m.system_woke(90_000, true), Some(Mode::Away));
    }
}
