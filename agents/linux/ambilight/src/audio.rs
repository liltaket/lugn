//! Music features for light: what Lugn needs to make lamps react to the music,
//! computed on the PC from the audio it plays (`lugn-audio`).
//!
//! Mono samples (48 kHz) go through three band filters (biquads, RBJ cookbook):
//! bass 35-150 Hz, mid 250-2000 Hz, high above 3 kHz, and the full band. Every
//! hop (5 ms) gives each band's energy in dB. Per band:
//!
//! - **level** 0..1: the energy within `RANGE_DB` under a slowly falling peak
//!   (automatic gain: the same music at another volume gives the same levels);
//! - **onset** 0..1: a rise of the hop's energy over its own recent average
//!   (`SLOW_S`) by more than an adaptive threshold (1.5 x the mean positive rise
//!   of the last seconds, at least `MIN_RISE_DB`), taken at the hop where the
//!   rise peaks, at most once per `REFRACTORY_S`. A kick drum is a bass onset.
//!
//! Silence (full band under `SILENT_DB` for half a second) is flagged, so Lugn
//! can tell "nothing playing" from "nothing arriving". Only these numbers leave
//! the PC, 24 bytes per datagram (see [`Packet`]); no audio is kept or sent.

/// Sample rate the analysis expects.
pub const RATE: f32 = 48_000.0;
/// Samples per hop (5 ms).
pub const HOP: usize = 240;
/// Levels span this far under the peak.
pub const RANGE_DB: f32 = 30.0;
/// The peak falls this fast (dB per second) when the music gets quieter.
pub const PEAK_FALL_DB_S: f32 = 0.6;
/// Average an onset must rise above.
pub const SLOW_S: f32 = 0.25;
pub const MIN_RISE_DB: f32 = 4.0;
pub const REFRACTORY_S: f32 = 0.1;
/// Full band under this (dBFS) for `SILENT_HOLD_S` counts as silence.
pub const SILENT_DB: f32 = -62.0;
pub const SILENT_HOLD_S: f32 = 0.5;

