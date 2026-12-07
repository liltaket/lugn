//! Physical layout of the bar under the screen and which part of the picture each
//! LED stands for.
//!
//! Positions are millimetres from the screen's horizontal centre (+ = right). The
//! lamp15 bar has two banks of 20 LEDs with the mount between them, so there is a
//! gap between LED 19 and 20 (in physical, left-to-right "slot" order; the packet
//! order may be flipped).

use crate::analyse::{BINS, Measurement};
use crate::color::C3;
use crate::config::Profile;
use crate::probe::PicBox;

/// Where the LEDs sit.
#[derive(Clone, Debug, PartialEq)]
pub struct Layout {
    /// Centre of each LED, left to right, mm from the screen centre.
    pub x_mm: Vec<f32>,
    pub pitch: f32,
    /// Index of the last LED before the gap (None: one bank).
    pub gap_after: Option<usize>,
}

impl Layout {
    /// `span`: centre of the first to centre of the last LED; `gap`: centre to centre
    /// across the mount; `offset`: bar centre relative to the screen centre. With an
    /// odd or small LED count the LEDs are spread evenly (no gap).
    pub fn new(leds: usize, span: f32, gap: f32, offset: f32) -> Layout {
        let n = leds.max(1);
        let two_banks = n >= 4 && n.is_multiple_of(2) && gap > 0.0;
        let (pitch, gap_after) = if two_banks {
            ((span - gap).max(1.0) / (n - 2) as f32, Some(n / 2 - 1))
        } else {
            (span / (n.max(2) - 1) as f32, None)
        };
        let start = offset - span / 2.0;
        let x_mm = (0..n)
            .map(|k| match gap_after {
                Some(g) if k > g => start + g as f32 * pitch + gap + (k - g - 1) as f32 * pitch,
                _ => start + k as f32 * pitch,
            })
            .collect();
        Layout {
            x_mm,
            pitch,
            gap_after,
        }
    }

    pub fn left(&self) -> f32 {
        self.x_mm[0]
    }

    pub fn right(&self) -> f32 {
        *self.x_mm.last().expect("at least one LED")
    }
}

/// How the picture is laid onto the bar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mapping {
    /// Each LED shows the part of the picture right above it.
    Physical,
    /// The whole picture is compressed onto the bar.
    Fit,
    /// Physical while the picture covers the bar and is at most `AUTO_FIT_RATIO`
    /// times as wide, else fit (full 32:9, a small video window).
    Auto,
}

/// Pictures wider than this many times the bar (plus one pitch) are fitted in
/// `Mapping::Auto`: 16:9 on this screen (596 mm vs ~507 mm) is physical, full
/// 32:9 (1193 mm) is fitted.
pub const AUTO_FIT_RATIO: f32 = 1.5;

/// Sample window of each LED (slot order), in mm from the screen centre, for a
/// picture spanning `pic` (left, right) mm. `overlap` widens each window by that
/// fraction of the pitch. Returns the mapping actually used.
pub fn windows(
    layout: &Layout,
    pic: (f32, f32),
    mapping: Mapping,
    overlap: f32,
    out: &mut Vec<(f32, f32)>,
) -> Mapping {
    let n = layout.x_mm.len();
    out.clear();
    let (pl, pr) = (
        pic.0.min(pic.1),
        pic.0.max(pic.1).max(pic.0.min(pic.1) + 1.0),
    );
    let bar_l = layout.left() - layout.pitch / 2.0;
    let bar_w = layout.right() - layout.left() + layout.pitch;
    let covers = pl <= bar_l + layout.pitch && pr >= bar_l + bar_w - layout.pitch;
    let used = match mapping {
        Mapping::Auto if covers && pr - pl <= AUTO_FIT_RATIO * bar_w => Mapping::Physical,
        Mapping::Auto => Mapping::Fit,
        m => m,
    };
    if used == Mapping::Fit {
        // Equal shares of the picture. The mount's gap is not part of it: mapping
        // positions would squeeze a wide stretch of the middle into the two LEDs
        // beside the mount, and something there would light a third as much.
        let share = (pr - pl) / n as f32;
        let half = share * (1.0 + overlap) / 2.0;
        out.extend((0..n).map(|k| {
            let c = pl + (k as f32 + 0.5) * share;
            ((c - half).max(pl), (c + half).min(pr))
        }));
        return used;
    }
    // Map bar coordinates to picture coordinates.
    let (scale, map) = match used {
        Mapping::Fit => {
            let s = (pr - pl) / bar_w;
            (
                s,
                Box::new(move |x: f32| pl + (x - bar_l) * s) as Box<dyn Fn(f32) -> f32>,
            )
        }
        _ => (1.0, Box::new(|x: f32| x) as Box<dyn Fn(f32) -> f32>),
    };
    let half = layout.pitch * scale * (1.0 + overlap) / 2.0;
    let gap_mid = layout
        .gap_after
        .map(|g| map((layout.x_mm[g] + layout.x_mm[g + 1]) / 2.0));
    for k in 0..n {
        let c = map(layout.x_mm[k]);
        let (mut a, mut b) = (c - half, c + half);
        // The outermost LEDs also take in the picture beyond the bar's ends.
        if k == 0 {
            a = a.min(pl);
        }
        if k == n - 1 {
            b = b.max(pr);
        }
        // The LEDs next to the mount reach to its middle, so the middle of the
        // picture is still shown.
        if let (Some(g), Some(m)) = (layout.gap_after, gap_mid) {
            if k == g {
                b = b.max(m);
            } else if k == g + 1 {
                a = a.min(m);
            }
        }
        // Clip to the picture; an LED beyond the picture shows its nearest edge.
        let min_w = (layout.pitch * scale).min(pr - pl) * 0.5;
        let (mut a, mut b) = (a.max(pl), b.min(pr));
        if b - a < min_w {
            if c < pl + min_w {
                (a, b) = (pl, pl + min_w);
            } else {
                (a, b) = (pr - min_w, pr);
            }
        }
        out.push((a, b));
    }
    used
}

