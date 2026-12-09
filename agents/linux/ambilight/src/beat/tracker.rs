//! Tempo and beat phase, online, at 100 frames per second.
//!
//! One joint model of tempo and phase: a 2-beat (half-bar) bar-pointer state
//! space after Krebs, Böck & Widmer (2013, 2015), filtered forward online.
//! A state is a 2-beat cycle length `L` (in 100 fps frames, giving half-frame
//! = 5 ms tempo resolution from 92 to 182 BPM) and a position `p` in `0..L`.
//! Position advances one frame per frame; tempo may change at either beat
//! boundary (`p = 0` or `p = L/2`), readily to a near period and hardly to a
//! far one.
//!
//! The observation model uses two complementary percussive streams — body
//! (150-400 Hz) and attack (1.5-5 kHz) — with distinct Beat A / Beat B
//! expectations (strong/kick vs backbeat/snare-clap), a mild eighth-note
//! allowance at half-beat positions so slow songs do not double in tempo, a
//! non-zero observation floor so crisp hits do not over-penalise wide slow
//! beat regions, and a tiny Bayesian reset mix so the posterior recovers
//! quickly after intros or beatless breakdowns.

pub const FPS: f32 = 100.0;
const BUF: usize = 800;
const MIN_BPM: f32 = 58.0;
/// Faster pulses are taken at half speed (drum and bass at 87 or 174).
const MAX_BPM: f32 = 182.0;
/// How readily the period changes at a beat (Krebs et al.: 100).
const LAMBDA_TRANS: f32 = 100.0;
/// Beat region fraction (first 1/16 of each beat).
const LAMBDA_OBS: f32 = 16.0;
/// Sharpening exponent on the onset function before mapping to likelihood.
const OBS_GAMMA: f32 = 1.6;
/// Scale of the sharpened combined onset function.
const OBS_SCALE: f32 = 4.2;
/// Floor on beat likelihood so quiet frames inside a slow beat region do not
/// exponentially penalise slow tempi.
const OBS_FLOOR: f32 = 0.04;
/// Weight given to the onset likelihood at the half-beat (eighth-note) slot.
const HALF_MIX: f32 = 0.25;
/// Asymmetry between Beat A (body-favoured) and Beat B (attack-favoured).
const ASYM: f32 = 0.20;
/// Per-frame uniform prior mix so the true phase cannot underflow to zero
/// during sparse intros or breakdowns.
const MIX_EPS: f32 = 1e-4;
/// Where in the onset region the beat itself is (frames from its start).
const BEAT_IN_REGION: f32 = -0.5;
/// Beats must stand out from the off-beats by this ratio for full trust.
const CLEAR_RATIO: f32 = 0.3;

/// Multi-band beat onset observation for one 100 fps frame.
#[derive(Clone, Copy, Debug, Default)]
pub struct BeatObs {
    pub sum: f32,
    pub body: f32,
    pub attack: f32,
}

impl BeatObs {
    pub fn scalar(v: f32) -> Self {
        Self {
            sum: v,
            body: v * 0.65,
            attack: v * 0.65,
        }
    }
}

pub struct Hmm {
    /// 2-beat cycle lengths in 100 fps frames.
    lens: Vec<usize>,
    /// Beat period per tempo state (`lens[i] as f32 * 0.5`).
    taus: Vec<f32>,
    first: Vec<usize>,
    /// Sparse transition lists targeting each tempo `j`: `(src_i, weight)`.
    trans_src: Vec<usize>,
    trans_w: Vec<f32>,
    trans_range: Vec<(usize, usize)>,
    /// Per-state role: 0 = background, 1 = Beat A, 2 = Beat B, 3 = half-beat.
    role: Vec<u8>,
    /// Per-state precomputed frames until the next beat (index into `hist`).
    next_d: Vec<usize>,
    init_alpha: Vec<f32>,
    alpha: Vec<f32>,
    next: Vec<f32>,
    wrap_end: Vec<f32>,
    wrap_mid: Vec<f32>,
    hist: Vec<f32>,
    /// Share of phase probability mass within ±2..4 frames of the predicted beat.
    pub phase_conc: f32,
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
        // Half-frame beat resolution (step 1 in 2-beat length L) up to L=130
        // (92..182 BPM), and 1-frame beat resolution (step 2 in L) below 92 BPM.
        let mut lens = Vec::new();
        let split = (2 * lo).max(130).min(2 * hi);
        for l in 2 * lo..split {
            lens.push(l);
        }
        let mut l = if split.is_multiple_of(2) {
            split
        } else {
            split + 1
        };
        while l <= 2 * hi {
            lens.push(l);
            l += 2;
        }
        let taus: Vec<f32> = lens.iter().map(|&l| l as f32 * 0.5).collect();
        let k = lens.len();
        let mut first = Vec::with_capacity(k);
        let mut n = 0;
        for &l in &lens {
            first.push(n);
            n += l;
        }

