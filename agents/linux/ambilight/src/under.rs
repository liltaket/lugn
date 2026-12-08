//! A second, single-zone light fed from the same capture as the bar: the Cleverio
//! LB100 strip under the desk (native firmware, realtime UDP 21324, one zone).
//!
//! The strip lights the floor and the wall under the desk, far from the screen,
//! so it shows one colour for the whole picture. Where that colour comes from is
//! `under` ([`UnderMode`]):
//!
//! - `bottom`: the lowest `under_band` of the picture (what sits nearest the strip);
//! - `average`: the whole picture, evenly;
//! - `weighted`: the whole picture, rows weighing more towards the bottom
//!   (weight `0.25 + y^2`, y = 0 at the top, 1 at the bottom);
//! - `top`: the bar's own measurement (top band plus deeper rows), so the strip
//!   repeats the wall light above the desk.
//!
//! Pixels weigh as in the bar's bins (bright and saturated ones more); near-white
//! grey pixels (subtitles, interface text) weigh a quarter, so a line of text does
//! not wash the colour out. The colour then goes through the bar's own time filter
//! (one zone, its attack and release times `under_slow` times slower), Oklab
//! saturation `under_sat`, the dark fade, the level `under_level`, and the
//! power-supply guard ([`StepGuard`]). The packet is a single-LED DRGB16 frame
//! (linear 16-bit), which the strip shows as it is (its own white balance applies).

use crate::analyse::{Measurement, Strip};
use crate::color::{C3, lin_to_oklab, oklab_to_lin_gamut, srgb_lut};
use crate::config::Params;
use crate::probe::PicBox;
use crate::temporal::{Dark, Temporal};

/// Where the single colour comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnderMode {
    Bottom,
    Average,
    Weighted,
    Top,
}

