//! From the captured band at the top of the picture to per-bin colours.
//!
//! The band starts at the picture's top edge (see `probe`) and is `depth` of its
//! height deep. Rows weigh `exp(-y / decay)` from the top edge (decay = 0.4 x the
//! band), rows and columns are subsampled. The screen width is cut into `BINS`
//! fixed bins (screen coordinates, so a capture of only the picture's x-range
//! changes nothing downstream); each bin keeps a weighted linear-light sum in which
//! saturated and bright pixels weigh more, so a fire on a dull background reads as
//! fire. Small highlights much brighter than their neighbourhood (text, subtitles,
//! a lamp in a dark scene) are winsorised, saturated ones twice as loosely.

use crate::color::{C3, lin_to_oklab, luminance, smoothstep, srgb_lut};
use crate::config::{Params, Profile, Quality};
use crate::deep::{Deep, Plan};
use crate::probe::PicBox;
use std::time::Instant;

/// A screen rectangle: x, y, width, height in logical pixels.
pub type Rect = (u32, u32, u32, u32);

/// Bins across the full screen width (20 px each at 5120).
pub const BINS: usize = 256;
/// Rows actually read from the band (spread over its depth).
pub const ROWS_READ: usize = 48;

/// A BGRX/BGRA capture: `height` rows of `width` pixels whose top-left pixel is
/// screen pixel (`x0`, `y0`) of a `screen_width`-wide screen.
#[derive(Clone, Copy)]
pub struct Strip<'a> {
    pub data: &'a [u8],
    pub stride: usize,
    pub width: usize,
    pub height: usize,
    pub x0: usize,
    pub screen_width: usize,
}

/// One analysed capture.
#[derive(Clone, Debug, Default)]
pub struct Measurement {
    /// Capture time, seconds since start.
    pub t: f64,
    /// Weighted sum of linear RGB per bin.
    pub sum: Vec<C3>,
    pub weight: Vec<f32>,
    /// The picture box (screen px) and the captured band (x, y, w, h).
    pub pic: Option<PicBox>,
    pub band: (u32, u32, u32, u32),
    pub screen: (u32, u32),
}

impl Measurement {
    pub fn mean(&self, i: usize) -> C3 {
        let w = self.weight[i];
        if w > 0.0 {
            let s = self.sum[i];
            [s[0] / w, s[1] / w, s[2] / w]
        } else {
            [0.0; 3]
        }
    }
}

/// Pixel weight tables (by byte spread max-min and by brightest byte).
pub struct Weights {
    chroma: [f32; 256],
    bright: [f32; 256],
}

impl Weights {
    pub fn new(chroma_weight: f32, bright_weight: f32) -> Weights {
        Weights {
            chroma: std::array::from_fn(|d| chroma_weight * d as f32 / 255.0),
            bright: std::array::from_fn(|v| 1.0 + bright_weight * v as f32 / 255.0),
        }
    }
}

/// Fills `m.sum`/`m.weight` from a band whose top row is the picture's top edge.
pub fn accumulate(s: &Strip, p: &Params, w: &Weights, m: &mut Measurement) {
    let mut mass = vec![0.0; BINS];
    accumulate_top(s, p, w, m, &mut mass);
    if p.highlight_cap > 0.0 {
        cap_grey_highlights(m, p.highlight_cap);
    }
}

/// The top band into `m` (cleared) and the weighted pixel count per bin into `mass`.
fn accumulate_top(s: &Strip, p: &Params, w: &Weights, m: &mut Measurement, mass: &mut [f32]) {
    m.sum.clear();
    m.sum.resize(BINS, [0.0; 3]);
    m.weight.clear();
    m.weight.resize(BINS, 0.0);
    mass.fill(0.0);
    let x_step = match p.quality {
        Quality::Fast => 4,
        Quality::Full => 2,
    };
    let y_step = (s.height / ROWS_READ).max(1);
    let decay = (s.height as f32 * 0.4).max(1.0);
    accumulate_rows(
        s,
        (0..s.height)
            .step_by(y_step)
            .map(|y| (y, (-(y as f32) / decay).exp())),
        x_step,
        w,
        &mut m.sum,
        &mut m.weight,
        mass,
    );
}