/// Per-LED colours from a measurement's bins: each LED averages the bins under its
/// window (weighted by how much of each bin it covers and by the pixel weights, so
/// saturated and bright parts dominate). Windows are cached per picture box.
#[derive(Default)]
pub struct Sampler {
    key: Option<Key>,
    pub layout: Option<Layout>,
    /// Windows in mm and the mapping used, for the preview.
    pub windows_mm: Vec<(f32, f32)>,
    pub used: Option<Mapping>,
    cover: Vec<Vec<(usize, f32)>>,
}

#[derive(Clone, PartialEq)]
struct Key {
    leds: usize,
    pic: PicBox,
    screen: (u32, u32),
    mm: [f32; 2],
    bar: [f32; 4],
    mapping: Mapping,
}

/// The bar layout of a profile (a bar with few LEDs, the stock firmware's three
/// zones, has no gap).
pub fn layout_for(prof: &Profile, leds: usize) -> Layout {
    let gap = if leds >= 8 { prof.bar_gap_mm } else { 0.0 };
    Layout::new(leds, prof.bar_span_mm, gap, prof.bar_offset_mm)
}

impl Sampler {
    /// Writes one linear colour per LED, left to right, into `out`.
    pub fn sample(&mut self, m: &Measurement, prof: &Profile, leds: usize, out: &mut Vec<C3>) {
        let screen = m.screen;
        let pic = m.pic.unwrap_or(PicBox::full(screen.0, screen.1));
        let mapping = if leds < 8 { Mapping::Fit } else { prof.mapping };
        let key = Key {
            leds,
            pic,
            screen,
            mm: prof.screen_mm,
            bar: [
                prof.bar_span_mm,
                prof.bar_gap_mm,
                prof.bar_offset_mm,
                prof.window_overlap,
            ],
            mapping,
        };
        if self.key.as_ref() != Some(&key) {
            self.rebuild(&key);
            self.key = Some(key);
        }
        out.clear();
        for cov in &self.cover {
            let (mut acc, mut w) = ([0f32; 3], 0f32);
            for &(b, f) in cov {
                if b < m.sum.len() {
                    let s = m.sum[b];
                    acc[0] += f * s[0];
                    acc[1] += f * s[1];
                    acc[2] += f * s[2];
                    w += f * m.weight[b];
                }
            }
            out.push(if w > 0.0 {
                [acc[0] / w, acc[1] / w, acc[2] / w]
            } else {
                [0.0; 3]
            });
        }
    }