impl UnderMode {
    pub const NAMES: [&'static str; 4] = ["bottom", "average", "weighted", "top"];

    pub fn parse(s: &str) -> Option<UnderMode> {
        Some(match s {
            "bottom" => UnderMode::Bottom,
            "average" => UnderMode::Average,
            "weighted" => UnderMode::Weighted,
            "top" => UnderMode::Top,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            UnderMode::Bottom => "bottom",
            UnderMode::Average => "average",
            UnderMode::Weighted => "weighted",
            UnderMode::Top => "top",
        }
    }

    /// The mode reads rows of the picture below the bar's band (the grab must
    /// reach the picture's bottom edge).
    pub fn needs_rows(self) -> bool {
        self != UnderMode::Top
    }
}

/// Rows read from the sampled range, and the column step.
const ROWS: usize = 32;
const X_STEP: usize = 6;

/// Rows (screen y) and their weights for `mode` over the picture `pic`.
pub fn rows(mode: UnderMode, pic: PicBox, band: f32) -> Vec<(u32, f32)> {
    let h = pic.y1.saturating_sub(pic.y0);
    if h == 0 {
        return Vec::new();
    }
    let (y0, span) = match mode {
        UnderMode::Bottom => {
            let span = ((h as f32 * band.clamp(0.02, 1.0)).round() as u32).clamp(1, h);
            (pic.y1 - span, span)
        }
        _ => (pic.y0, h),
    };
    let n = ROWS.min(span as usize).max(1);
    (0..n)
        .map(|i| {
            // Row centres spread evenly over the range.
            let f = (i as f32 + 0.5) / n as f32;
            let y = y0 + ((f * span as f32) as u32).min(span - 1);
            let w = match mode {
                UnderMode::Weighted => {
                    let rel = (y - pic.y0) as f32 / h as f32;
                    0.25 + rel * rel
                }
                _ => 1.0,
            };
            (y, w)
        })
        .collect()
}

/// Weighted mean linear colour of `rows` (screen y, weight) inside a grab whose
/// first row is screen row `grab_y0`, within the picture's columns
/// `pic.x0..pic.x1`. `chroma_weight`/`bright_weight` as for the bar's bins.
pub fn sample(
    s: &Strip,
    grab_y0: u32,
    pic: PicBox,
    rows: &[(u32, f32)],
    chroma_weight: f32,
    bright_weight: f32,
) -> Option<C3> {
    let lut = srgb_lut();
    let x_from = (pic.x0 as usize).max(s.x0) - s.x0;
    let x_to = ((pic.x1 as usize).min(s.x0 + s.width)).saturating_sub(s.x0);
    if x_to <= x_from {
        return None;
    }
    let (mut acc, mut wsum) = ([0f64; 3], 0f64);
    for &(y, rw) in rows {
        let Some(r) = y.checked_sub(grab_y0).map(|r| r as usize) else {
            continue;
        };
        if r >= s.height {
            continue;
        }
        let row = &s.data[r * s.stride..r * s.stride + s.width * 4];
        let (mut racc, mut rsum) = ([0f32; 3], 0f32);
        let mut x = x_from;
        while x < x_to {
            let (b, g, rr) = (row[x * 4], row[x * 4 + 1], row[x * 4 + 2]);
            let hi = rr.max(g).max(b);
            let lo = rr.min(g).min(b);
            let spread = f32::from(hi - lo) / 255.0;
            let mut wt = 1.0 + bright_weight * f32::from(hi) / 255.0 + chroma_weight * spread;
            // Near-white grey: text and subtitles.
            if lo > 200 && hi - lo < 24 {
                wt *= 0.25;
            }
            racc[0] += wt * lut[usize::from(rr)];
            racc[1] += wt * lut[usize::from(g)];
            racc[2] += wt * lut[usize::from(b)];
            rsum += wt;
            x += X_STEP;
        }
        for k in 0..3 {
            acc[k] += f64::from(rw * racc[k]);
        }
        wsum += f64::from(rw * rsum);
    }
    (wsum > 0.0).then(|| {
        [
            (acc[0] / wsum) as f32,
            (acc[1] / wsum) as f32,
            (acc[2] / wsum) as f32,
        ]
    })
}

/// The bar's measurement as one colour (mode `top`): its bins' weighted sums
/// inside the picture.
pub fn from_measurement(m: &Measurement) -> Option<C3> {
    let (mut acc, mut w) = ([0f64; 3], 0f64);
    for (s, wt) in m.sum.iter().zip(&m.weight) {
        for k in 0..3 {
            acc[k] += f64::from(s[k]);
        }
        w += f64::from(*wt);
    }
    (w > 0.0).then(|| {
        [
            (acc[0] / w) as f32,
            (acc[1] / w) as f32,
            (acc[2] / w) as f32,
        ]
    })
}

/// The strip's power supply steps up about 50 % in light when the summed duty
/// rises through `step` (about 0.135 of one channel's full duty) and steps back
/// only far below it (6-9 %). Left alone, light near the step shows a jump at a
/// random moment and, swinging across it, chatters. The guard gives the supply
/// a wider, explicit hysteresis: while low, the summed level is capped below the
/// step until the wanted level is well above it (then it goes high in one move);
/// while high, it is held above where the supply could fall back until the
/// wanted level is well below. Levels are the sum of the linear channels sent.
#[derive(Clone, Copy, Debug, Default)]
pub struct StepGuard {
    pub high: bool,
}

impl StepGuard {
    /// Cap while low, as a share of `step`.
    pub const LOW_CAP: f32 = 0.85;
    /// Floor while high (above the supply's fall-back range).
    pub const HIGH_FLOOR: f32 = 0.75;
    /// Wanted level that switches low -> high and high -> low.
    pub const GO_HIGH: f32 = 1.2;
    pub const GO_LOW: f32 = 0.45;

    /// Scales `c` (linear channels) so its sum keeps out of the ambiguous range.
    pub fn apply(&mut self, c: C3, step: f32) -> C3 {
        if step <= 0.0 {
            return c;
        }
        let sum = c[0] + c[1] + c[2];
        if self.high {
            if sum < Self::GO_LOW * step {
                self.high = false;
            }
        } else if sum > Self::GO_HIGH * step {
            self.high = true;
        }
        let target = if self.high {
            sum.max(Self::HIGH_FLOOR * step)
        } else {
            sum.min(Self::LOW_CAP * step)
        };
        if sum <= 1e-6 {
            if self.high {
                // Black while high: a dim grey at the floor keeps the supply up.
                let v = target / 3.0;
                return [v, v, v];
            }
            return c;
        }
        let k = target / sum;
        [c[0] * k, c[1] * k, c[2] * k]
    }
}

/// Time filter, grade and packet for the single-zone light.
#[derive(Default)]
pub struct UnderLight {
    temporal: Temporal,
    dark: Dark,
    pub guard: StepGuard,
    /// Last linear output (after level and guard).
    pub out: C3,
    pub packet: Vec<u8>,
    seen: bool,
}

impl UnderLight {
    fn params(p: &Params) -> Params {
        let mut q = p.clone();
        q.attack_ms *= p.under_slow;
        q.release_ms *= p.under_slow;
        q.slow_ms *= p.under_slow;
        q
    }

    pub fn observe(&mut self, t: f64, c: C3, p: &Params) {
        self.temporal.observe(t, &[c], &Self::params(p));
        self.seen = true;
    }

    /// Advances to `t` and builds `packet` (timeout `timeout_s`).
    pub fn render(&mut self, t: f64, dt: f32, p: &Params, timeout_s: u8) {
        let q = Self::params(p);
        let mut c = [0.0; 3];
        if self.seen {
            self.temporal.step(t, dt, &q);
            let z = self.temporal.y2[0];
            self.dark.update(t, dt, z[0], &q);
            let ok = [z[0], z[1] * p.under_sat, z[2] * p.under_sat];
            let lin = oklab_to_lin_gamut(ok);
            let level = p.under_level * self.dark.env;
            c = [lin[0] * level, lin[1] * level, lin[2] * level];
        }
        if p.under_step > 0.0 {
            c = self.guard.apply(c, p.under_step);
        }
        self.out = c;
        encode_drgb16(c, timeout_s, &mut self.packet);
    }

    /// Current filtered colour in Oklab (for logs).
    pub fn oklab(&self) -> C3 {
        self.temporal.y2.first().copied().unwrap_or([0.0; 3])
    }
}

/// One-LED DRGB16 frame: `[0x20, timeout, R16, G16, B16]`, little endian.
pub fn encode_drgb16(c: C3, timeout_s: u8, out: &mut Vec<u8>) {
    out.clear();
    out.push(0x20);
    out.push(timeout_s.clamp(1, 10));
    for v in c {
        let x = (v.clamp(0.0, 1.0) * 65535.0).round() as u16;
        out.extend_from_slice(&x.to_le_bytes());
    }
}

/// Oklab lightness of a linear colour (for tests and logs).
pub fn lightness(c: C3) -> f32 {
    lin_to_oklab(c)[0]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grab(w: usize, h: usize, f: impl Fn(usize, usize) -> [u8; 3]) -> Vec<u8> {
        let mut d = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let [r, g, b] = f(x, y);
                let i = (y * w + x) * 4;
                d[i] = b;
                d[i + 1] = g;
                d[i + 2] = r;
            }
        }
        d
    }