/// Adds rows `(y, row weight)` of `s` to per-bin sums: `sum` += weighted linear
/// colour, `weight` += pixel weights, `mass` += pixels read (all times the row
/// weight).
pub fn accumulate_rows(
    s: &Strip,
    rows: impl Iterator<Item = (usize, f32)>,
    x_step: usize,
    w: &Weights,
    sum: &mut [C3],
    weight: &mut [f32],
    mass: &mut [f32],
) {
    if s.width == 0 || s.height == 0 || s.screen_width == 0 {
        return;
    }
    let lut = srgb_lut();
    for (y, rw) in rows {
        if y >= s.height {
            break;
        }
        let row = &s.data[y * s.stride..y * s.stride + s.width * 4];
        let mut x = 0;
        while x < s.width {
            let sx = s.x0 + x;
            let bin = (sx * BINS / s.screen_width).min(BINS - 1);
            let bin_end = ((bin + 1) * s.screen_width)
                .div_ceil(BINS)
                .min(s.x0 + s.width);
            let (mut acc, mut wsum, mut n) = ([0f32; 3], 0f32, 0f32);
            while x < s.width && s.x0 + x < bin_end {
                let px = &row[x * 4..x * 4 + 3];
                let (b, g, r) = (px[0], px[1], px[2]);
                let hi = r.max(g).max(b);
                let lo = r.min(g).min(b);
                let wt = w.bright[usize::from(hi)] + w.chroma[usize::from(hi - lo)];
                acc[0] += wt * lut[usize::from(r)];
                acc[1] += wt * lut[usize::from(g)];
                acc[2] += wt * lut[usize::from(b)];
                wsum += wt;
                n += 1.0;
                x += x_step;
            }
            let su = &mut sum[bin];
            su[0] += rw * acc[0];
            su[1] += rw * acc[1];
            su[2] += rw * acc[2];
            weight[bin] += rw * wsum;
            mass[bin] += rw * n;
        }
    }
}

/// A grey bin brighter than `cap` x the median luminance of its neighbourhood
/// (+-12 bins) counts only up to that level; a saturated one is compared with the
/// upper quartile and allowed twice as far.
fn cap_grey_highlights(m: &mut Measurement, cap: f32) {
    let lums: Vec<f32> = (0..BINS)
        .map(|i| {
            if m.weight[i] > 0.0 {
                luminance(m.mean(i))
            } else {
                -1.0
            }
        })
        .collect();
    let mut near = [0f32; 25];
    for i in 0..BINS {
        if lums[i] <= 0.0 {
            continue;
        }
        let mut k = 0;
        for &l in &lums[i.saturating_sub(12)..(i + 13).min(BINS)] {
            if l >= 0.0 {
                near[k] = l;
                k += 1;
            }
        }
        let part = &mut near[..k];
        part.sort_unstable_by(f32::total_cmp);
        let median = part[k / 2];
        if lums[i] <= median * cap {
            continue;
        }
        // Saturated highlights are measured against the upper quartile (an object
        // over a third of the neighbourhood wide is never capped) and may stand
        // out twice as far as grey ones.
        let c = lin_to_oklab(m.mean(i));
        let s = smoothstep(0.04, 0.12, c[1].hypot(c[2]));
        let reference = median + (part[k * 3 / 4] - median) * s;
        let limit = (reference * cap * (1.0 + s)).max(reference + 0.01);
        if lums[i] > limit {
            let k = limit / lums[i];
            m.sum[i] = m.sum[i].map(|v| v * k);
        }
    }
}

/// The band to capture under a picture box: its x-range, from its top edge,
/// `depth` of its height (at least 8, at most `max_rows` rows).
pub fn band_for(pic: PicBox, depth: f32, max_rows: u32) -> (u32, u32, u32, u32) {
    let h = ((pic.height() as f32 * depth).round() as u32)
        .clamp(8, max_rows.max(8))
        .min(pic.height().max(1));
    (pic.x0, pic.y0, pic.width().max(1), h)
}

