//! Tempo and beat phase, online, at 100 frames per second.
//!
//! One joint model of tempo and phase: the beat-level "bar pointer" state
//! space of Krebs, Böck & Widmer (2015), filtered forward online. A state is
//! a beat period `tau` (whole frames) and a position in it; the position moves
//! one frame per frame and the period may change only when a beat passes,
//! readily to a near period and hardly to a far one. Onsets are expected in
//! the first `1/LAMBDA_OBS` of the period. Evidence over many beats decides
//! tempo and phase together, so a single loud off-beat cannot move the grid,
//! and the filtered distribution gives the time to the next beat directly,
//! so each beat is known ahead.
//!
//! The model is fed a beat onset function weighted towards the energy added
//! at 150 to 400 Hz (snare and kick bodies), which in measurements on drum and
//! bass, house and hip-hop patterns separates beats from off-beats better than
//! the plain spectral flux (where off-beat hats and bass notes count as much).

pub const FPS: f32 = 100.0;
const BUF: usize = 800;
const MIN_BPM: f32 = 60.0;
/// Faster pulses are taken at half speed (drum and bass at 87, not 174).
const MAX_BPM: f32 = 180.0;
/// How readily the period changes at a beat (Krebs et al.: 100).
const LAMBDA_TRANS: f32 = 100.0;
/// Onsets are expected in the first 1/16 of the period.
const LAMBDA_OBS: f32 = 16.0;
/// The onset function is divided by this before use as a beat likelihood.
const OBS_SCALE: f32 = 4.0;
/// Where in the onset region the beat itself is (frames from its start).
const BEAT_IN_REGION: f32 = -0.5;
/// Beats must stand out from the off-beats by this ratio for full trust.
const CLEAR_RATIO: f32 = 0.3;

pub struct Hmm {
    taus: Vec<usize>,
    first: Vec<usize>,
    alpha: Vec<f32>,
    next: Vec<f32>,
    trans: Vec<f32>,
    wrap: Vec<f32>,
    hist: Vec<f32>,
}

impl Default for Hmm {
    fn default() -> Self {
        Self::new(MIN_BPM, MAX_BPM)
    }
}

impl Hmm {
    pub fn new(min_bpm: f32, max_bpm: f32) -> Self {
        let lo = (60.0 * FPS / max_bpm).floor() as usize;
        let hi = (60.0 * FPS / min_bpm).ceil() as usize;
        let taus: Vec<usize> = (lo..=hi).collect();
        let mut first = Vec::with_capacity(taus.len());
        let mut n = 0;
        for t in &taus {
            first.push(n);
            n += t;
        }
        let k = taus.len();
        let mut trans = vec![0.0; k * k];
        for i in 0..k {
            let row = &mut trans[i * k..(i + 1) * k];
            for (j, v) in row.iter_mut().enumerate() {
                let r = taus[j] as f32 / taus[i] as f32;
                *v = (-LAMBDA_TRANS * (r - 1.0).abs()).exp();
            }
            let sum: f32 = row.iter().sum();
            row.iter_mut().for_each(|v| *v /= sum);
        }
        // Start: every phase alike, tempi weighted by a broad prior at 120.
        let mut alpha = vec![0.0; n];
        for (i, t) in taus.iter().enumerate() {
            let bpm = 60.0 * FPS / *t as f32;
            let x = (bpm / 120.0).log2() / 0.75;
            let w = (-0.5 * x * x).exp() / *t as f32;
            alpha[first[i]..first[i] + t].fill(w);
        }
        let sum: f32 = alpha.iter().sum();
        alpha.iter_mut().for_each(|a| *a /= sum);
        Self {
            next: vec![0.0; n],
            wrap: vec![0.0; k],
            hist: vec![0.0; hi + 2],
            taus,
            first,
            alpha,
            trans,
        }
    }

    fn region(tau: usize) -> usize {
        ((tau as f32 / LAMBDA_OBS).round() as usize).max(1)
    }

