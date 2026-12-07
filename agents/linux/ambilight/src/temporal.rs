//! Time filter on the zone colours (Oklab), driven by real time, not frames.
//!
//! Per zone two stages:
//! 1. an adaptive follower. A zone at rest averages changes at noise level with
//!    `slow_ms` (grain, compression noise), with a dead band (hysteresis
//!    `hold_enter`/`hold_exit`). A change seen in three captures in a row is real:
//!    the zone then moves with `attack_ms`/`release_ms` until it has arrived. An
//!    unconfirmed big change (a one- or two-frame flash) is followed at a third of
//!    that speed, so it passes only weakly. At rest chroma moves `chroma_mult`
//!    slower than lightness; near grey, where hue is mostly noise, always slower.
//! 2. a short fixed smoother (`smooth_ms`) that rounds off the start and end of
//!    every move (two cascaded first-order stages, critically damped).
//!
//! Scene cuts are detected on the median zone change between two captures, so a
//! single busy zone cannot trigger one, and confirmed once the new picture held
//! for `CUT_CONFIRM_S`; then all zones move together with `cut_ms`.
//!
//! `Dark` fades the whole output to off after the picture stayed dark for
//! `off_after_s`, with hysteresis, and wakes at once on real content.

use crate::color::{C3, dist, lin_to_oklab};
use crate::config::Params;

/// New content must hold this long after a big jump to count as a scene cut (a
/// flash of one or two frames does not).
pub const CUT_CONFIRM_S: f64 = 0.045;

#[derive(Default, Clone)]
pub struct Temporal {
    pub y1: Vec<C3>,
    pub y2: Vec<C3>,
    target: Vec<C3>,
    prev: Vec<C3>,
    hold: Vec<bool>,
    moving: Vec<bool>,
    streak: Vec<u8>,
    diffs: Vec<f32>,
    /// Time of a big jump that may turn out to be a cut.
    pending_cut: Option<f64>,
    cut_until: f64,
    pub cuts: u32,
}

impl Temporal {
    fn ensure(&mut self, n: usize) {
        if self.y1.len() != n {
            // Start from black: the bar fades in.
            self.y1 = vec![[0.0; 3]; n];
            self.y2 = vec![[0.0; 3]; n];
            self.target = vec![[0.0; 3]; n];
            self.prev.clear();
            self.hold = vec![false; n];
            self.moving = vec![false; n];
            self.streak = vec![0; n];
            self.diffs = vec![0.0; n];
            self.pending_cut = None;
        }
    }

    /// A new capture (linear zone colours).
    pub fn observe(&mut self, t: f64, zones: &[C3], p: &Params) {
        let n = zones.len();
        self.ensure(n);
        for (tg, z) in self.target.iter_mut().zip(zones) {
            *tg = lin_to_oklab(*z);
        }
        for i in 0..n {
            let far = dist(self.target[i], self.y1[i]) > 2.0 * p.noise;
            self.streak[i] = if far {
                self.streak[i].saturating_add(1)
            } else {
                0
            };
        }
        if self.prev.len() == n {
            for i in 0..n {
                self.diffs[i] = dist(self.target[i], self.prev[i]);
            }
            self.diffs.sort_unstable_by(f32::total_cmp);
            let median = self.diffs[n / 2];
            if median > p.cut {
                self.pending_cut = Some(t);
            } else if let Some(t0) = self.pending_cut {
                if median > p.cut * 0.5 {
                    self.pending_cut = None;
                } else if t - t0 >= CUT_CONFIRM_S {
                    // Changed a lot, then held: a cut. Everything moves together now.
                    self.pending_cut = None;
                    self.cut_until = t + f64::from(p.cut_ms.max(1.0)) * 4.0 / 1000.0;
                    self.cuts += 1;
                }
            }
        }
        self.prev.clone_from(&self.target);
    }