/// A second-order IIR section (transposed direct form II).
#[derive(Clone, Copy, Debug, Default)]
pub struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    fn new(b: [f64; 3], a: [f64; 3]) -> Biquad {
        let a0 = a[0];
        Biquad {
            b0: (b[0] / a0) as f32,
            b1: (b[1] / a0) as f32,
            b2: (b[2] / a0) as f32,
            a1: (a[1] / a0) as f32,
            a2: (a[2] / a0) as f32,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn lowpass(f: f32, q: f32) -> Biquad {
        let w = 2.0 * std::f64::consts::PI * f64::from(f) / f64::from(RATE);
        let (s, c) = w.sin_cos();
        let alpha = s / (2.0 * f64::from(q));
        Biquad::new(
            [(1.0 - c) / 2.0, 1.0 - c, (1.0 - c) / 2.0],
            [1.0 + alpha, -2.0 * c, 1.0 - alpha],
        )
    }

    pub fn highpass(f: f32, q: f32) -> Biquad {
        let w = 2.0 * std::f64::consts::PI * f64::from(f) / f64::from(RATE);
        let (s, c) = w.sin_cos();
        let alpha = s / (2.0 * f64::from(q));
        Biquad::new(
            [(1.0 + c) / 2.0, -(1.0 + c), (1.0 + c) / 2.0],
            [1.0 + alpha, -2.0 * c, 1.0 - alpha],
        )
    }

    #[inline]
    pub fn run(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// Butterworth Q for a 4th-order cascade (two sections).
const Q4: [f32; 2] = [0.5412, 1.3066];

/// A band: a chain of sections and its running statistics.
#[derive(Clone, Debug)]
struct Band {
    chain: Vec<Biquad>,
    acc: f32,
    peak_db: f32,
    slow_db: f32,
    mean_rise: f32,
    last_rise: f32,
    since_onset: f32,
    level: f32,
    onset: f32,
}

impl Band {
    fn new(chain: Vec<Biquad>) -> Band {
        Band {
            chain,
            acc: 0.0,
            peak_db: -60.0,
            slow_db: -90.0,
            mean_rise: MIN_RISE_DB / 1.5,
            last_rise: 0.0,
            since_onset: 1.0,
            level: 0.0,
            onset: 0.0,
        }
    }

    #[inline]
    fn push(&mut self, x: f32) {
        let mut y = x;
        for s in &mut self.chain {
            y = s.run(y);
        }
        self.acc += y * y;
    }

    /// Ends a hop of `n` samples lasting `dt` seconds. The band's peak never
    /// sits under `min_peak_db` (the full band's peak less the band's usual
    /// share), so a band the music hardly uses does not turn its own leakage
    /// into a full level.
    fn hop(&mut self, n: usize, dt: f32, min_peak_db: f32) {
        let ms = self.acc / n as f32;
        self.acc = 0.0;
        let db = 10.0 * (ms + 1e-12).log10();
        // Peak: jumps up, falls slowly; never further than 40 dB over the signal.
        if db > self.peak_db {
            self.peak_db = db;
        } else {
            self.peak_db = (self.peak_db - PEAK_FALL_DB_S * dt)
                .min(db + 40.0)
                .max(-90.0);
        }
        let peak = self.peak_db.max(min_peak_db);
        self.level = ((db - (peak - RANGE_DB)) / RANGE_DB).clamp(0.0, 1.0);
        // Onset: rise over the recent average, picked at its peak.
        let rise = db - self.slow_db;
        let threshold = (1.5 * self.mean_rise).max(MIN_RISE_DB);
        self.since_onset += dt;
        self.onset = 0.0;
        // The previous hop was the top of a rise that crossed the threshold.
        if self.last_rise > threshold
            && rise <= self.last_rise
            && self.since_onset >= REFRACTORY_S
            && self.level > 0.05
        {
            self.onset = ((self.last_rise - threshold) / 12.0 + 0.25).clamp(0.0, 1.0);
            self.since_onset = 0.0;
        }
        self.last_rise = rise;
        let a = 1.0 - (-dt / SLOW_S).exp();
        self.slow_db += (db - self.slow_db) * a;
        // Mean of the positive rises over about 3 s.
        let b = 1.0 - (-dt / 3.0f32).exp();
        self.mean_rise += (rise.max(0.0) - self.mean_rise) * b;
    }
}

/// The analysis state.
#[derive(Clone, Debug)]
pub struct Analyser {
    bands: [Band; 3],
    full_acc: f32,
    in_hop: usize,
    loud_db: f32,
    full_peak_db: f32,
    quiet_s: f32,
    pub hops: u64,
}

/// How far under the full band's peak each band's own peak may fall (dB):
/// music carries most of its energy in the bass, less in the mids and little
/// in the highs.
const BAND_SHARE_DB: [f32; 3] = [6.0, 9.0, 18.0];

/// The features of one hop.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Features {
    /// Bass, mid, high levels 0..1.
    pub level: [f32; 3],
    /// Onset strengths 0..1 (0 = none in this hop).
    pub onset: [f32; 3],
    /// Full band, dBFS.
    pub loud_db: f32,
    pub silent: bool,
}

impl Default for Analyser {
    fn default() -> Self {
        Self::new()
    }
}

impl Analyser {
    pub fn new() -> Analyser {
        let bass = vec![
            Biquad::highpass(35.0, 0.707),
            Biquad::lowpass(150.0, Q4[0]),
            Biquad::lowpass(150.0, Q4[1]),
        ];
        let mid = vec![
            Biquad::highpass(250.0, 0.707),
            Biquad::lowpass(2_000.0, 0.707),
        ];
        let high = vec![
            Biquad::highpass(3_000.0, Q4[0]),
            Biquad::highpass(3_000.0, Q4[1]),
        ];
        Analyser {
            bands: [Band::new(bass), Band::new(mid), Band::new(high)],
            full_acc: 0.0,
            in_hop: 0,
            loud_db: -120.0,
            full_peak_db: -90.0,
            // Silent until something is heard: a stream opening on a quiet
            // output must not start a lamp's beat for half a second.
            quiet_s: SILENT_HOLD_S,
            hops: 0,
        }
    }

    /// Feeds mono samples; calls `on_hop` with the features of every finished hop.
    pub fn feed(&mut self, samples: &[f32], mut on_hop: impl FnMut(&Features)) {
        for &x in samples {
            let x = if x.is_finite() { x } else { 0.0 };
            for b in &mut self.bands {
                b.push(x);
            }
            self.full_acc += x * x;
            self.in_hop += 1;
            if self.in_hop == HOP {
                let f = self.end_hop();
                on_hop(&f);
            }
        }
    }

    fn end_hop(&mut self) -> Features {
        let dt = HOP as f32 / RATE;
        let ms = self.full_acc / HOP as f32;
        self.full_acc = 0.0;
        self.in_hop = 0;
        self.hops += 1;
        self.loud_db = 10.0 * (ms + 1e-12).log10();
        self.full_peak_db = if self.loud_db > self.full_peak_db {
            self.loud_db
        } else {
            (self.full_peak_db - PEAK_FALL_DB_S * dt)
                .min(self.loud_db + 40.0)
                .max(-90.0)
        };
        for (b, share) in self.bands.iter_mut().zip(BAND_SHARE_DB) {
            b.hop(HOP, dt, self.full_peak_db - share);
        }
        if self.loud_db < SILENT_DB {
            self.quiet_s += dt;
        } else {
            self.quiet_s = 0.0;
        }
        let silent = self.quiet_s >= SILENT_HOLD_S;
        Features {
            level: [
                self.bands[0].level,
                self.bands[1].level,
                self.bands[2].level,
            ],
            onset: if silent {
                [0.0; 3]
            } else {
                [
                    self.bands[0].onset,
                    self.bands[1].onset,
                    self.bands[2].onset,
                ]
            },
            loud_db: self.loud_db,
            silent,
        }
    }
}

/// The datagram to Lugn (little endian, 24 bytes):
///
/// | Byte  | Field                                                    |
/// | ----- | -------------------------------------------------------- |
/// | 0..4  | `LGAU`                                                   |
/// | 4     | version 1                                                |
/// | 5     | flags: bit 0 silent, bits 1-3 bass/mid/high onset        |
/// | 6..8  | sequence (u16, wraps)                                    |
/// | 8..12 | sender time, ms (u32, wraps)                             |
/// | 12-14 | bass, mid, high level (0..255)                           |
/// | 15    | loudness: (dBFS + 90) x 2.5, clamped                     |
/// | 16-18 | bass, mid, high onset strength (0..255)                  |
/// | 19    | hop length in 0.1 ms (50 = 5 ms)                         |
/// | 20-24 | reserved, 0                                              |
pub struct Packet;

impl Packet {
    pub const LEN: usize = 24;
    pub const MAGIC: &'static [u8; 4] = b"LGAU";

    pub fn encode(f: &Features, seq: u16, t_ms: u32) -> [u8; Packet::LEN] {
        let mut p = [0u8; Packet::LEN];
        p[..4].copy_from_slice(Packet::MAGIC);
        p[4] = 1;
        let mut flags = u8::from(f.silent);
        for (i, o) in f.onset.iter().enumerate() {
            if *o > 0.0 {
                flags |= 1 << (i + 1);
            }
        }
        p[5] = flags;
        p[6..8].copy_from_slice(&seq.to_le_bytes());
        p[8..12].copy_from_slice(&t_ms.to_le_bytes());
        let b = |x: f32| (x.clamp(0.0, 1.0) * 255.0).round() as u8;
        p[12] = b(f.level[0]);
        p[13] = b(f.level[1]);
        p[14] = b(f.level[2]);
        p[15] = ((f.loud_db + 90.0) * 2.5).clamp(0.0, 255.0).round() as u8;
        p[16] = b(f.onset[0]);
        p[17] = b(f.onset[1]);
        p[18] = b(f.onset[2]);
        p[19] = (HOP as f32 / RATE * 10_000.0).round() as u8;
        p
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(f: f32, amp: f32, secs: f32) -> Vec<f32> {
        let n = (secs * RATE) as usize;
        (0..n)
            .map(|i| amp * (2.0 * std::f32::consts::PI * f * i as f32 / RATE).sin())
            .collect()
    }

    fn run(samples: &[f32]) -> Vec<Features> {
        let mut a = Analyser::new();
        let mut out = Vec::new();
        a.feed(samples, |f| out.push(*f));
        out
    }

    #[test]
    fn bands_separate_low_and_high_tones() {
        let low = run(&sine(60.0, 0.5, 2.0));
        let high = run(&sine(6_000.0, 0.5, 2.0));
        let l = low.last().unwrap();
        let h = high.last().unwrap();
        assert!(l.level[0] > 0.9 && l.level[2] < 0.1, "{l:?}");
        assert!(h.level[2] > 0.9 && h.level[0] < 0.1, "{h:?}");
    }

    #[test]
    fn a_kick_every_half_second_is_a_bass_onset_each_time() {
        // 120 BPM: a 55 Hz burst (80 ms, decaying) every 500 ms over quiet hiss.
        let secs = 6.0;
        let n = (secs * RATE) as usize;
        let mut seed = 1u32;
        let s: Vec<f32> = (0..n)
            .map(|i| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let noise = ((seed >> 9) as f32 / 8_388_608.0 - 1.0) * 0.01;
                let t = i as f32 / RATE;
                let ph = t % 0.5;
                let kick = if ph < 0.08 {
                    0.8 * (-ph / 0.03).exp() * (2.0 * std::f32::consts::PI * 55.0 * t).sin()
                } else {
                    0.0
                };
                kick + noise
            })
            .collect();
        let f = run(&s);
        let onsets: Vec<f32> = f
            .iter()
            .enumerate()
            .filter(|(_, x)| x.onset[0] > 0.0)
            .map(|(i, _)| i as f32 * HOP as f32 / RATE)
            .collect();
        // After a second of warm-up, one onset per kick, within 25 ms of it.
        let late: Vec<f32> = onsets.iter().copied().filter(|t| *t > 1.0).collect();
        assert_eq!(late.len(), 10, "{onsets:?}");
        for t in late {
            let off = t % 0.5;
            assert!(off < 0.025, "onset {off} s after the kick");
        }
    }

    #[test]
    fn steady_tone_has_no_onsets_and_level_is_volume_independent() {
        let loud = run(&sine(80.0, 0.5, 3.0));
        let soft = run(&sine(80.0, 0.05, 3.0));
        assert!(loud.iter().skip(200).all(|f| f.onset[0] == 0.0));
        let (a, b) = (loud.last().unwrap().level[0], soft.last().unwrap().level[0]);
        assert!((a - b).abs() < 0.05, "{a} vs {b}");
    }

    #[test]
    fn silence_is_flagged_from_the_start_and_half_a_second_after_sound() {
        // A stream that opens quiet is silent at once.
        let f = run(&vec![0.0; (RATE * 0.2) as usize]);
        assert!(f.iter().all(|x| x.silent));
        // Sound ends silence at once; it returns half a second after the sound.
        let mut s = sine(80.0, 0.3, 0.5);
        s.extend(vec![0.0; (RATE * 1.0) as usize]);
        let f = run(&s);
        let hop_s = HOP as f32 / RATE;
        assert!(!f[(0.1 / hop_s) as usize].silent);
        assert!(!f[(0.8 / hop_s) as usize].silent);
        assert!(f.last().unwrap().silent);
    }

    #[test]
    fn packet_layout() {
        let f = Features {
            level: [1.0, 0.5, 0.0],
            onset: [0.8, 0.0, 0.0],
            loud_db: -20.0,
            silent: false,
        };
        let p = Packet::encode(&f, 513, 70_000);
        assert_eq!(&p[..4], b"LGAU");
        assert_eq!(p[4], 1);
        assert_eq!(p[5], 0b0010);
        assert_eq!(u16::from_le_bytes([p[6], p[7]]), 513);
        assert_eq!(u32::from_le_bytes([p[8], p[9], p[10], p[11]]), 70_000);
        assert_eq!(&p[12..15], &[255, 128, 0]);
        assert_eq!(p[15], 175);
        assert_eq!(p[16], 204);
        assert_eq!(p[19], 50);
    }
}