    /// One frame; `o` in 0..1 is how much the frame looks like a beat.
    pub fn step(&mut self, o: f32) {
        let o = o.clamp(1e-3, 1.0 - 1e-3);
        let off = (1.0 - o) / (LAMBDA_OBS - 1.0);
        let k = self.taus.len();
        for i in 0..k {
            self.wrap[i] = self.alpha[self.first[i] + self.taus[i] - 1];
        }
        let mut sum = 0.0;
        for j in 0..k {
            let f = self.first[j];
            let t = self.taus[j];
            let into: f32 = (0..k).map(|i| self.wrap[i] * self.trans[i * k + j]).sum();
            self.next[f] = into;
            self.next[f + 1..f + t].copy_from_slice(&self.alpha[f..f + t - 1]);
            let r = Self::region(t);
            for (p, v) in self.next[f..f + t].iter_mut().enumerate() {
                *v *= if p < r { o } else { off };
                sum += *v;
            }
        }
        let inv = 1.0 / sum.max(1e-30);
        for (a, n) in self.alpha.iter_mut().zip(&self.next) {
            *a = n * inv;
        }
    }

    /// Most likely period (frames, fractional by the mean around the peak) and
    /// the share of probability within 3 % of it.
    pub fn tempo(&self) -> (f32, f32) {
        let m: Vec<f32> = self
            .taus
            .iter()
            .enumerate()
            .map(|(i, t)| self.alpha[self.first[i]..self.first[i] + t].iter().sum())
            .collect();
        let (bi, _) = m
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap_or((0, &0.0));
        let bt = self.taus[bi] as f32;
        let (mut s, mut w, mut near) = (0.0, 0.0, 0.0);
        for (i, t) in self.taus.iter().enumerate() {
            let r = (*t as f32 / bt - 1.0).abs();
            if r < 0.03 {
                near += m[i];
            }
            if r < 0.04 {
                s += m[i] * *t as f32;
                w += m[i];
            }
        }
        (s / w.max(1e-12), near)
    }

    /// Frames from now to the next beat (fractional).
    pub fn next_beat_in(&mut self) -> f64 {
        self.hist.fill(0.0);
        let last = self.hist.len() - 1;
        for (i, t) in self.taus.iter().enumerate() {
            let centre = (Self::region(*t) as f32 - 1.0) * 0.5 + BEAT_IN_REGION;
            for p in 0..*t {
                // Position p reaches the beat after this many frames.
                let d = (*t as f32 + centre - p as f32).round().max(0.0) as usize;
                let d = if d > *t { d - *t } else { d };
                self.hist[d.min(last)] += self.alpha[self.first[i] + p];
            }
        }
        let (bi, bv) = self
            .hist
            .iter()
            .enumerate()
            .skip(1)
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, v)| (i, *v))
            .unwrap_or((1, 0.0));
        let mut frac = 0.0;
        if bi > 1 && bi < last {
            let (y0, y1, y2) = (
                self.hist[bi - 1] as f64,
                bv as f64,
                self.hist[bi + 1] as f64,
            );
            let den = y0 - 2.0 * y1 + y2;
            if den.abs() > 1e-12 {
                frac = (0.5 * (y0 - y2) / den).clamp(-0.5, 0.5);
            }
        }
        bi as f64 + frac
    }
}

/// A beat the tracker gives out: its frame (fractional, 100 fps).
#[derive(Clone, Copy, Debug)]
pub struct Beat {
    pub frame: f64,
    pub number: u32,
}

pub struct Tracker {
    hmm: Hmm,
    /// The onset function minus its running mean, for the confidence.
    op: Vec<f32>,
    pos: usize,
    pub frames: usize,
    mean: f32,
    pub bpm: f32,
    /// Share of the tempo probability within 3 % of `bpm`.
    pub stability: f32,
    last_beat: Option<f64>,
    pub next_beat: Option<f64>,
    beats: Vec<f64>,
    pub number: u32,
    pub confidence: f32,
}

impl Default for Tracker {
    fn default() -> Self {
        Self::new()
    }
}

impl Tracker {
    pub fn new() -> Self {
        Self {
            hmm: Hmm::default(),
            op: vec![0.0; BUF],
            pos: 0,
            frames: 0,
            mean: 0.0,
            bpm: 120.0,
            stability: 0.0,
            last_beat: None,
            next_beat: None,
            beats: Vec::new(),
            number: 0,
            confidence: 0.0,
        }
    }