        // Row-normalised transition probabilities, then stored sparsely per target `j`.
        let mut dense = vec![0.0f32; k * k];
        for i in 0..k {
            let row = &mut dense[i * k..(i + 1) * k];
            for (j, v) in row.iter_mut().enumerate() {
                let r = taus[j] / taus[i];
                *v = (-LAMBDA_TRANS * (r - 1.0).abs()).exp();
            }
            let sum: f32 = row.iter().sum();
            row.iter_mut().for_each(|v| *v /= sum);
        }
        let mut trans_src = Vec::new();
        let mut trans_w = Vec::new();
        let mut trans_range = Vec::with_capacity(k);
        for j in 0..k {
            let start = trans_src.len();
            for i in 0..k {
                let w = dense[i * k + j];
                if w >= 1e-4 {
                    trans_src.push(i);
                    trans_w.push(w);
                }
            }
            trans_range.push((start, trans_src.len()));
        }

        // Initial distribution: uniform phase, broad log-normal tempo prior at 115 BPM.
        let mut init_alpha = vec![0.0f32; n];
        for (i, (&l, &tau)) in lens.iter().zip(&taus).enumerate() {
            let bpm = 60.0 * FPS / tau;
            let x = (bpm / 115.0).log2() / 0.75;
            let w = (-0.5 * x * x).exp() / l as f32;
            init_alpha[first[i]..first[i] + l].fill(w);
        }
        let sum: f32 = init_alpha.iter().sum();
        init_alpha.iter_mut().for_each(|a| *a /= sum);
        let alpha = init_alpha.clone();

        let hist_len = hi + 2;
        let mut role = vec![0u8; n];
        let mut next_d = vec![0usize; n];
        for (i, (&l, &tau)) in lens.iter().zip(&taus).enumerate() {
            let f = first[i];
            let reg = Self::region(tau);
            let centre = (reg as f32 - 1.0) * 0.5 + BEAT_IN_REGION;
            let t1 = l / 2;
            let t2 = l - t1;
            for p in 0..l {
                let (pb, cur_t, is_b) = if p < t1 {
                    (p, t1, false)
                } else {
                    (p - t1, t2, true)
                };
                let d = (cur_t as f32 + centre - pb as f32).round().max(0.0) as usize;
                let d = if d > cur_t { d - cur_t } else { d };
                next_d[f + p] = d.min(hist_len - 1);
                if pb < reg {
                    role[f + p] = if is_b { 2 } else { 1 };
                } else if pb >= cur_t / 2 && pb < cur_t / 2 + reg {
                    role[f + p] = 3;
                }
            }
        }