    #[test]
    fn bottom_reads_only_the_lowest_band() {
        // Top half red, bottom half blue.
        let (w, h) = (120, 100);
        let d = grab(w, h, |_, y| if y < 50 { [255, 0, 0] } else { [0, 0, 255] });
        let s = Strip {
            data: &d,
            stride: w * 4,
            width: w,
            height: h,
            x0: 0,
            screen_width: w,
        };
        let pic = PicBox {
            x0: 0,
            y0: 0,
            x1: w as u32,
            y1: h as u32,
        };
        let bottom = sample(&s, 0, pic, &rows(UnderMode::Bottom, pic, 0.25), 4.0, 2.0).unwrap();
        assert!(bottom[2] > 0.99 && bottom[0] < 0.01, "{bottom:?}");
        let avg = sample(&s, 0, pic, &rows(UnderMode::Average, pic, 0.25), 4.0, 2.0).unwrap();
        assert!(
            (avg[0] - 0.5).abs() < 0.05 && (avg[2] - 0.5).abs() < 0.05,
            "{avg:?}"
        );
        let wtd = sample(&s, 0, pic, &rows(UnderMode::Weighted, pic, 0.25), 4.0, 2.0).unwrap();
        assert!(wtd[2] > wtd[0] + 0.3, "{wtd:?}");
    }

