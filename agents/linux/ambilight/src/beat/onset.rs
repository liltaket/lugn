//! Onset functions per instrument and online peak picking.
//!
//! Flux is SuperFlux-like: the rise of each log band over the maximum of its
//! neighbours `LAG` frames earlier, so vibrato and slow swells do not count.
//! Groups of bands make the instrument functions; whether a rise is noise-like
//! (snare, hat) or peaky (a note) is the spectral flatness of the rises.

use super::frontend::Band;

/// Frames between the compared spectra (10 ms).
pub const LAG: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Kick = 1,
    Snare = 2,
    Hat = 3,
    Note = 4,
}

pub const KINDS: [Kind; 4] = [Kind::Kick, Kind::Snare, Kind::Hat, Kind::Note];

/// Band indices of a frequency range.
fn range(bands: &[Band], lo: f32, hi: f32) -> Vec<usize> {
    bands
        .iter()
        .enumerate()
        .filter(|(_, b)| b.hz >= lo && b.hz < hi)
        .map(|(i, _)| i)
        .collect()
}

/// Geometric over arithmetic mean of the rises (+ a floor): 1 = flat.
fn flatness(d: &[f32], idx: &[usize]) -> f32 {
    if idx.is_empty() {
        return 0.0;
    }
    let eps = 0.02;
    let (mut log_sum, mut sum) = (0.0f32, 0.0f32);
    for &i in idx {
        let v = d[i] + eps;
        log_sum += v.ln();
        sum += v;
    }
    let n = idx.len() as f32;
    ((log_sum / n).exp() / (sum / n)).clamp(0.0, 1.0)
}

/// Running scale: a peak hold that decays (half-life `half_s`) with a floor.
#[derive(Clone, Debug)]
pub struct Scale {
    value: f32,
    decay: f32,
    floor: f32,
}

impl Scale {
    pub fn new(half_s: f32, floor: f32, fps: f32) -> Self {
        Self {
            value: floor,
            decay: 0.5f32.powf(1.0 / (half_s * fps)),
            floor,
        }
    }
    pub fn norm(&mut self, x: f32) -> f32 {
        self.value = (self.value * self.decay).max(x).max(self.floor);
        x / self.value
    }
}

/// Online peak picking with a small look-ahead (Böck et al. 2012 style):
/// a frame is an onset when it is the maximum of `[n - pre, n + post]`, above
/// the mean of the last `avg` frames plus `delta`, and `refractory` frames
/// after the previous onset. Decided `post` frames late.
#[derive(Clone, Debug)]
pub struct Picker {
    pub pre: usize,
    pub post: usize,
    pub avg: usize,
    pub delta: f32,
    pub refractory: usize,
    /// Smallest value that counts at all (below it the refractory time
    /// does not start either).
    pub min: f32,
    hist: Vec<f32>,
    pos: usize,
    frames: usize,
    last: Option<usize>,
}

impl Picker {
    pub fn new(
        pre: usize,
        post: usize,
        avg: usize,
        delta: f32,
        refractory: usize,
        min: f32,
    ) -> Self {
        let len = (pre + post + 1).max(avg + post + 1);
        Self {
            pre,
            post,
            avg,
            delta,
            refractory,
            min,
            hist: vec![0.0; len],
            pos: 0,
            frames: 0,
            last: None,
        }
    }

    fn at(&self, back: usize) -> f32 {
        let n = self.hist.len();
        self.hist[(self.pos + n - 1 - back) % n]
    }

    /// Feeds frame `frames`; returns `(frames_back, value, threshold)` of an
    /// onset decided now.
    pub fn push(&mut self, x: f32) -> Option<(usize, f32, f32)> {
        let n = self.hist.len();
        self.hist[self.pos] = x;
        self.pos = (self.pos + 1) % n;
        self.frames += 1;
        if self.frames <= self.pre + self.post {
            return None;
        }
        let back = self.post;
        let v = self.at(back);
        for b in 0..=(self.pre + self.post) {
            if b != back && self.at(b) > v {
                return None;
            }
        }
        let mut mean = 0.0;
        let m = self.avg.min(self.frames - 1 - back).max(1);
        for b in back + 1..=back + m {
            mean += self.at(b);
        }
        mean /= m as f32;
        let threshold = (mean + self.delta).max(self.min);
        if v < threshold {
            return None;
        }
        let frame = self.frames - 1 - back;
        if let Some(last) = self.last {
            if frame - last < self.refractory {
                return None;
            }
        }
        self.last = Some(frame);
        Some((back, v, threshold))
    }
}