    fn rebuild(&mut self, k: &Key) {
        let layout = Layout::new(
            k.leds,
            k.bar[0],
            if k.leds >= 8 { k.bar[1] } else { 0.0 },
            k.bar[2],
        );
        let sw = k.screen.0.max(1) as f32;
        let ppm = sw / k.mm[0].max(1.0);
        let cx = sw / 2.0;
        let pic_mm = (
            (k.pic.x0 as f32 - cx) / ppm,
            (k.pic.x1.max(k.pic.x0 + 1) as f32 - cx) / ppm,
        );
        self.used = Some(windows(
            &layout,
            pic_mm,
            k.mapping,
            k.bar[3],
            &mut self.windows_mm,
        ));
        let bw = sw / BINS as f32;
        self.cover = self
            .windows_mm
            .iter()
            .map(|&(a, b)| {
                let (pa, pb) = (cx + a * ppm, cx + b * ppm);
                let first = ((pa / bw).floor().max(0.0) as usize).min(BINS - 1);
                let last = ((pb / bw).ceil().max(1.0) as usize).min(BINS);
                (first..last.max(first + 1))
                    .map(|i| {
                        let (l, r) = (i as f32 * bw, (i + 1) as f32 * bw);
                        (i, ((r.min(pb) - l.max(pa)) / bw).clamp(0.01, 1.0))
                    })
                    .collect()
            })
            .collect();
        self.layout = Some(layout);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_banks_with_a_gap() {
        let l = Layout::new(40, 496.0, 80.0, 0.0);
        assert_eq!(l.gap_after, Some(19));
        assert!((l.left() + 248.0).abs() < 1e-3 && (l.right() - 248.0).abs() < 1e-3);
        assert!((l.x_mm[20] - l.x_mm[19] - 80.0).abs() < 1e-3);
        assert!((l.x_mm[1] - l.x_mm[0] - l.pitch).abs() < 1e-3);
        assert!((l.pitch - 416.0 / 38.0).abs() < 1e-3);
        // Symmetric about the centre.
        assert!((l.x_mm[19] + l.x_mm[20]).abs() < 1e-3);
    }

    #[test]
    fn sixteen_nine_is_physical_with_overhang_and_the_gap_covered() {
        let l = Layout::new(40, 496.0, 80.0, 0.0);
        let mut w = Vec::new();
        let used = windows(&l, (-298.0, 298.0), Mapping::Auto, 0.5, &mut w);
        assert_eq!(used, Mapping::Physical);
        // Outer LEDs reach the picture edges (~5 cm beyond the bar).
        assert_eq!(w[0].0, -298.0);
        assert_eq!(w[39].1, 298.0);
        // LED 19 and 20 meet in the middle of the gap.
        assert!(w[19].1 >= 0.0 && w[20].0 <= 0.0);
        // An inner LED looks at the picture right above it.
        let c = (w[10].0 + w[10].1) / 2.0;
        assert!((c - l.x_mm[10]).abs() < 1e-3);
    }

    #[test]
    fn full_width_is_fitted_in_auto() {
        let l = Layout::new(40, 496.0, 80.0, 0.0);
        let mut w = Vec::new();
        let used = windows(&l, (-596.5, 596.5), Mapping::Auto, 0.5, &mut w);
        assert_eq!(used, Mapping::Fit);
        assert_eq!(w[0].0, -596.5);
        assert_eq!(w[39].1, 596.5);
        assert!(w.windows(2).all(|p| p[1].0 > p[0].0));
        let used = windows(&l, (-596.5, 596.5), Mapping::Physical, 0.5, &mut w);
        assert_eq!(used, Mapping::Physical);
        assert!(w[0].0 == -596.5 && (w[1].0 - (l.x_mm[1] - l.pitch * 0.75)).abs() < 1e-3);
        // A video window that does not cover the bar is fitted too.
        let used = windows(&l, (-525.0, -77.0), Mapping::Auto, 0.5, &mut w);
        assert_eq!(used, Mapping::Fit);
    }

    #[test]
    fn a_fitted_picture_gives_every_led_the_same_share() {
        let layout = Layout::new(40, 496.0, 80.0, 0.0);
        let mut out = Vec::new();
        windows(&layout, (-596.0, 596.0), Mapping::Fit, 0.1, &mut out);
        assert_eq!((out[0].0, out[39].1), (-596.0, 596.0));
        // Something 130 mm wide lights as many LEDs in the middle as to the side.
        let lit = |at: f32| {
            out.iter()
                .filter(|(a, b)| *b > at - 65.0 && *a < at + 65.0)
                .count()
        };
        assert!(
            lit(0.0).abs_diff(lit(300.0)) <= 1,
            "{} {}",
            lit(0.0),
            lit(300.0)
        );
        assert!(out.windows(2).all(|w| w[0].1 >= w[1].0), "no gaps");
    }

    #[test]
    fn leds_beyond_a_narrow_picture_show_its_edge() {
        let l = Layout::new(40, 496.0, 80.0, 0.0);
        let mut w = Vec::new();
        windows(&l, (-100.0, 100.0), Mapping::Physical, 0.5, &mut w);
        assert!(w.iter().all(|(a, b)| *a >= -100.0 && *b <= 100.0 && b > a));
        assert!(w[0].0 == -100.0 && w[39].1 == 100.0);
    }
}