    /// Advances the filter to time `t` (`dt` seconds since the last step).
    pub fn step(&mut self, t: f64, dt: f32, p: &Params) {
        if dt <= 0.0 {
            return;
        }
        let in_cut = t < self.cut_until;
        let alpha = |tau_ms: f32| -> f32 {
            if tau_ms <= 0.0 {
                1.0
            } else {
                1.0 - (-dt * 1000.0 / tau_ms).exp()
            }
        };
        for i in 0..self.y1.len() {
            let tg = self.target[i];
            let y = &mut self.y1[i];
            let e = [tg[0] - y[0], tg[1] - y[1], tg[2] - y[2]];
            let d = (e[0] * e[0] + e[1] * e[1] + e[2] * e[2]).sqrt();
            if self.hold[i] {
                if d > p.hold_enter {
                    self.hold[i] = false;
                }
            } else if d < p.hold_exit {
                self.hold[i] = true;
            }
            // A real change (confirmed by three captures) is followed at the attack
            // or release rate until it has arrived; only then does the zone rest.
            if self.moving[i] {
                if d < p.noise * 0.5 {
                    self.moving[i] = false;
                }
            } else if self.streak[i] >= 3 {
                self.moving[i] = true;
            }
            let big = if e[0] >= 0.0 {
                p.attack_ms
            } else {
                p.release_ms
            };
            let mut tau = if self.moving[i] || in_cut {
                big
            } else {
                // At rest: changes at noise level are averaged slowly (g -> 1), an
                // unconfirmed big change (a flash, a glitch) is followed reluctantly.
                let g = 1.0 / (1.0 + (d / p.noise).powi(4));
                let reluctant = big * 3.0;
                let mut tau = reluctant + (p.slow_ms - reluctant).max(0.0) * g;
                if self.hold[i] {
                    tau = tau.max(p.slow_ms * 2.0);
                }
                tau
            };
            if in_cut {
                tau = tau.min(p.cut_ms);
            }
            let c = (tg[1] * tg[1] + tg[2] * tg[2]).sqrt();
            let grey = 0.02 / (c + 0.02);
            let rest = if self.moving[i] || in_cut {
                1.0
            } else {
                p.chroma_mult
            };
            let tau_c = tau * rest * (1.0 + grey);
            let (al, ac) = (alpha(tau), alpha(tau_c));
            y[0] += al * e[0];
            y[1] += ac * e[1];
            y[2] += ac * e[2];
        }
        let s = alpha(if in_cut {
            p.smooth_ms.min(p.cut_ms)
        } else {
            p.smooth_ms
        });
        for (y2, y1) in self.y2.iter_mut().zip(&self.y1) {
            for k in 0..3 {
                y2[k] += s * (y1[k] - y2[k]);
            }
        }
    }
}

/// Whole-bar dark handling.
#[derive(Clone, Debug)]
pub struct Dark {
    /// Output multiplier 0..1.
    pub env: f32,
    dark_since: Option<f64>,
    pub off: bool,
}

impl Default for Dark {
    fn default() -> Self {
        Dark {
            env: 1.0,
            dark_since: None,
            off: false,
        }
    }
}

impl Dark {
    /// `max_l`: brightest zone's Oklab lightness after filtering.
    pub fn update(&mut self, t: f64, dt: f32, max_l: f32, p: &Params) {
        let in_dark = self.dark_since.is_some();
        let dark = if in_dark {
            max_l < p.dark_exit
        } else {
            max_l < p.dark_enter
        };
        if dark {
            let since = *self.dark_since.get_or_insert(t);
            if t - since >= f64::from(p.off_after_s) {
                let fade = (p.dark_fade_ms / 1000.0).max(1e-3);
                self.env = (self.env - dt / fade).max(0.0);
                self.off = self.env == 0.0;
            }
        } else {
            self.dark_since = None;
            self.off = false;
            // Wake fast (50 ms), the content itself fades in through the filter.
            self.env = (self.env + dt / 0.05).min(1.0);
        }
    }
}