/// The instrument functions of one frame, normalised (about 0..1).
#[derive(Clone, Copy, Debug, Default)]
pub struct Odfs {
    pub kick: f32,
    pub snare: f32,
    pub hat: f32,
    pub note: f32,
    /// For beat tracking: combined multi-band percussive onset function.
    pub beat: f32,
    /// Low/body percussive onset stream (kick/snare body + low-mid flux).
    pub beat_body: f32,
    /// High-mid attack onset stream (snare/clap/note attack 1-5 kHz).
    pub beat_attack: f32,
    /// Raw flux of eight display bands (for Lugn's band triggers).
    pub band8: [f32; 8],
    /// How noise-like the rises were (0..1), for percussiveness.
    pub flat: f32,
    /// Mean log level of 1.5-5 kHz (a snare's noise rings on in it).
    pub noise_level: f32,
    /// Energy added (linear) per band, mean over low 30-150 Hz, body
    /// 150-400 Hz, noise 1.5-5 kHz, hat 7-16 kHz.
    pub lin: [f32; 4],
}

pub struct Flux {
    hist: Vec<Vec<f32>>,
    pos: usize,
    d: Vec<f32>,
    low: Vec<usize>,
    click: Vec<usize>,
    body: Vec<usize>,
    noise: Vec<usize>,
    hat: Vec<usize>,
    mid: Vec<usize>,
    band8: Vec<Vec<usize>>,
    weights: Vec<f32>,
    width: Vec<f32>,
    s_low: Scale,
    s_click: Scale,
    s_body: Scale,
    s_noise: Scale,
    s_hat: Scale,
    s_mid: Scale,
    s_beat: Scale,
    s_lbody: Scale,
    s_llow: Scale,
    s_lnoise: Scale,
}

impl Flux {
    pub fn new(bands: &[Band], fps: f32) -> Self {
        let edges8 = [
            30.0, 60.0, 120.0, 250.0, 500.0, 1_000.0, 2_000.0, 5_000.0, 16_500.0,
        ];
        // Sub-bass (<120 Hz) is often syncopated off-beat in modern pop, hip-hop
        // and DnB; percussive attacks in 1-5 kHz and snare/kick body (150-400 Hz)
        // carry the clearest beat-to-off-beat contrast across genres.
        let weights = bands
            .iter()
            .map(|b| {
                if b.hz < 60.0 {
                    0.0
                } else if b.hz < 120.0 {
                    0.2
                } else if b.hz < 250.0 {
                    0.6
                } else if b.hz < 1_000.0 {
                    1.0
                } else if b.hz < 5_000.0 {
                    1.45
                } else {
                    0.5
                }
            })
            .collect();
        let s = |floor| Scale::new(3.0, floor, fps);
        Self {
            hist: vec![vec![0.0; bands.len()]; LAG],
            pos: 0,
            d: vec![0.0; bands.len()],
            low: range(bands, 30.0, 150.0),
            click: range(bands, 1_500.0, 5_000.0),
            body: range(bands, 150.0, 400.0),
            noise: range(bands, 1_500.0, 5_000.0),
            hat: range(bands, 7_000.0, 16_500.0),
            mid: range(bands, 250.0, 4_000.0),
            band8: edges8
                .windows(2)
                .map(|w| range(bands, w[0], w[1]))
                .collect(),
            weights,
            width: bands.iter().map(|b| (b.hi - b.lo).max(1) as f32).collect(),
            s_low: s(0.4),
            s_click: s(0.3),
            s_body: s(0.3),
            s_noise: s(0.5),
            s_hat: s(0.4),
            s_mid: s(0.6),
            s_beat: s(1.6),
            s_lbody: Scale::new(3.0, 1e-4, fps),
            s_llow: Scale::new(3.0, 1e-4, fps),
            s_lnoise: Scale::new(3.0, 1e-4, fps),
        }
    }

    pub fn rise(&self) -> &[f32] {
        &self.d
    }