/// When to probe: at `probe_hz` while a decision is pending or the band showed
/// evidence that the picture changed, otherwise every `probe_slow_s`.
#[derive(Clone, Copy, Debug, Default)]
pub struct ProbeClock {
    last: Option<f64>,
}

impl ProbeClock {
    pub fn due(&self, t: f64, p: &Params, pending: bool, evidence: bool) -> bool {
        if !p.box_auto || p.probe_hz <= 0.0 {
            return false;
        }
        let Some(last) = self.last else { return true };
        let since = t - last;
        if pending || evidence {
            since >= 1.0 / f64::from(p.probe_hz)
        } else {
            since >= f64::from(p.probe_slow_s)
        }
    }

    pub fn done(&mut self, t: f64) {
        self.last = Some(t);
    }
}

/// Extra pixels grabbed around the band (left, right, above) to notice a picture
/// that grew; they are not analysed as picture.
pub const MARGIN: u32 = 16;

/// What the band and its margins looked like right after the last probe.
#[derive(Clone, Copy, Debug)]
struct Signs {
    /// Mean luma of the left / right / top margin (None: no margin there).
    margin: [Option<f32>; 3],
    /// Share of lit pixels in the band's top rows, left and right columns.
    inner: [f32; 3],
}

/// Capture-side state shared by the binary and the simulator: the box, the pixel
/// weights, the last measurement and its costs, and the evidence that the picture
/// changed (to probe sooner).
pub struct Eye {
    pub pic: PicBox,
    screen: (u32, u32),
    weights: Weights,
    weights_key: (f32, f32),
    pub m: Measurement,
    /// Microseconds of the last band analysis.
    pub band_us: f32,
    reference: Option<Signs>,
    evidence: bool,
    /// Weighted pixels per bin of the last top band.
    mass: Vec<f32>,
    /// Per bin: how lit the top is (smoothed top lightness, 0 dark .. 1 lit), in
    /// time and over +-2 bins, and when it was last updated.
    pub fill: Vec<f32>,
    level: Vec<f32>,
    fill_t: Option<f64>,
    /// Top band colours (Oklab) of the last capture and the time of the last scene
    /// cut seen in them (older deep cells are not used).
    prev: Vec<Option<C3>>,
    pub cut_t: f64,
    /// Per bin: when the top last changed sharply there (or the scene cut).
    pub changed_t: Vec<f64>,
    deep_wanted: bool,
    /// The deep part per bin (per top pixel), raw and smoothed in time.
    deep_num: Vec<C3>,
    deep_den: Vec<f32>,
    deep_num_s: Vec<C3>,
    deep_den_s: Vec<f32>,
    deep_t: Option<f64>,
}

/// Linear luminance at which the top counts as half lit (about sRGB 48).
pub const FILL_HALF: f32 = 0.03;
/// Time constant of the per-bin fill.
pub const FILL_TAU_S: f32 = 0.3;

impl Eye {
    pub fn new(screen_w: u32, screen_h: u32) -> Eye {
        Eye {
            pic: PicBox::full(screen_w, screen_h),
            screen: (screen_w, screen_h),
            weights: Weights::new(0.0, 0.0),
            weights_key: (-1.0, -1.0),
            m: Measurement {
                screen: (screen_w, screen_h),
                ..Measurement::default()
            },
            band_us: 0.0,
            reference: None,
            evidence: false,
            mass: vec![0.0; BINS],
            fill: vec![1.0; BINS],
            level: vec![0.0; BINS],
            fill_t: None,
            prev: vec![None; BINS],
            cut_t: f64::NEG_INFINITY,
            changed_t: vec![f64::NEG_INFINITY; BINS],
            deep_wanted: false,
            deep_num: vec![[0.0; 3]; BINS],
            deep_den: vec![0.0; BINS],
            deep_num_s: vec![[0.0; 3]; BINS],
            deep_den_s: vec![0.0; BINS],
            deep_t: None,
        }
    }

    pub fn screen(&self) -> (u32, u32) {
        self.screen
    }

    /// The screen minus the profile's crop and top rows.
    pub fn allowed(&self, prof: &Profile) -> PicBox {
        let (w, h) = self.screen();
        let x0 = (w as f32 * prof.crop_left).round() as u32;
        let x1 = w - (w as f32 * prof.crop_right).round() as u32;
        PicBox {
            x0,
            y0: prof.skip_top.min(h.saturating_sub(8)),
            x1: x1.max(x0 + 8).min(w),
            y1: h,
        }
    }

