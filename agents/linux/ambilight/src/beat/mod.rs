//! Music analysis for Lugn's music light: drum and note events, tempo, beat
//! phase, bar position, section energy and colour cues, sent as LGAU v2
//! datagrams (docs/lugn-2/MUSIC-LIGHT.md in the Lugn repository).
//!
//! Everything runs on 48 kHz mono in 5 ms hops; times are on the analyser's
//! own sample clock (ms since its first sample).

pub mod frontend;
pub mod onset;

pub mod tracker;

use frontend::{FPS, Frontend, HOP, RATE};
use onset::{Flux, KINDS, Kind, Odfs, Picker};
use tracker::{BeatObs, Tracker};

/// Detection sits this much after the sound starts (measured on synthetic
/// kicks, snares and hats; see the tests).
pub const DETECT_OFFSET_MS: f64 = 10.0;
/// Full band under this (dBFS) for `SILENT_HOLD_S` counts as silence.
pub const SILENT_DB: f32 = -62.0;
pub const SILENT_HOLD_S: f32 = 0.5;
pub const PACKET_LEN: usize = 72;
/// Frames a snare waits for its ring, and how much (ln units) it must ring
/// in a quiet mix; denser mixes scale this floor down because log compression
/// shrinks the delta of the same linear snare over loud guitars or vocals.
const SNARE_CONFIRM: u64 = 6;
const SNARE_RING_QUIET: f32 = 0.65;
const SNARE_RING_DENSE: f32 = 0.22;
const NOISE_HIST: usize = 8;
pub const MAGIC: &[u8; 4] = b"LGAU";
/// Band edges (Hz) of the spectrum bytes 64..72 (and of the band flux).
pub const SPECTRUM_EDGES: [f32; 9] = [
    30.0, 60.0, 120.0, 250.0, 500.0, 1_000.0, 2_000.0, 5_000.0, 16_500.0,
];
/// The spectrum bytes span this many dB below the running top level.
pub const SPECTRUM_RANGE_DB: f32 = 45.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum EventType {
    Kick = 1,
    Snare = 2,
    Hat = 3,
    Note = 4,
    Drop = 5,
    Beat = 6,
    Downbeat = 7,
}

#[derive(Clone, Copy, Debug)]
pub struct Event {
    pub kind: EventType,
    pub strength: f32,
    /// Analyser time of the sound, ms.
    pub t_ms: f64,
    pub id: u16,
}

/// Picker settings per kind: pre, post, mean window, delta, refractory (in
/// 5 ms frames) and the smallest value that counts. Kick and snare use lower
/// floors here and enforce stricter floors off the trusted beat grid.
fn picker(kind: Kind) -> Picker {
    match kind {
        Kind::Kick => Picker::new(8, 2, 50, 0.16, 20, 0.35),
        Kind::Snare => Picker::new(8, 2, 50, 0.15, 8, 0.32),
        Kind::Hat => Picker::new(4, 2, 30, 0.18, 10, 0.45),
        Kind::Note => Picker::new(10, 2, 60, 0.22, 24, 0.30),
    }
}

fn event_type(kind: Kind) -> EventType {
    match kind {
        Kind::Kick => EventType::Kick,
        Kind::Snare => EventType::Snare,
        Kind::Hat => EventType::Hat,
        Kind::Note => EventType::Note,
    }
}

/// Exponential smoother with a time constant in seconds at 200 frames/s.
#[derive(Clone, Copy, Debug)]
struct Smooth {
    v: f32,
    k: f32,
}

impl Smooth {
    fn new(tau_s: f32, v: f32) -> Self {
        Self {
            v,
            k: 1.0 - (-1.0 / (tau_s * FPS)).exp(),
        }
    }
    fn push(&mut self, x: f32) -> f32 {
        self.v += (x - self.v) * self.k;
        self.v
    }
}

