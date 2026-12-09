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

    /// Takes probability from the tempi around the period `tau` and around
    /// half that tempo (all but the share `keep`): the caller has evidence
    /// the model does not see that this pulse is not the music's. The
    /// double of the tempo is left alone: a subdivision is on the beat.
    pub fn damp(&mut self, tau: f32, keep: f32) {
        for (i, &t) in self.taus.iter().enumerate() {
            let r = t / tau;
            if [1.0, 2.0].iter().any(|m| (r / m - 1.0).abs() < 0.06) {
                let f = self.first[i];
                self.alpha[f..f + self.lens[i]]
                    .iter_mut()
                    .for_each(|a| *a *= keep);
            }
        }
        let sum: f32 = self.alpha.iter().sum();
        let inv = 1.0 / sum.max(1e-30);
        self.alpha.iter_mut().for_each(|a| *a *= inv);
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

/// Grid beats the accent statistics look back over.
const SLOTS: usize = 16;
/// The half-beats may carry this much of what the beats carry before the
/// phase is in doubt, and this much before it is not trusted at all.
const OFFBEAT_OK: f32 = 1.05;
const OFFBEAT_MAX: f32 = 1.25;
/// The accents may recur in threes (every 1.5 and 3 beats) this much more
/// than in twos (every 2 and 4 beats) before the metre is in doubt, and
/// this much before the grid is not trusted at all.
const TRIPLE_OK: f32 = 1.25;
const TRIPLE_MAX: f32 = 1.5;
/// The tempo prior of the pulse: log-normal around a period of 0.55 s with
/// a deviation of 0.28 in the natural logarithm, i.e. 0.4 octaves (Klapuri,
/// Eronen & Astola 2006, after Parncutt 1994).
const PRIOR_BPM: f32 = 109.0;
const PRIOR_OCTAVES: f32 = 0.4;
/// Grid beats the drum pattern is read over.
const PATTERN: usize = 24;
/// Log-odds per unit of the pattern evidence (kick and snare taking turns
/// on consecutive grid beats, against once every four).
const W_PATTERN: f32 = 3.0;
/// Log-odds per e-fold by which the weaker beats' accents fall short of
/// this share of the stronger beats'.
const W_PARITY: f32 = 3.5;
const PARITY_SHARE: f32 = 0.45;
/// The pulse parity changes when the accents and snares favour the other
/// one by this much.
const SIDE_CLEAR: f32 = 0.25;
/// The slowest pulse every other grid beat may be taken for.
const LEVEL_MIN_BPM: f32 = 30.0;
/// Held beats at an unrelated model tempo that take all trust from a line.
const RIVAL_BEATS: f32 = 3.0;
/// The log-odds must pass this, for `LEVEL_BEATS` grid beats in a row,
/// before the level changes.
const LEVEL_MARGIN: f32 = 1.0;
const LEVEL_BEATS: u32 = 8;

/// A tempo reading this far from the median of the last five is of another
/// tempo, not a wobble of this one.
const STRAY_TEMPO: f32 = 0.1;
/// A beat the tracker gives out: its frame (fractional, 100 fps).
#[derive(Clone, Copy, Debug)]
pub struct Beat {
    pub frame: f64,
    pub number: u32,
    /// Probability (0..1) from the 2-beat HMM that this beat is the backbeat.
    pub backbeat: f32,
}

/// Beats an anchor needs before it may hold the grid.
const ANCHOR_MIN: usize = 8;
/// Beats an anchor keeps (its line is fitted through them).
const ANCHOR_LEN: usize = 64;
/// Largest rms distance of the beats from the line, in beats.
const ANCHOR_RMS: f64 = 0.04;
/// The model agrees with the anchor within this share of a beat.
const ANCHOR_AGREE: f64 = 0.17;
/// From this share of a beat on, a disagreement is a flip to another phase
/// of the same pulse (the off-beat, a triplet), which an established line
/// outlasts; a smaller one is the tempo moving, which it follows.
const ANCHOR_FLIP: f64 = 0.3;
/// Share of a held beat's distance to its onset peak the line moves by.
const ANCHOR_PULL: f64 = 0.3;

/// The established grid: a line (time against beat index) through the beats
/// the model and the grid agreed on. Music keeps its pulse through a thin
/// passage far more often than the pulse really moves by half a beat or
/// doubles, so while the model disagrees with an established line the line
/// is given out, for as long as it had been trusted at the most.
#[derive(Default)]
struct Anchor {
    /// `(index, frame)` of the beats on the line, oldest first.
    pts: Vec<(f64, f64)>,
    /// Index of the last beat given out.
    k: f64,
    a: f64,
    tau: f64,
    active: bool,
    /// Beats given out from the line alone since the model last agreed.
    held: u32,
    /// Where the onset peak usually lies against an agreed beat (frames).
    bias: f64,
    /// Held beats since one had an onset peak on it.
    bare: u32,
    /// Held beats on which the model was at another tempo.
    rival: u32,
    /// Confidence when the model last agreed: a held line has no more.
    trust: f32,
    /// Beats given out with trust while the model agreed.
    proven: u32,
}

impl Anchor {
    fn clear(&mut self) {
        self.pts.clear();
        self.active = false;
        self.held = 0;
        self.bare = 0;
        self.rival = 0;
        self.proven = 0;
    }

    fn at(&self, k: f64) -> f64 {
        self.a + self.tau * k
    }

    fn push(&mut self, frame: f64) {
        self.pts.push((self.k, frame));
        if self.pts.len() > ANCHOR_LEN {
            self.pts.remove(0);
        }
        self.fit();
    }

    /// Least squares through the beats; older beats are let go while the
    /// line does not fit (the tempo drifted).
    fn fit(&mut self) {
        loop {
            let n = self.pts.len();
            if n < 3 {
                self.active = false;
                return;
            }
            let nf = n as f64;
            let mk = self.pts.iter().map(|p| p.0).sum::<f64>() / nf;
            let mt = self.pts.iter().map(|p| p.1).sum::<f64>() / nf;
            let (mut skk, mut skt) = (0.0, 0.0);
            for &(k, t) in &self.pts {
                skk += (k - mk) * (k - mk);
                skt += (k - mk) * (t - mt);
            }
            let tau = skt / skk.max(1e-9);
            let a = mt - tau * mk;
            let rms = (self
                .pts
                .iter()
                .map(|&(k, t)| (t - a - tau * k).powi(2))
                .sum::<f64>()
                / nf)
                .sqrt()
                / tau.max(1.0);
            if rms > ANCHOR_RMS && n > ANCHOR_MIN {
                let drop = (n / 4).max(1).min(n - ANCHOR_MIN);
                self.pts.drain(..drop);
                continue;
            }
            self.a = a;
            self.tau = tau;
            self.active = n >= ANCHOR_MIN && rms <= ANCHOR_RMS && tau > 1.0;
            return;
        }
    }

    /// The common pulse of the model's period and the line's when they are
    /// the same metrical level, or one double the other.
    fn pulse(&self, tau_h: f64) -> Option<f64> {
        let r = tau_h / self.tau;
        [1.0, 2.0, 0.5]
            .iter()
            .any(|m| (r / m - 1.0).abs() < 0.06)
            .then(|| tau_h.min(self.tau))
    }
}

pub struct Tracker {
    hmm: Hmm,
    /// The onset function minus its running mean, for the confidence.
    op: Vec<f32>,
    pos: usize,
    pub frames: usize,
    mean: f32,
    /// Frames without any onset energy.
    quiet: u32,
    /// Tempo of the beats given out.
    pub bpm: f32,
    /// Tempo of the grid (twice `bpm` while every other beat is held back).
    grid_bpm: f32,
    /// The model's own tempo.
    hmm_bpm: f32,
    /// Share of the tempo probability within 3 % of the model's tempo.
    pub stability: f32,
    /// The model's own beats, as if there were no anchor.
    phase_conc: f32,
    raw_last: Option<f64>,
    raw_next: Option<f64>,
    raw_beats: Vec<f64>,
    anchor: Anchor,
    last_beat: Option<f64>,
    next_beat: Option<f64>,
    /// Grid beats so far (the parity of a beat is that of its count).
    grid_n: u32,
    /// Onset height on each of the last grid beats, oldest first, and on
    /// the half-beat after each.
    on_hist: Vec<f32>,
    half_hist: Vec<f32>,
    /// The parity of the grid beats given out while the others are taken
    /// for subdivisions (the grid runs at double the pulse).
    pulse_parity: Option<u32>,
    /// A change of `pulse_parity` the evidence asks for, and for how many
    /// grid beats in a row it has.
    pulse_pending: Option<Option<u32>>,
    pulse_run: u32,
    /// The weaker parity's accents as a share of the stronger's.
    parity_ratio: f32,
    /// The body and attack streams of the last seconds (as `op`, unscaled).
    body: Vec<f32>,
    attack: Vec<f32>,
    /// How much more attack than body each of the last grid beats had.
    contrast: Vec<f32>,
    /// Log-odds that the pulse is half the grid.
    level_odds: f32,
    /// The drum pattern evidence of the last level decision.
    pattern_diag: f32,
    /// Scratch for the accent correlation.
    acc: Vec<f32>,
    /// Whether the model agrees with the beat that is next.
    next_agrees: bool,
    /// The model left the line by less than a flip: it is followed.
    drifting: bool,
    beats: Vec<f64>,
    beat_bpms: Vec<f32>,
    pub number: u32,
    pub confidence: f32,
    /// The half-beats carried clearly more than the beats, and the beats
    /// have not carried the more since.
    phase_doubt: bool,
    /// How far the accents allow a grid in twos (1: they do, 0: they come
    /// in threes).
    duple: f32,
    /// The confidence without the doubt about the phase.
    agreed: f32,
    /// The terms of the last confidence update (for `beatbench --dump`).
    pub diag: [f32; 14],
    /// The factors of the last confidence update (for `beatbench --dump`).
    pub factors: [f32; 12],
}

impl Default for Tracker {
    fn default() -> Self {
        Self::new()
    }
}

/// `x` wrapped to `-p/2..p/2`.
fn wrap(x: f64, p: f64) -> f64 {
    x - p * (x / p).round()
}

impl Tracker {
    pub fn new() -> Self {
        Self {
            hmm: Hmm::default(),
            op: vec![0.0; BUF],
            pos: 0,
            frames: 0,
            mean: 0.0,
            quiet: 0,
            bpm: 120.0,
            grid_bpm: 120.0,
            hmm_bpm: 120.0,
            stability: 0.0,
            phase_conc: 0.0,
            raw_last: None,
            raw_next: None,
            raw_beats: Vec::new(),
            anchor: Anchor::default(),
            last_beat: None,
            next_beat: None,
            grid_n: 0,
            on_hist: Vec::new(),
            half_hist: Vec::new(),
            pulse_parity: None,
            pulse_pending: None,
            pulse_run: 0,
            parity_ratio: 1.0,
            body: vec![0.0; BUF],
            attack: vec![0.0; BUF],
            contrast: Vec::new(),
            level_odds: 0.0,
            pattern_diag: 0.0,
            acc: Vec::new(),
            next_agrees: true,
            drifting: false,
            beats: Vec::new(),
            beat_bpms: Vec::new(),
            number: 0,
            confidence: 0.0,
            phase_doubt: false,
            duple: 1.0,
            agreed: 0.0,
            diag: [0.0; 14],
            factors: [0.0; 12],
        }
    }

    pub fn period(&self) -> f32 {
        60.0 * FPS / self.bpm
    }

    /// The next beat that will be given out (fractional frame), if known.
    pub fn next_beat(&self) -> Option<f64> {
        let skip = self
            .pulse_parity
            .is_some_and(|p| (self.grid_n + 1) % 2 != p);
        self.next_beat
            .map(|b| b + if skip { self.grid_period() } else { 0.0 })
    }

    fn grid_period(&self) -> f64 {
        (60.0 * FPS / self.grid_bpm) as f64
    }

    /// Largest onset height within 2 frames of `centre`.
    fn height(&self, centre: f64) -> f32 {
        let c = centre.round() as i64;
        (c - 2..=c + 2)
            .filter(|f| *f >= 0)
            .map(|f| self.op_at(f as usize))
            .fold(0.0f32, f32::max)
    }

    fn set_bpm(&mut self, grid_bpm: f32) {
        self.grid_bpm = grid_bpm;
        self.bpm = if self.pulse_parity.is_some() {
            grid_bpm * 0.5
        } else {
            grid_bpm
        };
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
        self.body[self.pos] = obs.body;
        self.attack[self.pos] = obs.attack;
        self.pos = (self.pos + 1) % BUF;
        self.frames += 1;
        self.hmm.step_obs(obs);
        // Half a second of nothing ends the piece: the next one starts afresh.
        self.quiet = if odf > 0.0 { 0 } else { self.quiet + 1 };
        if self.quiet == 50 {
            self.anchor.clear();
            self.on_hist.clear();
            self.half_hist.clear();
            self.contrast.clear();
            self.pulse_parity = None;
            self.pulse_pending = None;
        }
        if self.frames.is_multiple_of(5) {
            let (tau, stability) = self.hmm.tempo();
            self.hmm_bpm = 60.0 * FPS / tau;
            self.stability = stability;
        }
        if self.frames < 250 {
            self.set_bpm(self.hmm_bpm);
            return None;
        }
        let now = (self.frames - 1) as f64;
        let tau_h = (60.0 * FPS / self.hmm_bpm) as f64;
        // The model's next beat, predicted again with the newest evidence.
        // (The phase concentration is read while no beat is due: at a beat
        // the probability is split between it and the one after.)
        let due_before = self.raw_next.is_some_and(|b| now >= b);
        let t = now + self.hmm.next_beat_in(tau_h as f32);
        if !due_before {
            self.phase_conc = self.hmm.phase_conc;
        }
        // The model's own beats. A beat already due is given out as it was
        // predicted. Never two beats closer than half a period; a beat the
        // model now puts in the past (it came a frame early) while pointing
        // at the one after is due now, not dropped.
        let step = |next: Option<f64>, last: Option<f64>, t: f64, tau: f64| match next {
            Some(b) if now >= b => next,
            Some(b) if t - b > tau * 0.5 => Some(now.min(b)),
            _ => last.is_none_or(|l| t - l >= tau * 0.5).then_some(t),
        };
        self.raw_next = step(self.raw_next, self.raw_last, t, tau_h);
        if let Some(b) = self.raw_next.filter(|b| now >= *b) {
            self.raw_next = None;
            self.raw_last = Some(b);
            self.raw_beats.push(b);
            if self.raw_beats.len() > 16 {
                self.raw_beats.remove(0);
            }
        }
        // The grid given out: the model's beat, on the anchor's level while
        // they agree, and the anchor's own beat while they do not.
        let tau = if self.anchor.active {
            self.anchor.tau
        } else {
            tau_h
        };
        self.set_bpm((60.0 * FPS as f64 / tau) as f32);
        if !self.next_beat.is_some_and(|b| now >= b) {
            let (cand, agrees) = if self.anchor.active {
                let line = self.anchor.at(self.anchor.k + 1.0);
                match self.anchor.pulse(tau_h) {
                    Some(p) => {
                        let e = wrap(t - line, p);
                        if e.abs() <= ANCHOR_AGREE * p {
                            (line + e, true)
                        } else {
                            self.drifting = e.abs() < ANCHOR_FLIP * p;
                            (line, false)
                        }
                    }
                    None => {
                        self.drifting = false;
                        (line, false)
                    }
                }
            } else {
                (t, true)
            };
            self.next_beat = step(self.next_beat, self.last_beat, cand, tau);
            self.next_agrees = agrees;
        }
        let due = self.next_beat.filter(|b| now >= *b)?;
        self.next_beat = None;
        let ibi = self.last_beat.map(|l| due - l);
        self.last_beat = Some(due);
        self.beats.push(due);
        if self.beats.len() > 16 {
            self.beats.remove(0);
        }
        self.beat_bpms.push(self.grid_bpm);
        if self.beat_bpms.len() > 8 {
            self.beat_bpms.remove(0);
        }
        self.grid_n = self.grid_n.wrapping_add(1);
        self.anchor.k += 1.0;
        self.accents(ibi, tau);
        let holding = self.anchor.active && !self.next_agrees;
        // The onset peak at the beat before this one (its surroundings are
        // known by now): where it usually lies against an agreed beat, and,
        // while the line is held, a nudge that keeps the line on its peaks.
        let peak = (self.beats.len() >= 2)
            .then(|| self.peak_near(self.beats[self.beats.len() - 2], tau))
            .flatten();
        if self.anchor.active {
            if self.next_agrees {
                self.anchor.held = 0;
                self.anchor.bare = 0;
                self.anchor.rival = 0;
                self.anchor.push(due);
                // The beats stopped fitting any line: the pulse they were
                // trusted for is gone, and trust starts over.
                if !self.anchor.active {
                    self.confidence = 0.0;
                    self.agreed = 0.0;
                }
                if let Some(off) = peak {
                    self.anchor.bias += (off - self.anchor.bias) * 0.1;
                }
            } else {
                self.anchor.held += 1;
                self.anchor.bare += 1;
                if let Some(off) = peak {
                    self.anchor.a += ANCHOR_PULL * (off - self.anchor.bias);
                    self.anchor.bare = 0;
                }
                if self.anchor.pulse(tau_h).is_none() {
                    self.anchor.rival += 1;
                }
            }
        } else {
            // A young line starts again when the beat jumps.
            if ibi.is_some_and(|i| (i / tau_h - 1.0).abs() > 0.2) {
                self.anchor.clear();
            }
            self.anchor.push(due);
            if let Some(off) = peak {
                self.anchor.bias += (off - self.anchor.bias) * 0.1;
            }
        }
        self.update_confidence(now, tau, holding);
        if holding && self.gives_way(now) {
            self.anchor.clear();
            self.next_beat = None;
        }
        // A grid at double the pulse gives out every other beat only.
        if self.pulse_parity.is_some_and(|p| self.grid_n % 2 != p) {
            return None;
        }
        self.number = self.number.wrapping_add(1);
        Some(Beat {
            frame: due,
            number: self.number,
            backbeat: if self.pulse_parity.is_some() {
                0.5
            } else {
                self.hmm.backbeat_prob()
            },
        })
    }

    /// Largest value of a stream within 2 frames of `centre`.
    fn stream_height(&self, stream: &[f32], centre: f64) -> f32 {
        let c = centre.round() as i64;
        (c - 2..=c + 2)
            .filter(|f| *f >= 0 && (*f as usize) < self.frames && self.frames - *f as usize <= BUF)
            .map(|f| stream[(self.pos + BUF - (self.frames - f as usize)) % BUF])
            .fold(0.0f32, f32::max)
    }

    /// Log-odds from the tempo prior alone that the pulse is half a grid at
    /// `grid_bpm` rather than the grid itself.
    fn prior_odds(grid_bpm: f32) -> f32 {
        let x = (grid_bpm / PRIOR_BPM).log2();
        (x * x - (x - 1.0) * (x - 1.0)) / (2.0 * PRIOR_OCTAVES * PRIOR_OCTAVES)
    }

    /// How the drums sit on the last grid beats: +1 when attack-heavy beats
    /// (snares, claps) and body-heavy ones (kicks) take turns on consecutive
    /// beats, as on a pulse; -1 when the attack-heavy beat comes once every
    /// four, as on a grid at double the pulse (kick, hat, snare, hat).
    ///
    /// Also which parity of the grid beats has the attack-heavy ones (+1:
    /// that of the newest beat measured, -1: the other, 0: neither).
    fn pattern(&self) -> (f32, f32) {
        let n = self.contrast.len();
        if n < PATTERN / 2 {
            return (0.0, 0.0);
        }
        let mut sorted = self.contrast.clone();
        sorted.sort_by(f32::total_cmp);
        let median = sorted[n / 2];
        // The components of period 2 and of period 4 of the beats that
        // stand out.
        let (mut total, mut two, mut re, mut im) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
        for (k, &c) in self.contrast.iter().enumerate() {
            let w = (c - median).max(0.0);
            total += w;
            two += if k % 2 == 0 { w } else { -w };
            match k % 4 {
                0 => re += w,
                1 => im += w,
                2 => re -= w,
                _ => im -= w,
            }
        }
        let fill = n as f32 / PATTERN as f32;
        let newest = if (n - 1).is_multiple_of(2) { 1.0 } else { -1.0 };
        (
            // In powers, which chance alone gives equally to both.
            fill * (two * two - re * re - im * im) / (total * total + 1e-6),
            newest * two / (total + 1e-4),
        )
    }

    /// Keeps the accents on the last grid beats and half-beats, and decides
    /// from them and the tempo prior whether the pulse is the grid or half
    /// of it (every other grid beat a subdivision).
    fn accents(&mut self, ibi: Option<f64>, tau: f64) {
        let n = self.beats.len();
        let slow_ok = self.grid_bpm * 0.5 >= LEVEL_MIN_BPM;
        // The grid jumped: what was measured belongs to another grid.
        if ibi.is_none_or(|i| (i / tau - 1.0).abs() > 0.2) || n < 2 {
            self.on_hist.clear();
            self.half_hist.clear();
            self.contrast.clear();
            return;
        }
        let (prev, due) = (self.beats[n - 2], self.beats[n - 1]);
        self.on_hist.push(self.height(prev));
        self.half_hist.push(self.height((prev + due) * 0.5));
        if self.on_hist.len() > SLOTS {
            self.on_hist.remove(0);
            self.half_hist.remove(0);
        }
        self.contrast
            .push(self.stream_height(&self.attack, prev) - self.stream_height(&self.body, prev));
        if self.contrast.len() > PATTERN {
            self.contrast.remove(0);
        }
        let prior = Self::prior_odds(self.grid_bpm);
        if self.on_hist.len() < SLOTS / 2 {
            return;
        }
        // The newest height is that of grid beat `grid_n - 1`. An accent
        // may be missing now and then, so a parity counts by the stronger
        // half of its beats.
        let newest = self.grid_n.wrapping_sub(1) % 2;
        let top = |offset: usize| {
            let mut v: Vec<f32> = self
                .on_hist
                .iter()
                .rev()
                .skip(offset)
                .step_by(2)
                .copied()
                .collect();
            v.sort_by(f32::total_cmp);
            let upper = &v[v.len() / 2..];
            upper.iter().sum::<f32>() / upper.len() as f32
        };
        let (a, b) = (top(0), top(1));
        let (strong, ratio) = if a >= b {
            (newest, b / (a + 1e-4))
        } else {
            (1 - newest, a / (b + 1e-4))
        };
        self.parity_ratio = ratio;
        let (pattern, snare_side) = self.pattern();
        let odds =
            prior - W_PATTERN * pattern + W_PARITY * (PARITY_SHARE / ratio.max(0.02)).ln().max(0.0);
        // The pulse is the parity with the stronger accents and with the
        // snares (a kick or a snare on each of its beats, hi-hats between).
        let side = (1.0 - ratio) * if strong == newest { 1.0 } else { -1.0 } + snare_side;
        let pulse = if side >= 0.0 { newest } else { 1 - newest };
        let clear = side.abs() > SIDE_CLEAR;
        self.pattern_diag = pattern;
        self.level_odds = odds;
        // The level changes only on evidence that lasts: a bar without its
        // snare must not halve the grid, nor a fill double it.
        let change = match self.pulse_parity {
            None => (odds > LEVEL_MARGIN && slow_ok).then_some(Some(pulse)),
            Some(_) if odds < -LEVEL_MARGIN || !slow_ok => Some(None),
            Some(p) => (p != pulse && clear).then_some(Some(pulse)),
        };
        match change {
            Some(to) if self.pulse_pending == Some(to) => {
                self.pulse_run += 1;
                if self.pulse_run >= LEVEL_BEATS {
                    self.pulse_parity = to;
                    self.pulse_pending = None;
                }
            }
            Some(to) => {
                self.pulse_pending = Some(to);
                self.pulse_run = 1;
            }
            None => self.pulse_pending = None,
        }
        self.set_bpm(self.grid_bpm);
    }

    /// How much the half-beats carry of what the beats carry (mean onset
    /// height over the last grid beats), if known.
    fn offbeat_share(&self) -> Option<f32> {
        (self.on_hist.len() == SLOTS)
            .then(|| self.half_hist.iter().sum::<f32>() / (self.on_hist.iter().sum::<f32>() + 1e-4))
    }

    /// How much more the accents of the last 8 s recur in threes (every 1.5
    /// and 3 beats) than in twos (every 2 and 4 beats): above 1 in a triple
    /// feel (12/8, 6/8) whose beats the grid groups in twos.
    fn triple_share(&mut self, tau: f64) -> Option<f32> {
        let n = BUF.min(self.frames);
        if (n as f64) < 6.0 * tau {
            return None;
        }
        // The onset function, smoothed over 3 frames, oldest first.
        self.acc.clear();
        let start = self.frames - n;
        let mut prev = [0.0f32; 2];
        for f in start..self.frames {
            let v = self.op_at(f);
            self.acc.push((prev[0] + prev[1] + v) / 3.0);
            prev = [prev[1], v];
        }
        let comb = |lag: f64| {
            let l = lag.round() as usize;
            (l.saturating_sub(1).max(1)..=l + 1)
                .map(|l| {
                    self.acc[l..]
                        .iter()
                        .zip(&self.acc[..n - l])
                        .map(|(a, b)| a * b)
                        .sum::<f32>()
                        / (n - l) as f32
                })
                .fold(0.0f32, f32::max)
        };
        // Both lags must carry accents: a compound metre (6/8) counted in
        // its eighths recurs every 3 beats but not every 1.5, and its grid
        // is on the beat.
        let threes = 2.0 * comb(1.5 * tau).min(comb(3.0 * tau));
        let twos = comb(2.0 * tau) + comb(4.0 * tau);
        Some(threes / (twos + 1e-9))
    }

    /// Distance (frames) from `beat` to a clear onset peak within an eighth
    /// of a beat of it, if there is one.
    fn peak_near(&self, beat: f64, tau: f64) -> Option<f64> {
        let c = beat.round() as i64;
        let w = ((tau * 0.125).round() as i64).max(2);
        let (mut best, mut at, mut sum) = (0.0f32, 0i64, 0.0f32);
        let span = (tau * 0.5).round() as i64;
        for f in (c - span).max(0)..=c + span {
            let v = self.op_at(f as usize);
            sum += v;
            if (f - c).abs() <= w && v > best {
                best = v;
                at = f;
            }
        }
        let mean = sum / (2 * span + 1) as f32;
        // At the window's edge the peak may belong to a neighbour.
        ((at - c).abs() < w && best > 0.05 && best > 3.0 * mean).then_some(at as f64 - beat)
    }

    /// Mean and median height of the onset function at `beats` (the last 8
    /// that are at least 3 frames old), and the mean half a period later.
    fn evidence(&self, beats: &[f64], now: f64, tau: f64) -> Option<(f32, f32, f32, f64, f32)> {
        let ready: Vec<f64> = beats.iter().copied().filter(|b| now - b >= 3.0).collect();
        if ready.len() < 4 {
            return None;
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
        // The onset energy in the beats' windows (5 frames each).
        let inside: f32 = recent
            .iter()
            .map(|b| {
                let c = b.round() as i64;
                (c - 2..=c + 2)
                    .filter(|f| *f >= 0)
                    .map(|f| self.op_at(f as usize))
                    .sum::<f32>()
            })
            .sum::<f32>()
            / (5 * recent.len()) as f32;
        Some((on, on_med, off, recent[0], inside))
    }

    /// Whether a held anchor gives way to the model: it was held for as long
    /// as its history supports, or the model is sure of itself and its own
    /// beats carry clearly more of the onsets than the line's.
    fn gives_way(&self, now: f64) -> bool {
        // A line is held for as long as it had been trusted, at the most.
        let n = (self.anchor.pts.len() as u32).min(self.anchor.proven / 2);
        let a = &self.anchor;
        if (self.drifting && a.held >= 2) || a.held > (2 * n).min(128) || a.rival > (n / 4).min(8) {
            return true;
        }
        // A line that groups a triple feel in twos has nothing to hold.
        if self.duple <= 0.0 && a.rival > 0 {
            return true;
        }
        if a.held < 6 || !self.model_sure() {
            return false;
        }
        let tau_h = (60.0 * FPS / self.hmm_bpm) as f64;
        match (
            self.evidence(&self.beats, now, a.tau),
            self.evidence(&self.raw_beats, now, tau_h),
        ) {
            (Some(line), Some(model)) => model.0 > 3.0 * line.0,
            _ => false,
        }
    }

    /// The model's tempo and phase are both concentrated.
    fn model_sure(&self) -> bool {
        self.stability > 0.5 && self.phase_conc > 0.4
    }

    /// Confidence in the current beat grid (0..1): requires clear peaks on the
    /// beats above both the mean and off-beats, beat-to-beat consistency,
    /// concentrated HMM tempo and phase posteriors, and a steady recent tempo.
    fn update_confidence(&mut self, now: f64, tau: f64, holding: bool) {
        let Some((on, on_med, off, first, inside)) = self.evidence(&self.beats, now, tau) else {
            return;
        };
        let start = (first - tau * 0.5).round().max(0.0) as usize;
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
        let phase = ((self.phase_conc - 0.22) / 0.36).clamp(0.0, 1.0);
        // Median beat height guards against 1-2 lucky hits lifting the mean.
        let med_r = ((on_med / (mean + 1e-4) - 1.0) / 1.8).clamp(0.0, 1.0);
        let consistent = 0.6 + 0.4 * med_r;
        // Tempo steadiness over the last 5 beats drops trust on rubato/drift.
        // The oldest reading is left out when it is of another tempo
        // altogether: the grid jumped, and has been steady since.
        let span = if self.beat_bpms.len() >= 5 {
            let mut tail = &self.beat_bpms[self.beat_bpms.len() - 5..];
            let mut sorted = [0.0f32; 5];
            sorted.copy_from_slice(tail);
            sorted.sort_by(f32::total_cmp);
            if (tail[0] / sorted[2].max(1.0) - 1.0).abs() > STRAY_TEMPO {
                tail = &tail[1..];
            }
            let lo = tail.iter().copied().fold(f32::INFINITY, f32::min).max(1.0);
            let hi = tail.iter().copied().fold(0.0f32, f32::max);
            (hi - lo) / lo
        } else {
            0.0
        };
        let steady = (1.0 - (span - 0.025) / 0.07).clamp(0.0, 1.0);
        // A held line is trusted while onsets keep landing on it.
        let n = self.anchor.pts.len() as f32;
        let fresh = (1.5 - self.anchor.bare as f32 / (n / 4.0).clamp(2.0, 8.0)).clamp(0.0, 1.0)
            // The model at another tempo altogether says the music changed.
            * (1.0 - self.anchor.rival as f32 / RIVAL_BEATS).clamp(0.0, 1.0);
        let age = ((n - 16.0) / 32.0).clamp(0.0, 1.0);
        // How much denser the onset energy is on the beats than elsewhere.
        let share = inside / (mean + 1e-4);
        // A grid that is not established yet needs it clearly denser.
        let focus = (share - 1.2).clamp(0.0, 1.0).max(age);
        // The beats must carry at least what the half-beats carry: a grid
        // between the accents is half a beat off, however regular it is.
        let offbeat = self.offbeat_share();
        // Once in doubt, the phase stays so until the beats carry the
        // more again.
        match offbeat {
            Some(s) if s > OFFBEAT_MAX => self.phase_doubt = true,
            Some(s) if s >= 1.0 => {}
            _ => self.phase_doubt = false,
        }
        let on_phase = match offbeat {
            _ if self.phase_doubt => 0.0,
            Some(s) => ((OFFBEAT_MAX - s) / (OFFBEAT_MAX - OFFBEAT_OK)).clamp(0.0, 1.0),
            None => 1.0,
        };
        // Accents in threes under a grid in twos: a triple feel at 1.5
        // times its tempo, which is better not trusted.
        let triple = self.triple_share(tau);
        let duple = triple.map_or(1.0, |s| {
            ((TRIPLE_MAX - s) / (TRIPLE_MAX - TRIPLE_OK)).clamp(0.0, 1.0)
        });
        self.duple = duple;
        // The model cannot tell such a grid from a straight one with
        // eighth notes; it is made to look for another pulse.
        if duple < 1.0 {
            self.hmm.damp(tau as f32, 0.1 + 0.9 * duple);
        }
        // (A held line is there to outlast a passage carried by the
        // off-beats, so the doubt about the phase does not count in a hold.)
        let agreed = duple
            * if self.anchor.active {
                focus * raw * peaks * stable * phase * consistent * steady
            } else {
                focus * raw * peaks * clear * stable * phase * consistent * steady
            };
        let target = if holding {
            duple * focus * raw * peaks * consistent * fresh * age.min(self.anchor.trust)
        } else {
            on_phase * agreed
        };
        self.factors = [
            raw, peaks, clear, stable, phase, consistent, steady, focus, fresh, age, on_phase,
            duple,
        ];
        self.diag = [
            on,
            off,
            mean,
            on_med,
            self.stability,
            self.phase_conc,
            share,
            if holding {
                2.0
            } else if self.anchor.active {
                1.0
            } else {
                0.0
            },
            offbeat.unwrap_or(0.0),
            triple.unwrap_or(0.0),
            if self.pulse_parity.is_some() {
                1.0
            } else {
                0.0
            },
            self.parity_ratio,
            self.level_odds,
            self.pattern_diag,
        ];
        // Drop quickly when the beat disappears; rise steadily once confirmed.
        let rate = |target: f32, now: f32| if target < now { 0.60 } else { 0.35 };
        self.confidence += (target - self.confidence) * rate(target, self.confidence);
        if !holding {
            if self.anchor.active && self.confidence >= 0.35 {
                self.anchor.proven = (self.anchor.proven + 1).min(ANCHOR_LEN as u32);
            }
            // What the line takes into a hold leaves the phase doubt out:
            // the half-beats growing louder is how the passages begin that
            // a line is there to outlast.
            self.agreed += (agreed - self.agreed) * rate(agreed, self.agreed);
            self.anchor.trust = self.agreed;
        }
    }
}