    /// A new box from the probe: the evidence starts over.
    pub fn set_picture(&mut self, pic: PicBox) {
        self.pic = pic;
        self.reference = None;
        self.evidence = false;
    }

    /// The band showed that the picture may have changed since the last probe.
    pub fn take_evidence(&mut self) -> bool {
        std::mem::take(&mut self.evidence)
    }

    /// The picture box in use (the allowed screen when detection is off).
    pub fn picture(&self, p: &Params, prof: &Profile) -> PicBox {
        if p.box_auto && p.probe_hz > 0.0 {
            self.pic
        } else {
            self.allowed(prof)
        }
    }

    /// The band to analyse (x, y, w, h) and the area to grab: the band plus
    /// `MARGIN` left, right and above, within the allowed screen.
    pub fn band(&self, p: &Params, prof: &Profile) -> (Rect, Rect) {
        let band = band_for(self.picture(p, prof), p.depth, p.max_rows);
        let a = self.allowed(prof);
        let x0 = band.0.saturating_sub(MARGIN).max(a.x0);
        let y0 = band.1.saturating_sub(MARGIN).max(a.y0);
        let x1 = (band.0 + band.2 + MARGIN).min(a.x1).max(band.0 + band.2);
        (band, (x0, y0, x1 - x0, band.1 + band.3 - y0))
    }

    /// A scene cut dropped the deep cells: a deep round should come at once.
    pub fn take_deep_wanted(&mut self) -> bool {
        std::mem::take(&mut self.deep_wanted)
    }

    /// The deep plan for the picture in use (None: top band only).
    pub fn deep_plan(&self, p: &Params, prof: &Profile) -> Option<Plan> {
        Plan::new(self.picture(p, prof), p)
    }

    /// Analyses a grab of `area` (from `band()`); `s.x0` must be `area.0`. The
    /// `deep` cells (if any, for the current plan) are added below the band.
    #[allow(clippy::too_many_arguments)]
    pub fn measure(
        &mut self,
        s: &Strip,
        area: (u32, u32, u32, u32),
        band: (u32, u32, u32, u32),
        t: f64,
        p: &Params,
        prof: &Profile,
        deep: Option<&Deep>,
    ) -> &Measurement {
        let t0 = Instant::now();
        if self.weights_key != (p.chroma_weight, p.bright_weight) {
            self.weights = Weights::new(p.chroma_weight, p.bright_weight);
            self.weights_key = (p.chroma_weight, p.bright_weight);
        }
        let (ox, oy) = ((band.0 - area.0) as usize, (band.1 - area.1) as usize);
        let inner = Strip {
            data: &s.data[oy * s.stride + ox * 4..],
            stride: s.stride,
            width: (band.2 as usize).min(s.width - ox),
            height: (band.3 as usize).min(s.height - oy),
            x0: band.0 as usize,
            screen_width: s.screen_width,
        };
        accumulate_top(&inner, p, &self.weights, &mut self.m, &mut self.mass);
        self.update_fill(t);
        self.check_cut(t, p);
        if let (Some(deep), Some(plan)) = (deep, self.deep_plan(p, prof)) {
            deep.merge(
                &plan,
                t,
                &self.changed_t,
                p,
                &self.fill,
                &mut self.deep_num,
                &mut self.deep_den,
            );
            let sweep_s = if deep.whole {
                0.0
            } else {
                plan.phases as f32 / p.deep_hz.max(0.1)
            };
            self.add_deep(t, sweep_s);
        } else {
            self.deep_t = None;
        }
        if p.highlight_cap > 0.0 {
            cap_grey_highlights(&mut self.m, p.highlight_cap);
        }
        let now = signs(s, ox, oy, &inner, p.bar_threshold);
        match self.reference {
            None => self.reference = Some(now),
            Some(r) => {
                let moved = (0..3).any(|k| match (r.margin[k], now.margin[k]) {
                    (Some(a), Some(b)) => (a - b).abs() > 6.0,
                    _ => false,
                });
                let blacked = (0..3).any(|k| r.inner[k] > 0.5 && now.inner[k] < 0.05);
                if moved || blacked {
                    self.evidence = true;
                }
            }
        }
        self.m.t = t;
        self.m.pic = Some(self.picture(p, prof));
        self.m.band = band;
        self.m.screen = self.screen();
        self.band_us = t0.elapsed().as_secs_f32() * 1e6;
        &self.m
    }
}