const MAJOR: [f32; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const MINOR: [f32; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

fn correlate(a: &[f32; 12], profile: &[f32; 12], shift: usize) -> f32 {
    let ma = a.iter().sum::<f32>() / 12.0;
    let mp = profile.iter().sum::<f32>() / 12.0;
    let (mut num, mut da, mut dp) = (0.0, 0.0, 0.0);
    for i in 0..12 {
        let x = a[(i + shift) % 12] - ma;
        let y = profile[i] - mp;
        num += x * y;
        da += x * x;
        dp += y * y;
    }
    num / (da * dp).sqrt().max(1e-9)
}

/// Where the downbeat is: evidence per phase (which beat number mod 4 is one).
struct Bar {
    score: [f32; 4],
    /// The drum evidence per phase, and that of each harmony cue (bass note,
    /// chord) on its own.
    drums: [f32; 4],
    cues: [[f32; 4]; 2],
    mean_kick: f32,
    mean_snare: f32,
    mean_change: [f32; 2],
    /// Which way round the model's two alternating beats are: positive when
    /// the ones it calls backbeats carry the snares.
    polarity: f32,
    seen: u32,
    pub phase: usize,
    pub confidence: f32,
}

impl Bar {
    fn new() -> Self {
        Self {
            score: [0.0; 4],
            drums: [0.0; 4],
            cues: [[0.0; 4]; 2],
            mean_kick: 0.0,
            mean_snare: 0.0,
            mean_change: [0.0; 2],
            polarity: 0.0,
            seen: 0,
            phase: 0,
            confidence: 0.0,
        }
    }

    /// Evidence of a finished beat: kick and snare at it, how much the bass
    /// note and the chord changed at it, and the model's probability that it
    /// is one of its backbeats.
    fn observe(&mut self, number: u32, kick: f32, snare: f32, change: [f32; 2], backbeat: f32) {
        self.seen += 1;
        let alpha = if self.seen <= 4 {
            1.0 / self.seen as f32
        } else {
            0.12
        };
        self.mean_kick += (kick - self.mean_kick) * alpha;
        self.mean_snare += (snare - self.mean_snare) * alpha;
        let dk = kick - self.mean_kick;
        let ds = snare - self.mean_snare;
        // The model alternates two kinds of beat reliably, but which of them
        // is the backbeat it does not know: the drum events decide that, and
        // the alternation then carries the parity through bars without them.
        let b = backbeat - 0.5;
        self.polarity = self.polarity * 0.97 + b * (ds - dk);
        let ds = ds + 0.6 * (self.polarity / 0.3).clamp(-1.0, 1.0) * b;
        for (p, s) in self.drums.iter_mut().enumerate() {
            *s *= 0.96;
            *s += match (number as usize + 4 - p) % 4 {
                0 => 0.7 * dk - 0.5 * ds,
                2 => 0.4 * dk - 0.3 * ds,
                _ => 0.7 * ds - 0.3 * dk,
            };
        }
        // A harmony cue counts by how clearly it picks one beat of the four:
        // a bass line that moves on every beat, or a chord that never does,
        // says nothing and must not drown the cue that does.
        let mut clarity = [0.0f32; 2];
        for (c, cue) in self.cues.iter_mut().enumerate() {
            self.mean_change[c] += (change[c] - self.mean_change[c]) * alpha;
            let dc = change[c] - self.mean_change[c];
            for (p, s) in cue.iter_mut().enumerate() {
                *s *= 0.96;
                *s += match (number as usize + 4 - p) % 4 {
                    0 => 1.4 * dc,
                    2 => 0.1 * dc,
                    _ => -0.2 * dc,
                };
            }
            let mut sorted = *cue;
            sorted.sort_by(|a, b| b.total_cmp(a));
            clarity[c] = ((sorted[0] - sorted[1]) / (sorted[0].abs() + sorted[1].abs() + 0.5))
                .clamp(0.0, 1.0)
                + 0.05;
        }
        let total = clarity[0] + clarity[1];
        for (p, s) in self.score.iter_mut().enumerate() {
            *s = self.drums[p]
                + (clarity[0] * self.cues[0][p] + clarity[1] * self.cues[1][p]) / total;
        }
        let (best, &bv) = self
            .score
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap();
        let current = self.score[self.phase];
        if best != self.phase && bv > current + 0.15 * current.abs() + 0.25 {
            self.phase = best;
        }
        let mut sorted = self.score;
        sorted.sort_by(|a, b| b.total_cmp(a));
        let spread = (sorted[0] - sorted[1]) / (sorted[0].abs() + sorted[1].abs() + 0.5);
        self.confidence += ((spread * 3.5).clamp(0.0, 1.0) - self.confidence) * 0.25;
    }

    /// Position in the bar of beat `number` (0 = downbeat).
    fn position(&self, number: u32) -> u8 {
        ((number as usize + 4 - self.phase) % 4) as u8
    }
}

pub struct Analyser {
    front: Frontend,
    flux: Flux,
    pickers: Vec<(Kind, Picker)>,
    tracker: Tracker,
    bar: Bar,
    /// Frames (200 fps) done.
    frames: u64,
    /// Recent instrument functions (200 fps) for the bar evidence.
    recent: Vec<Odfs>,
    recent_pos: usize,
    beat_odf_pair: BeatObs,
    events: Vec<Event>,
    next_id: u16,
    pending_beat: Option<(f64, u32, f32)>,
    /// Number and time (ms) of the last grid beat, trusted or not.
    pub last_grid_beat: (u32, f64),
    /// Bar evidence of the last finished beat: number, time (ms), kick,
    /// snare, chord change, backbeat probability, and the bar phase after it.
    pub bar_diag: (u32, f64, [f32; 4], usize),
    /// Bass and mid chroma of the previous beat.
    prev_chroma: [[f32; 12]; 2],
    key_chroma: [f32; 12],
    loud_db: f32,
    peak_db: f32,
    quiet_s: f32,
    short_db: Smooth,
    long_db: Smooth,
    low_short: Smooth,
    low_long: Smooth,
    low_absent_s: f32,
    hat_rate: Smooth,
    hat_rate_long: Smooth,
    high_short: Smooth,
    high_long: Smooth,
    levels: [Smooth; 3],
    centroid: Smooth,
    perc: Smooth,
    build: f32,
    band8_max: [f32; 8],
    band8_scale: [onset::Scale; 8],
    /// Spectrum for level displays: dB per band (pink tilt removed), the
    /// highest since the last datagram, and the running top level.
    spec_db: [f32; 8],
    spec_top_db: f32,
    key: (u8, bool, f32),
    /// True when an event arrived since the last `take_urgent`.
    urgent: bool,
    snare_wait: Vec<(u64, f32, f32)>,
    /// Bass and mid chroma of each frame since the last beat.
    segment: Vec<[[f32; 12]; 2]>,
    /// Events of the last 2.5 s (for the bar evidence).
    history: Vec<Event>,
    noise_hist: [f32; NOISE_HIST],
    noise_pos: usize,
}

impl Default for Analyser {
    fn default() -> Self {
        Self::new()
    }
}

/// What the light side needs to know now.
#[derive(Clone, Debug, Default)]
pub struct State {
    pub now_ms: f64,
    pub silent: bool,
    pub bpm: f32,
    pub beat_confidence: f32,
    pub bar_confidence: f32,
    pub next_beat_ms: f64,
    pub next_beat_in_bar: u8,
    pub beat_number: u16,
    pub loud_db: f32,
    pub energy: f32,
    pub build: f32,
}

impl Analyser {
    pub fn new() -> Self {
        let front = Frontend::new();
        let flux = Flux::new(&front.bands, FPS);
        let pickers = KINDS.iter().map(|&k| (k, picker(k))).collect();
        Self {
            front,
            flux,
            pickers,
            tracker: Tracker::new(),
            bar: Bar::new(),
            frames: 0,
            recent: vec![Odfs::default(); 256],
            recent_pos: 0,
            beat_odf_pair: BeatObs::default(),
            events: Vec::new(),
            next_id: 0,
            pending_beat: None,
            last_grid_beat: (0, 0.0),
            bar_diag: (0, 0.0, [0.0; 4], 0),
            prev_chroma: [[0.0; 12]; 2],
            key_chroma: [0.0; 12],
            loud_db: -120.0,
            peak_db: -90.0,
            quiet_s: SILENT_HOLD_S,
            short_db: Smooth::new(0.4, -60.0),
            long_db: Smooth::new(10.0, -30.0),
            low_short: Smooth::new(0.3, -80.0),
            low_long: Smooth::new(10.0, -40.0),
            low_absent_s: 0.0,
            hat_rate: Smooth::new(3.0, 0.0),
            hat_rate_long: Smooth::new(15.0, 0.0),
            high_short: Smooth::new(1.0, -80.0),
            high_long: Smooth::new(15.0, -60.0),
            levels: [Smooth::new(0.3, 0.0); 3],
            centroid: Smooth::new(1.0, 0.5),
            perc: Smooth::new(1.0, 0.0),
            build: 0.0,
            band8_max: [0.0; 8],
            band8_scale: std::array::from_fn(|_| onset::Scale::new(4.0, 0.3, FPS)),
            spec_db: [-120.0; 8],
            spec_top_db: -60.0,
            key: (0, false, 0.0),
            urgent: false,
            snare_wait: Vec::new(),
            history: Vec::new(),
            segment: Vec::new(),
            noise_hist: [0.0; NOISE_HIST],
            noise_pos: 0,
        }
    }

    /// Analyser time now, ms (end of the samples fed so far).
    pub fn now_ms(&self) -> f64 {
        self.frames as f64 * HOP as f64 * 1_000.0 / RATE as f64
    }

    fn frame_ms(&self, frames_back: f64) -> f64 {
        (self.frames as f64 - frames_back) * HOP as f64 * 1_000.0 / RATE as f64 - DETECT_OFFSET_MS
    }

    fn add_event(&mut self, kind: EventType, strength: f32, t_ms: f64) {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1);
        let e = Event {
            kind,
            strength: strength.clamp(0.0, 1.0),
            t_ms,
            id,
        };
        if matches!(kind, EventType::Kick | EventType::Snare) {
            // Event time back to the tracker's 100 fps frame (see `frame`).
            self.tracker.drum(t_ms / 10.0, e.strength);
        }
        self.events.insert(0, e);
        self.events.truncate(4);
        self.history.push(e);
        let keep_from = t_ms - 2_500.0;
        self.history.retain(|e| e.t_ms >= keep_from);
        self.urgent = true;
    }

    pub fn events(&self) -> &[Event] {
        &self.events
    }

    /// True once after any new event (send at once).
    pub fn take_urgent(&mut self) -> bool {
        std::mem::take(&mut self.urgent)
    }

    /// The onset functions of the latest frame.
    pub fn odfs(&self) -> &Odfs {
        &self.recent[(self.recent_pos + self.recent.len() - 1) % self.recent.len()]
    }

    /// The rise per band of the latest frame (log domain, half-wave rectified).
    pub fn rise(&self) -> &[f32] {
        self.flux.rise()
    }

    pub fn silent(&self) -> bool {
        self.quiet_s >= SILENT_HOLD_S
    }

    /// Feeds mono samples; `on_frame` runs after every 5 ms frame.
    pub fn feed(&mut self, samples: &[f32], mut on_frame: impl FnMut(&mut Self)) {
        for &x in samples {
            if self.front.push(x) {
                self.frame();
                on_frame(self);
            }
        }
    }

    fn frame(&mut self) {
        self.frames += 1;
        let dt = 1.0 / FPS;
        let db = 10.0 * self.front.energy.max(1e-12).log10();
        self.loud_db = db;
        if db < SILENT_DB {
            self.quiet_s += dt;
        } else {
            self.quiet_s = 0.0;
        }
        self.peak_db = (self.peak_db - 3.0 * dt).max(db).min(0.0);
        let silent = self.silent();
        let odfs = self.flux.push(&self.front.log_bands);
        self.noise_hist[self.noise_pos] = odfs.noise_level;
        self.noise_pos = (self.noise_pos + 1) % NOISE_HIST;
        self.recent[self.recent_pos] = odfs;
        self.recent_pos = (self.recent_pos + 1) % self.recent.len();
        for (o, v) in self.band8_max.iter_mut().zip(odfs.band8) {
            *o = o.max(v);
        }
        // Events.
        let mut found = Vec::new();
        for (kind, p) in &mut self.pickers {
            let x = match kind {
                Kind::Kick => odfs.kick,
                Kind::Snare => odfs.snare,
                Kind::Hat => odfs.hat,
                Kind::Note => odfs.note,
            };
            if let Some((back, v, thr)) = p.push(if silent { 0.0 } else { x }) {
                found.push((*kind, v, thr, back));
            }
        }
        // Snares wait 30 ms: their noise must still ring above the level
        // before the hit (a hi-hat or a note's attack has died away by then).
        let noise_now = odfs.noise_level;
        let mut confirmed = Vec::new();
        self.snare_wait.retain(|(frame, v, before)| {
            if self.frames < frame + SNARE_CONFIRM {
                return true;
            }
            let density = ((*before - 2.5) / 2.5).clamp(0.0, 1.0);
            let ring_min = SNARE_RING_QUIET + (SNARE_RING_DENSE - SNARE_RING_QUIET) * density;
            if noise_now - before >= ring_min {
                confirmed.push((*frame, *v));
            }
            false
        });
        for (frame, v) in confirmed {
            let t = self.frame_ms((self.frames - frame) as f64);
            let on_beat = self.on_trusted_beat(t);
            let shape = self.shape_at(frame);
            let ok = if on_beat {
                shape.snare_on_beat()
            } else {
                v >= 0.50 && shape.snare()
            };
            if !ok {
                continue;
            }
            self.add_event(EventType::Snare, v, t);
        }
        for (kind, v, thr, back) in found {
            if kind == Kind::Snare {
                let frame = self.frames - back as u64;
                let before = self.noise_hist[(self.noise_pos + NOISE_HIST
                    - 1
                    - (back + 2).min(NOISE_HIST - 1))
                    % NOISE_HIST];
                self.snare_wait.push((frame, v, before));
                continue;
            }
            let t = self.frame_ms(back as f64);
            if kind == Kind::Kick {
                let shape = self.shape_at(self.frames - back as u64);
                let ok = if self.on_trusted_beat(t) {
                    shape.kick_on_beat()
                } else {
                    // Restore the full off-beat margin (0.22 vs 0.16) and floor
                    // (0.55) so off-beat bass notes never count as kicks.
                    v >= 0.55 && v >= thr + 0.06 && shape.kick()
                };
                if !ok {
                    continue;
                }
            }
            self.add_event(event_type(kind), v, t);
            if kind == Kind::Hat {
                self.hat_rate.v += 1.0 / 3.0;
                self.hat_rate_long.v += 1.0 / 15.0;
            }
        }
        self.hat_rate.push(0.0);
        self.hat_rate_long.push(0.0);
        // Beat tracking at 100 frames per second.
        if self.frames % 2 == 1 {
            self.beat_odf_pair = BeatObs {
                sum: odfs.beat,
                body: odfs.beat_body,
                attack: odfs.beat_attack,
            };
        } else {
            let obs = if silent {
                BeatObs::default()
            } else {
                BeatObs {
                    sum: self.beat_odf_pair.sum.max(odfs.beat),
                    body: self.beat_odf_pair.body.max(odfs.beat_body),
                    attack: self.beat_odf_pair.attack.max(odfs.beat_attack),
                }
            };
            if let Some(b) = self.tracker.push_obs(obs) {
                // 100 fps frame j is 200 fps frames 2j and 2j + 1.
                let f200 = b.frame * 2.0 + 1.0;
                let t = (f200 + 1.0) * HOP as f64 * 1_000.0 / RATE as f64 - DETECT_OFFSET_MS;
                if let Some((pt, pn, pb)) = self.pending_beat.take() {
                    self.finish_beat(pt, pn, pb);
                }
                let pos = self.bar.position(b.number);
                let kind = if pos == 0 && self.bar.confidence > 0.3 {
                    EventType::Downbeat
                } else {
                    EventType::Beat
                };
                if !silent && self.tracker.confidence > 0.05 {
                    self.add_event(kind, self.tracker.confidence, t);
                }
                self.pending_beat = Some((t, b.number, b.backbeat));
                self.last_grid_beat = (b.number, t);
            }
        }
        if self.segment.len() < 400 {
            self.segment
                .push([self.front.bass.chroma, self.front.chroma]);
        }
        for (i, c) in self.front.chroma.iter().enumerate() {
            self.key_chroma[i] += (c - self.key_chroma[i]) * (1.0 / (2.0 * FPS));
        }
        if self.frames.is_multiple_of(100) {
            self.update_key();
        }
        self.spectrum(dt);
        self.section(dt, odfs);
    }

    /// Shape of the energy added around frame `frame` (one frame before to
    /// two after, or as far as known).
    fn shape_at(&self, frame: u64) -> onset::Shape {
        let n = self.recent.len() as u64;
        let mut sum = [0.0f32; 4];
        for f in frame.saturating_sub(1)..=(frame + 2).min(self.frames) {
            let back = self.frames - f;
            if back >= n || f == 0 {
                continue;
            }
            let o = &self.recent[((self.recent_pos as u64 + n - 1 - back) % n) as usize];
            for (s, v) in sum.iter_mut().zip(o.lin) {
                *s += v;
            }
        }
        onset::Shape::of(sum)
    }

    /// True when `t_ms` lies within ±45 ms of the trusted beat grid.
    fn on_trusted_beat(&self, t_ms: f64) -> bool {
        if self.tracker.confidence < 0.35 || self.tracker.bpm <= 1.0 {
            return false;
        }
        let tau_ms = 60_000.0 / self.tracker.bpm as f64;
        let next = self.state().next_beat_ms;
        let phase = (t_ms - next).rem_euclid(tau_ms);
        phase.min(tau_ms - phase) <= 45.0
    }

    /// Bar evidence of the previous beat, now that its surroundings are known.
    fn finish_beat(&mut self, t_ms: f64, number: u32, backbeat: f32) {
        let (mut kick, mut snare) = (0.0f32, 0.0f32);
        for e in &self.history {
            if (e.t_ms - t_ms).abs() <= 35.0 {
                match e.kind {
                    EventType::Kick => kick = kick.max(e.strength),
                    EventType::Snare => snare = snare.max(e.strength),
                    _ => {}
                }
            }
        }
        // Continuous beat-synchronous kick/snare energy from `recent` fills in
        // dense mixes where discrete events may be sparse.
        let beat_frame = ((t_ms + DETECT_OFFSET_MS) * RATE as f64 / (HOP as f64 * 1_000.0))
            .round()
            .max(1.0) as u64;
        let n = self.recent.len() as u64;
        let (mut k_cont, mut s_cont) = (0.0f32, 0.0f32);
        for f in beat_frame.saturating_sub(6)..=(beat_frame + 6).min(self.frames) {
            let back = self.frames.saturating_sub(f);
            if back >= n || f == 0 {
                continue;
            }
            let o = &self.recent[((self.recent_pos as u64 + n - 1 - back) % n) as usize];
            k_cont = k_cont.max(o.kick);
            s_cont = s_cont.max(o.snare);
        }
        kick = kick.max(k_cont * 0.7);
        snare = snare.max(s_cont * 0.7);
        // The harmony of the beat, in the bass register and above it: the
        // median per pitch class over its frames (short drum hits have pitch
        // too), whitened (flat drum noise removed), unit length. A new bass
        // note is the clearest mark of a bar's first beat, a new chord the
        // next clearest; the change is the mean of the two.
        let norm = |c: &[f32; 12]| {
            let mean = c.iter().sum::<f32>() / 12.0;
            let w = c.map(|v| (v - mean).max(0.0));
            let s = w.iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-12);
            w.map(|v| v / s)
        };
        let mut col: Vec<f32> = Vec::with_capacity(self.segment.len());
        let mut change = [0.0f32; 2];
        for which in 0..2 {
            let mut now = [0.0f32; 12];
            if !self.segment.is_empty() {
                for (pc, out) in now.iter_mut().enumerate() {
                    col.clear();
                    col.extend(self.segment.iter().map(|c| c[which][pc]));
                    col.sort_by(f32::total_cmp);
                    *out = col[col.len() / 2];
                }
            }
            let (a, b) = (norm(&self.prev_chroma[which]), norm(&now));
            let cos: f32 = a.iter().zip(&b).map(|(x, y)| x * y).sum();
            change[which] = (1.0 - cos).clamp(0.0, 1.0) * 3.0;
            self.prev_chroma[which] = now;
        }
        self.segment.clear();
        self.bar.observe(
            number,
            kick.min(1.5),
            snare.min(1.5),
            change.map(|c| c.min(1.5)),
            backbeat,
        );
        self.bar_diag = (
            number,
            t_ms,
            [kick, snare, change[0] + change[1], backbeat],
            self.bar.phase,
        );
    }

    fn update_key(&mut self) {
        let mut best = (0usize, false, f32::MIN);
        for shift in 0..12 {
            for (minor, profile) in [(false, &MAJOR), (true, &MINOR)] {
                let r = correlate(&self.key_chroma, profile, shift);
                if r > best.2 {
                    best = (shift, minor, r);
                }
            }
        }
        self.key = (best.0 as u8, best.1, best.2.clamp(0.0, 1.0));
    }

    /// Band levels for a spectrum display: power per band in dB, +3 dB per
    /// octave so pink noise reads flat, the maximum over the datagram period.
    fn spectrum(&mut self, dt: f32) {
        const BIN_HZ: f32 = RATE / frontend::N as f32;
        let mags = &self.front.mags;
        let mut top = -120.0f32;
        for (i, w) in SPECTRUM_EDGES.windows(2).enumerate() {
            let lo = ((w[0] / BIN_HZ).round() as usize).max(1);
            let hi = ((w[1] / BIN_HZ).round() as usize).clamp(lo + 1, mags.len());
            let power: f32 = mags[lo..hi].iter().map(|m| m * m).sum();
            let centre = (w[0] * w[1]).sqrt();
            let db = 10.0 * power.max(1e-12).log10() + 3.0 * (centre / 1_000.0).log2();
            self.spec_db[i] = self.spec_db[i].max(db);
            top = top.max(db);
        }
        // The top follows a louder passage at once and a quieter one at
        // 3 dB/s, so the display uses its range at any volume.
        self.spec_top_db = (self.spec_top_db - 3.0 * dt).max(top).max(SILENT_DB);
    }

    fn section(&mut self, dt: f32, odfs: Odfs) {
        let db = self.loud_db.max(-90.0);
        let short = self.short_db.push(db);
        let long = self.long_db.push(db);
        let low_db = 10.0 * self.front.low_power.max(1e-12).log10();
        let low_s = self.low_short.push(low_db);
        let low_l = self.low_long.push(low_db);
        let high_db = 10.0 * self.front.high_power.max(1e-12).log10();
        let high_s = self.high_short.push(high_db);
        let high_l = self.high_long.push(high_db);
        // A drop: the low end back after at least 2 s away.
        if low_s < low_l - 8.0 {
            self.low_absent_s += dt;
        } else {
            if self.low_absent_s >= 2.0 && low_s > low_l - 3.0 && !self.silent() {
                let t = self.now_ms() - DETECT_OFFSET_MS;
                let strength = ((low_s - (low_l - 8.0)) / 10.0).clamp(0.3, 1.0);
                self.add_event(EventType::Drop, strength, t);
            }
            if low_s > low_l - 3.0 {
                self.low_absent_s = 0.0;
            }
        }
        // A build: more hats than usual and rising highs while the low end is away.
        let hats = (self.hat_rate.v / (self.hat_rate_long.v + 0.5) - 1.0).clamp(0.0, 1.0);
        let highs = ((high_s - high_l) / 6.0).clamp(0.0, 1.0);
        let away = if self.low_absent_s > 1.0 { 1.0 } else { 0.4 };
        let target = (0.5 * hats + 0.5 * highs) * away;
        self.build += (target - self.build) * (dt / 1.5);
        let _ = short - long;
        self.levels[0].push(self.front.low_power.sqrt().min(1.0));
        let mid: f32 = self.front.mags[6..85].iter().map(|m| m * m).sum();
        self.levels[1].push(mid.sqrt().min(1.0));
        self.levels[2].push(self.front.high_power.sqrt().min(1.0));
        let (mut num, mut den) = (0.0, 0.0);
        for (k, m) in self.front.mags.iter().enumerate().skip(2) {
            num += k as f32 * m;
            den += m;
        }
        if den > 1e-6 {
            let hz = num / den * RATE / frontend::N as f32;
            self.centroid
                .push(((hz / 100.0).max(1.0).log10() / 2.0).clamp(0.0, 1.0));
        }
        self.perc.push(odfs.flat);
    }

    pub fn state(&self) -> State {
        let now = self.now_ms();
        let tau_ms = 60_000.0 / self.tracker.bpm as f64;
        let ms_per_frame100 = 10.0;
        let next = match self.tracker.next_beat() {
            Some(f) => (f * 2.0 + 2.0) * 5.0 - DETECT_OFFSET_MS,
            None => self
                .pending_beat
                .map(|(t, _, _)| t + tau_ms)
                .unwrap_or(now + tau_ms),
        };
        let _ = ms_per_frame100;
        let next_number = self.tracker.number.wrapping_add(1);
        let energy = ((self.short_db.v - self.long_db.v + 9.0) / 15.0).clamp(0.0, 1.0);
        State {
            now_ms: now,
            silent: self.silent(),
            bpm: self.tracker.bpm,
            beat_confidence: self.tracker.confidence,
            bar_confidence: self.bar.confidence,
            next_beat_ms: next.max(now),
            next_beat_in_bar: self.bar.position(next_number),
            beat_number: next_number as u16,
            loud_db: self.loud_db,
            energy,
            build: self.build,
        }
    }

    /// The LGAU v2 datagram for the current moment (resets the band maxima).
    pub fn packet(&mut self, seq: u16) -> [u8; PACKET_LEN] {
        let s = self.state();
        let mut p = [0u8; PACKET_LEN];
        p[0..4].copy_from_slice(MAGIC);
        p[4] = 2;
        let trusted = s.beat_confidence >= 0.35;
        p[5] = u8::from(s.silent)
            | (u8::from(trusted) << 1)
            | (u8::from(s.bar_confidence >= 0.4) << 2);
        p[6..8].copy_from_slice(&seq.to_le_bytes());
        let now = s.now_ms;
        p[8..12].copy_from_slice(&((now as u64 & 0xffff_ffff) as u32).to_le_bytes());
        let bpm = if self.tracker.frames >= 250 {
            (s.bpm * 100.0).round() as u16
        } else {
            0
        };
        p[12..14].copy_from_slice(&bpm.to_le_bytes());
        p[14] = unit(s.beat_confidence);
        p[15] = unit(s.bar_confidence);
        let ahead = (s.next_beat_ms - now).round().clamp(0.0, 65_535.0) as u16;
        p[16..18].copy_from_slice(&ahead.to_le_bytes());
        p[18] = s.next_beat_in_bar;
        p[19] = ((s.loud_db + 90.0) * 2.5).round().clamp(0.0, 255.0) as u8;
        p[20..22].copy_from_slice(&s.beat_number.to_le_bytes());
        for (i, e) in self.events.iter().enumerate().take(4) {
            let o = 24 + i * 6;
            p[o] = e.kind as u8;
            p[o + 1] = unit(e.strength);
            let age = (now - e.t_ms).round().clamp(0.0, 65_535.0) as u16;
            p[o + 2..o + 4].copy_from_slice(&age.to_le_bytes());
            p[o + 4..o + 6].copy_from_slice(&e.id.to_le_bytes());
        }
        p[48] = unit(s.energy);
        p[49] = unit(s.build);
        p[50] = unit(self.levels[0].v * 4.0);
        p[51] = unit(self.levels[1].v * 4.0);
        p[52] = unit(self.levels[2].v * 8.0);
        p[53] = unit(self.centroid.v);
        let (pc, minor, tonal) = self.key;
        p[54] = (pc & 0x0f) | (u8::from(minor) << 4) | (((tonal * 7.0).round() as u8).min(7) << 5);
        p[55] = unit(self.perc.v);
        for i in 0..8 {
            let v = self.band8_scale[i].norm(self.band8_max[i]);
            p[56 + i] = unit(v);
            self.band8_max[i] = 0.0;
        }
        for i in 0..8 {
            let v = (self.spec_db[i] - (self.spec_top_db - SPECTRUM_RANGE_DB)) / SPECTRUM_RANGE_DB;
            p[64 + i] = if s.silent { 0 } else { unit(v) };
            self.spec_db[i] = -120.0;
        }
        p
    }

    /// The terms of the tracker's last confidence update.
    pub fn beat_diag(&self) -> [f32; 12] {
        self.tracker.diag
    }

    /// The factors of the tracker's last confidence update.
    pub fn beat_factors(&self) -> [f32; 12] {
        self.tracker.factors
    }

    pub fn tracker_bpm(&self) -> f32 {
        self.tracker.bpm
    }
}

fn unit(x: f32) -> u8 {
    (x.clamp(0.0, 1.0) * 255.0).round() as u8
}

#[cfg(test)]
mod tests;