        Self {
            lens,
            taus,
            first,
            trans_src,
            trans_w,
            trans_range,
            role,
            next_d,
            init_alpha,
            alpha,
            next: vec![0.0; n],
            wrap_end: vec![0.0; k],
            wrap_mid: vec![0.0; k],
            hist: vec![0.0; hist_len],
            phase_conc: 0.0,
        }
    }

    fn region(tau: f32) -> usize {
        (tau / LAMBDA_OBS).round().max(1.0) as usize
    }

    /// One frame with a multi-band beat observation.
    pub fn step_obs(&mut self, obs: BeatObs) {
        let o = (obs.sum.max(0.0).powf(OBS_GAMMA) / OBS_SCALE).clamp(OBS_FLOOR, 1.0 - 1e-3);
        let off = (1.0 - o) / (LAMBDA_OBS - 1.0);
        let p_half = HALF_MIX * o + (1.0 - HALF_MIX) * off;
        let ob =
            (obs.body.max(0.0).powf(OBS_GAMMA) / (OBS_SCALE * 0.65)).clamp(OBS_FLOOR, 1.0 - 1e-3);
        let oh =
            (obs.attack.max(0.0).powf(OBS_GAMMA) / (OBS_SCALE * 0.65)).clamp(OBS_FLOOR, 1.0 - 1e-3);
        let p_a = (1.0 - ASYM) * o + ASYM * (0.75 * ob + 0.25 * oh);
        let p_b = (1.0 - ASYM) * o + ASYM * (0.25 * ob + 0.75 * oh);
        let lut = [off, p_a, p_b, p_half];

        let k = self.lens.len();
        for i in 0..k {
            let f = self.first[i];
            let l = self.lens[i];
            let t1 = l / 2;
            self.wrap_end[i] = self.alpha[f + l - 1];
            self.wrap_mid[i] = self.alpha[f + t1 - 1];
        }

        // Shift positions forward by 1 frame and apply sparse tempo transitions
        // at both beat boundaries (p = 0 and p = L/2).
        for j in 0..k {
            let f = self.first[j];
            let l = self.lens[j];
            let t1 = l / 2;
            let (s0, s1) = self.trans_range[j];
            let (mut into_end, mut into_mid) = (0.0f32, 0.0f32);
            for idx in s0..s1 {
                let src = self.trans_src[idx];
                let w = self.trans_w[idx];
                into_end += self.wrap_end[src] * w;
                into_mid += self.wrap_mid[src] * w;
            }
            self.next[f] = into_end;
            self.next[f + 1..f + t1].copy_from_slice(&self.alpha[f..f + t1 - 1]);
            self.next[f + t1] = into_mid;
            self.next[f + t1 + 1..f + l].copy_from_slice(&self.alpha[f + t1..f + l - 1]);
        }

        let mut sum = 0.0f32;
        for (v, &r) in self.next.iter_mut().zip(&self.role) {
            *v *= lut[r as usize];
            sum += *v;
        }

        let inv = (1.0 - MIX_EPS) / sum.max(1e-30);
        for ((a, &n), &p0) in self.alpha.iter_mut().zip(&self.next).zip(&self.init_alpha) {
            *a = n * inv + MIX_EPS * p0;
        }
    }

    /// One frame with a scalar onset value (convenience wrapper).
    pub fn step(&mut self, odf: f32) {
        self.step_obs(BeatObs::scalar(odf));
    }

    /// Most likely period (frames, fractional by the mean around the peak) and
    /// the share of probability within 3 % of it.
    pub fn tempo(&self) -> (f32, f32) {
        let mut best_i = 0usize;
        let mut best_m = -1.0f32;
        let mut m = Vec::with_capacity(self.lens.len());
        for (i, &l) in self.lens.iter().enumerate() {
            let f = self.first[i];
            let v: f32 = self.alpha[f..f + l].iter().sum();
            if v > best_m {
                best_m = v;
                best_i = i;
            }
            m.push(v);
        }
        let bt = self.taus[best_i];
        let (mut s, mut w, mut near) = (0.0, 0.0, 0.0);
        for (i, &t) in self.taus.iter().enumerate() {
            let r = (t / bt - 1.0).abs();
            if r < 0.03 {
                near += m[i];
            }
            if r < 0.04 {
                s += m[i] * t;
                w += m[i];
            }
        }
        (s / w.max(1e-12), near)
    }

    /// Share of beat-region mass currently on Beat B (backbeat) vs Beat A+B.
    pub fn backbeat_prob(&self) -> f32 {
        let (mut a, mut b) = (0.0f32, 0.0f32);
        for (&v, &r) in self.alpha.iter().zip(&self.role) {
            if r == 1 {
                a += v;
            } else if r == 2 {
                b += v;
            }
        }
        b / (a + b + 1e-12)
    }

    /// Frames from now to the next beat (fractional), also updating `phase_conc`.
    pub fn next_beat_in(&mut self, tau: f32) -> f64 {
        self.hist.fill(0.0);
        for (&d, &a) in self.next_d.iter().zip(&self.alpha) {
            self.hist[d] += a;
        }
        let last = self.hist.len() - 1;
        let (bi, bv) = self
            .hist
            .iter()
            .enumerate()
            .skip(1)
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(i, v)| (i, *v))
            .unwrap_or((1, 0.0));
        let rad = ((tau * 0.06).round() as usize).clamp(2, 4);
        let p_lo = bi.saturating_sub(rad).max(1);
        let p_hi = (bi + rad).min(last);
        self.phase_conc = self.hist[p_lo..=p_hi].iter().sum();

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
    /// Probability (0..1) from the 2-beat HMM that this beat is the backbeat.
    pub backbeat: f32,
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
    beat_bpms: Vec<f32>,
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
            beat_bpms: Vec::new(),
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

    /// Feeds one scalar onset-function frame; returns a beat that is due now.
    pub fn push(&mut self, odf: f32) -> Option<Beat> {
        self.push_obs(BeatObs::scalar(odf))
    }

    /// Feeds one multi-band onset-function frame; returns a beat that is due now.
    pub fn push_obs(&mut self, obs: BeatObs) -> Option<Beat> {
        let odf = obs.sum;
        self.mean += (odf - self.mean) * (1.0 / 16.0);
        self.op[self.pos] = (odf - self.mean).max(0.0);
        self.pos = (self.pos + 1) % BUF;
        self.frames += 1;
        self.hmm.step_obs(obs);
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
            let t = now + self.hmm.next_beat_in(tau as f32);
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
        self.beat_bpms.push(self.bpm);
        if self.beat_bpms.len() > 8 {
            self.beat_bpms.remove(0);
        }
        self.number = self.number.wrapping_add(1);
        self.update_confidence(now, tau);
        Some(Beat {
            frame: due,
            number: self.number,
            backbeat: self.hmm.backbeat_prob(),
        })
    }

    /// Confidence in the current beat grid (0..1): requires clear peaks on the
    /// beats above both the mean and off-beats, beat-to-beat consistency,
    /// concentrated HMM tempo and phase posteriors, and a steady recent tempo.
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
        let mut on_vals: Vec<f32> = recent.iter().map(|b| window_max(*b)).collect();
        let on: f32 = on_vals.iter().sum::<f32>() / on_vals.len() as f32;
        on_vals.sort_by(f32::total_cmp);
        let on_med = on_vals[on_vals.len() / 2];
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
        // Clear peaks on the beats are needed too, not only a good ratio
        // (a quiet pad's tiny ripples can line up by chance).
        let peaks = ((on - 0.05) / 0.15).clamp(0.0, 1.0);
        let clear = ((on / (off + 1e-4) - 1.0) / CLEAR_RATIO).clamp(0.0, 1.0);
        // HMM tempo and phase posteriors must both be concentrated.
        let stable = ((self.stability - 0.15) / 0.37).clamp(0.0, 1.0);
        let phase = ((self.hmm.phase_conc - 0.22) / 0.36).clamp(0.0, 1.0);
        // Median beat height guards against 1-2 lucky hits lifting the mean.
        let med_r = ((on_med / (mean + 1e-4) - 1.0) / 1.8).clamp(0.0, 1.0);
        let consistent = 0.6 + 0.4 * med_r;
        // Tempo steadiness over the last 5 beats drops trust on rubato/drift.
        let steady = if self.beat_bpms.len() >= 5 {
            let tail = &self.beat_bpms[self.beat_bpms.len() - 5..];
            let lo = tail.iter().copied().fold(f32::INFINITY, f32::min).max(1.0);
            let hi = tail.iter().copied().fold(0.0f32, f32::max);
            let span = (hi - lo) / lo;
            (1.0 - (span - 0.025) / 0.07).clamp(0.0, 1.0)
        } else {
            1.0
        };
        let target = raw * peaks * clear * stable * phase * consistent * steady;
        // Drop quickly when the beat disappears; rise steadily once confirmed.
        let k = if target < self.confidence { 0.60 } else { 0.35 };
        self.confidence += (target - self.confidence) * k;
    }
}