    pub fn period(&self) -> f32 {
        60.0 * FPS / self.bpm
    }

    fn op_at(&self, frame: usize) -> f32 {
        if frame >= self.frames || self.frames - frame > BUF {
            return 0.0;
        }
        self.op[(self.pos + BUF - (self.frames - frame)) % BUF]
    }

    /// Feeds one onset-function frame; returns a beat that is due now.
    pub fn push(&mut self, odf: f32) -> Option<Beat> {
        self.mean += (odf - self.mean) * (1.0 / 16.0);
        self.op[self.pos] = (odf - self.mean).max(0.0);
        self.pos = (self.pos + 1) % BUF;
        self.frames += 1;
        self.hmm.step(odf / OBS_SCALE);
        if self.frames.is_multiple_of(5) {
            let (tau, stability) = self.hmm.tempo();
            self.bpm = 60.0 * FPS / tau;
            self.stability = stability;
        }
        if self.frames < 250 {
            return None;
        }
        let now = (self.frames - 1) as f64;
        let tau = self.period() as f64;
        // A beat already due is given out as it was predicted; one still
        // ahead is predicted again with the newest evidence.
        if !self.next_beat.is_some_and(|b| now >= b) {
            let t = now + self.hmm.next_beat_in();
            // Never two beats closer than half a period.
            let apart = self.last_beat.is_none_or(|l| t - l >= tau * 0.5);
            self.next_beat = match self.next_beat {
                // The model now puts the beat it announced in the past (it
                // came a frame early) and points at the one after: the
                // announced beat is due now, not dropped.
                Some(b) if t - b > tau * 0.5 => Some(now.min(b)),
                _ => apart.then_some(t),
            };
        }
        let due = self.next_beat.filter(|b| now >= *b)?;
        self.next_beat = None;
        self.last_beat = Some(due);
        self.beats.push(due);
        if self.beats.len() > 16 {
            self.beats.remove(0);
        }
        self.number = self.number.wrapping_add(1);
        self.update_confidence(now, tau);
        Some(Beat {
            frame: due,
            number: self.number,
        })
    }

    /// How much of the onset energy sits on the beats: against the mean, and
    /// against the off-beats (a grid half a beat wrong is not trusted).
    fn update_confidence(&mut self, now: f64, tau: f64) {
        // Beats at least 3 frames old, so their window is complete.
        let ready: Vec<f64> = self
            .beats
            .iter()
            .copied()
            .filter(|b| now - b >= 3.0)
            .collect();
        if ready.len() < 4 {
            return;
        }
        let recent = &ready[ready.len().saturating_sub(8)..];
        let window_max = |centre: f64| {
            let c = centre.round() as i64;
            (c - 2..=c + 2)
                .filter(|f| *f >= 0)
                .map(|f| self.op_at(f as usize))
                .fold(0.0f32, f32::max)
        };
        let on: f32 = recent.iter().map(|b| window_max(*b)).sum::<f32>() / recent.len() as f32;
        let off: f32 = recent
            .iter()
            .map(|b| window_max(*b + tau * 0.5))
            .sum::<f32>()
            / recent.len() as f32;
        let start = recent[0].round() as usize;
        let end = now as usize - 2;
        let n = end.saturating_sub(start).max(1);
        let mean = (start..end).map(|f| self.op_at(f)).sum::<f32>() / n as f32;
        let raw = ((on / (mean + 1e-4) - 1.6) / 2.4).clamp(0.0, 1.0);
        let stable = (self.stability * 1.5).clamp(0.0, 1.0);
        // Clear peaks on the beats are needed too, not only a good ratio
        // (a quiet pad's tiny ripples can line up by chance).
        let peaks = ((on - 0.05) / 0.15).clamp(0.0, 1.0);
        let clear = ((on / (off + 1e-4) - 1.0) / CLEAR_RATIO).clamp(0.0, 1.0);
        let target = raw * (0.5 + 0.5 * stable) * peaks * clear;
        self.confidence += (target - self.confidence) * 0.3;
    }
}