    pub fn push(&mut self, log_bands: &[f32]) -> Odfs {
        let n = self.hist.len();
        let old = std::mem::take(&mut self.hist[(self.pos + 1) % n]);
        let nb = log_bands.len();
        for b in 0..nb {
            let lo = b.saturating_sub(1);
            let hi = (b + 1).min(nb - 1);
            let mut m = old[lo];
            for v in &old[lo..=hi] {
                m = m.max(*v);
            }
            self.d[b] = (log_bands[b] - m).max(0.0);
        }
        let d = &self.d;
        let sum = |idx: &[usize]| idx.iter().map(|&i| d[i]).sum::<f32>();
        // Shape of the rise: where in the spectrum the new energy is.
        // Shape from linear rises (energy added), which do not depend on
        // how loud each band was before.
        let lin_rise = |idx: &[usize]| {
            let mut s = 0.0;
            for &b in idx {
                let lo = b.saturating_sub(1);
                let hi = (b + 1).min(nb - 1);
                let mut m = old[lo];
                for v in &old[lo..=hi] {
                    m = m.max(*v);
                }
                // Per FFT bin, so wide high bands compare with narrow low ones.
                s += ((log_bands[b].exp() - m.exp()) / 1_000.0).max(0.0) / self.width[b];
            }
            s / idx.len().max(1) as f32
        };
        let lin = [
            lin_rise(&self.low),
            lin_rise(&self.body),
            lin_rise(&self.noise),
            lin_rise(&self.hat),
        ];
        let low = self.s_low.norm(sum(&self.low));
        let click = self.s_click.norm(sum(&self.click));
        let body = self.s_body.norm(sum(&self.body));
        let noise_flat = flatness(d, &self.noise);
        let noise = self.s_noise.norm(sum(&self.noise));
        let hat_flat = flatness(d, &self.hat);
        let hat = self.s_hat.norm(sum(&self.hat));
        let mid_flat = flatness(d, &self.mid);
        let mid = self.s_mid.norm(sum(&self.mid));
        let beat_raw: f32 = d.iter().zip(&self.weights).map(|(a, w)| a * w).sum();
        let beat = self.s_beat.norm(beat_raw);
        let mut band8 = [0.0; 8];
        for (o, idx) in band8.iter_mut().zip(&self.band8) {
            *o = sum(idx);
        }
        // A kick: a low rise that dominates the rise above 1.5 kHz, more so
        // with a short click; a bass note has no click.
        // Candidates; which instrument an onset is, is decided from the
        // shape of the added energy around it (`Shape`).
        let kick = low * (0.55 + 0.45 * click.min(1.0));
        let snare = (body * noise * noise_flat.powf(0.5)).max(0.0).sqrt();
        let noise_level =
            self.noise.iter().map(|&i| log_bands[i]).sum::<f32>() / self.noise.len().max(1) as f32;
        let hat_v = hat * hat_flat;
        // A note: mid rise with peaky (tonal) rises and little noise.
        let tonal = (1.0 - mid_flat).clamp(0.0, 1.0);
        let note = mid * tonal * (1.0 - 0.5 * noise_flat * noise.min(1.0));
        // The oldest spectrum (LAG frames back) gives its slot to this one.
        let mut slot = old;
        slot.copy_from_slice(log_bands);
        let write = (self.pos + 1) % n;
        self.hist[write] = slot;
        self.pos = write;
        // The beat follows drum-shaped onsets most: snare/clap/note attacks
        // (1.5-5 kHz) and kick/snare bodies (150-400 Hz), with mid-high log flux
        // and only a light contribution from sub-bass so syncopated off-beat bass
        // lines do not pull the grid off the beat.
        let lbody = self.s_lbody.norm(lin[1]);
        let llow = self.s_llow.norm(lin[0]);
        let lnoise = self.s_lnoise.norm(lin[2]);
        let beat_body = 0.85 * lbody + 0.15 * llow + 0.35 * beat;
        let beat_attack = 0.90 * lnoise + 0.45 * beat;
        let beat = 0.85 * lbody + 1.10 * lnoise + 0.10 * llow + 0.65 * beat;
        Odfs {
            kick,
            snare,
            hat: hat_v,
            note,
            beat,
            beat_body,
            beat_attack,
            band8,
            flat: noise_flat,
            noise_level,
            lin,
        }
    }
}

/// What kind of hit a group of frames' added energy looks like.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shape {
    pub lowness: f32,
    pub noise_over_low: f32,
    pub noise_over_hat: f32,
    pub body_over_low: f32,
}

impl Shape {
    pub fn of(sum: [f32; 4]) -> Self {
        let [l, b, n, h] = sum;
        Self {
            lowness: l / (l + b + 1e-6),
            noise_over_low: n / (l + 1e-6),
            noise_over_hat: n / (h + 1e-6),
            body_over_low: b / (l + 1e-6),
        }
    }
    /// Mostly low energy, hardly any noise: a kick (or a bass drum-like hit).
    pub fn kick(&self) -> bool {
        self.lowness >= 0.62 && self.noise_over_low < 0.25
    }
    /// Relaxed kick shape allowed when aligned with a trusted beat (dense mixes
    /// often layer vocals, synths or hats over the kick).
    pub fn kick_on_beat(&self) -> bool {
        self.lowness >= 0.55 && self.noise_over_low < 0.28 && !self.snare()
    }
    /// Body and noise, the noise not a hi-hat's (strong below 5 kHz).
    pub fn snare(&self) -> bool {
        self.lowness < 0.7
            && self.noise_over_hat >= 0.45
            && (self.noise_over_low >= 0.08 || self.body_over_low >= 0.6)
    }
    /// Relaxed snare shape when aligned with a trusted beat.
    pub fn snare_on_beat(&self) -> bool {
        self.lowness < 0.72
            && self.noise_over_hat >= 0.35
            && (self.noise_over_low >= 0.06 || self.body_over_low >= 0.5)
    }
}