impl Eye {
    /// Adds the deep part, smoothed over half a sweep of the cells (`sweep_s`) so
    /// cells refreshed at different times do not make a moving thing wobble. A bin
    /// whose deep part was just dropped (sharp change) starts over at once.
    fn add_deep(&mut self, t: f64, sweep_s: f32) {
        let alpha = match self.deep_t {
            Some(t0) if t > t0 => 1.0 - (-((t - t0) as f32) / (0.5 * sweep_s).max(0.01)).exp(),
            Some(_) => 0.0,
            None => 1.0,
        };
        self.deep_t = Some(t);
        for b in 0..BINS {
            if self.deep_den[b] <= 0.0 {
                self.deep_num_s[b] = [0.0; 3];
                self.deep_den_s[b] = 0.0;
            } else if self.deep_den_s[b] <= 0.0 {
                self.deep_num_s[b] = self.deep_num[b];
                self.deep_den_s[b] = self.deep_den[b];
            } else {
                for ch in 0..3 {
                    self.deep_num_s[b][ch] +=
                        alpha * (self.deep_num[b][ch] - self.deep_num_s[b][ch]);
                }
                self.deep_den_s[b] += alpha * (self.deep_den[b] - self.deep_den_s[b]);
            }
            let m = self.mass[b];
            if m > 0.0 && self.m.weight[b] > 0.0 {
                for ch in 0..3 {
                    self.m.sum[b][ch] += self.deep_num_s[b][ch] * m;
                }
                self.m.weight[b] += self.deep_den_s[b] * m;
            }
        }
    }

    /// A scene cut in the top band (median bin change over `p.cut`), or sharp
    /// changes in some bins: older deep cells are not used there, and a deep
    /// round is wanted soon if the change is wide (8 bins or more).
    fn check_cut(&mut self, t: f64, p: &Params) {
        let mut d = Vec::with_capacity(BINS);
        let mut sharp = 0;
        for i in 0..BINS {
            let now = (self.m.weight[i] > 0.0).then(|| lin_to_oklab(self.m.mean(i)));
            if let (Some(a), Some(b)) = (now, self.prev[i]) {
                let x = crate::color::dist(a, b);
                if x > p.cut {
                    self.changed_t[i] = t;
                    sharp += 1;
                }
                d.push(x);
            }
            self.prev[i] = now;
        }
        if !d.is_empty() {
            let k = d.len() / 2;
            let (_, median, _) = d.select_nth_unstable_by(k, f32::total_cmp);
            if *median > p.cut {
                self.cut_t = t;
                self.changed_t.fill(t);
            }
        }
        if sharp >= 8 {
            self.deep_wanted = true;
        }
    }

    /// Per-bin top lightness (mean of +-2 bins), smoothed in time, as a 0..1 fill.
    fn update_fill(&mut self, t: f64) {
        let m = &self.m;
        let alpha = match self.fill_t {
            Some(t0) if t > t0 => 1.0 - (-((t - t0) as f32) / FILL_TAU_S).exp(),
            Some(_) => 0.0,
            None => 1.0,
        };
        self.fill_t = Some(t);
        let lum: Vec<Option<f32>> = (0..BINS)
            .map(|i| (m.weight[i] > 0.0).then(|| luminance(m.mean(i))))
            .collect();
        for i in 0..BINS {
            let (mut acc, mut n) = (0f32, 0f32);
            for l in lum[i.saturating_sub(2)..(i + 3).min(BINS)].iter().flatten() {
                acc += l;
                n += 1.0;
            }
            if n > 0.0 {
                self.level[i] += alpha * (acc / n - self.level[i]);
            }
            let l = self.level[i].max(0.0);
            self.fill[i] = l / (l + FILL_HALF);
        }
    }
}