    #[test]
    fn grab_offset_and_picture_columns_are_respected() {
        // Grab starts at screen row 40; picture box is columns 20..60, rows 40..80.
        let (w, h) = (100, 40);
        let d = grab(w, h, |x, _| {
            if (20..60).contains(&x) {
                [0, 255, 0]
            } else {
                [255, 255, 255]
            }
        });
        let s = Strip {
            data: &d,
            stride: w * 4,
            width: w,
            height: h,
            x0: 0,
            screen_width: w,
        };
        let pic = PicBox {
            x0: 20,
            y0: 40,
            x1: 60,
            y1: 80,
        };
        let c = sample(&s, 40, pic, &rows(UnderMode::Average, pic, 0.25), 4.0, 2.0).unwrap();
        assert!(c[1] > 0.99 && c[0] < 0.01, "{c:?}");
    }

    #[test]
    fn subtitles_weigh_little() {
        // Dark blue picture with a white line of text across 10 % of the band.
        let (w, h) = (200, 100);
        let d = grab(w, h, |_, y| {
            if (80..90).contains(&y) {
                [240, 240, 240]
            } else {
                [0, 0, 120]
            }
        });
        let s = Strip {
            data: &d,
            stride: w * 4,
            width: w,
            height: h,
            x0: 0,
            screen_width: w,
        };
        let pic = PicBox {
            x0: 0,
            y0: 0,
            x1: w as u32,
            y1: h as u32,
        };
        let c = sample(&s, 0, pic, &rows(UnderMode::Bottom, pic, 0.3), 4.0, 2.0).unwrap();
        // Blue still leads clearly.
        assert!(c[2] > 3.0 * c[0], "{c:?}");
    }

    #[test]
    fn guard_never_rests_in_the_ambiguous_range() {
        let step = 0.135;
        let mut g = StepGuard::default();
        // Rising slowly from dark to bright and back.
        let mut sums = Vec::new();
        for i in 0..=100 {
            let v = i as f32 / 100.0 * 0.3 / 3.0;
            let o = g.apply([v, v, v], step);
            sums.push((v * 3.0, o.iter().sum::<f32>(), g.high));
        }
        for i in (0..=100).rev() {
            let v = i as f32 / 100.0 * 0.3 / 3.0;
            let o = g.apply([v, v, v], step);
            sums.push((v * 3.0, o.iter().sum::<f32>(), g.high));
        }
        let mut switches = 0;
        for w in sums.windows(2) {
            if w[0].2 != w[1].2 {
                switches += 1;
            }
        }
        assert_eq!(switches, 2, "one switch up, one down");
        for (_, out, high) in &sums {
            if *high {
                assert!(*out >= StepGuard::HIGH_FLOOR * step - 1e-6);
            } else {
                assert!(*out <= StepGuard::LOW_CAP * step + 1e-6);
            }
        }
    }

    #[test]
    fn guard_keeps_hue() {
        let mut g = StepGuard::default();
        let o = g.apply([0.1, 0.02, 0.0], 0.135);
        assert!((o[0] / o[1] - 5.0).abs() < 1e-3);
    }

    #[test]
    fn packet_is_one_led_drgb16() {
        let mut p = Vec::new();
        encode_drgb16([1.0, 0.5, 0.0], 2, &mut p);
        assert_eq!(p.len(), 8);
        assert_eq!(p[0], 0x20);
        assert_eq!(p[1], 2);
        assert_eq!(u16::from_le_bytes([p[2], p[3]]), 65535);
        assert_eq!(u16::from_le_bytes([p[4], p[5]]), 32768);
        assert_eq!(u16::from_le_bytes([p[6], p[7]]), 0);
    }
}