/// Margin lumas and the lit share of the band's edges (sampled sparsely).
fn signs(s: &Strip, ox: usize, oy: usize, inner: &Strip, threshold: u8) -> Signs {
    let luma = |x: usize, y: usize| {
        let p = &s.data[y * s.stride + x * 4..y * s.stride + x * 4 + 3];
        0.0722 * f32::from(p[0]) + 0.7152 * f32::from(p[1]) + 0.2126 * f32::from(p[2])
    };
    let lit = |x: usize, y: usize| {
        let p = &s.data[y * s.stride + x * 4..y * s.stride + x * 4 + 3];
        p[0].max(p[1]).max(p[2]) > threshold
    };
    let mean = |xs: std::ops::Range<usize>, ys: std::ops::Range<usize>| -> Option<f32> {
        let (mut acc, mut n) = (0f32, 0f32);
        for y in ys.step_by(4) {
            for x in xs.clone().step_by(4) {
                acc += luma(x, y);
                n += 1.0;
            }
        }
        (n > 0.0).then(|| acc / n)
    };
    let share = |xs: std::ops::Range<usize>, ys: std::ops::Range<usize>| -> f32 {
        let (mut on, mut n) = (0f32, 0f32);
        for y in ys.step_by(2) {
            for x in xs.clone().step_by(4) {
                on += f32::from(u8::from(lit(x, y)));
                n += 1.0;
            }
        }
        if n > 0.0 { on / n } else { 0.0 }
    };
    let (iw, ih) = (inner.width, inner.height);
    let rows = oy..oy + ih;
    let edge = 8.min(iw / 4).max(1);
    Signs {
        margin: [
            mean(0..ox, rows.clone()),
            mean(ox + iw..s.width, rows.clone()),
            mean(ox..ox + iw, 0..oy),
        ],
        inner: [
            share(ox..ox + iw, oy..oy + 8.min(ih)),
            share(ox..ox + edge, rows.clone()),
            share(ox + iw - edge..ox + iw, rows),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip_of(width: usize, height: usize, f: impl Fn(usize, usize) -> [u8; 3]) -> Vec<u8> {
        let mut v = Vec::with_capacity(width * height * 4);
        for y in 0..height {
            for x in 0..width {
                let [r, g, b] = f(x, y);
                v.extend_from_slice(&[b, g, r, 255]);
            }
        }
        v
    }

    #[test]
    fn saturated_objects_dominate_their_bin_and_grey_text_is_capped() {
        let w = 2560;
        // Bins 96..104: half dull grey, half orange (fire between smoke). Bin 200:
        // a white text line on dark.
        let data = strip_of(w, 40, |x, y| {
            let bin = x * BINS / w;
            let fire = (96..105).contains(&bin);
            if fire && x % 4 < 2 {
                [255, 120, 0]
            } else if fire {
                [60, 60, 60]
            } else if bin == 200 && y < 4 {
                [230, 230, 230]
            } else {
                [10, 10, 12]
            }
        });
        let s = Strip {
            data: &data,
            stride: w * 4,
            width: w,
            height: 40,
            x0: 0,
            screen_width: w,
        };
        let p = Params::default();
        let mut m = Measurement::default();
        accumulate(
            &s,
            &p,
            &Weights::new(p.chroma_weight, p.bright_weight),
            &mut m,
        );
        let fire = m.mean(100);
        // Plain mean would be about 0.5 red, 0.1 green; the orange wins clearly.
        assert!(fire[0] > 0.65 && fire[0] > 3.0 * fire[1], "{fire:?}");
        let text = luminance(m.mean(200));
        let around = luminance(m.mean(190));
        assert!(text < 4.0 * around + 0.011, "{text} vs {around}");
    }

    #[test]
    fn band_follows_the_picture_box() {
        let pic = PicBox {
            x0: 1280,
            y0: 184,
            x1: 3840,
            y1: 1256,
        };
        assert_eq!(band_for(pic, 0.3, 360), (1280, 184, 2560, 322));
        assert_eq!(band_for(pic, 0.3, 200).3, 200);
    }
}
