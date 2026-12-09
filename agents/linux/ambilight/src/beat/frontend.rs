//! Short-time spectrum: Hann 1024, hop 240 at 48 kHz (5 ms), magnitudes in
//! log bands (single FFT bins below 400 Hz, three bands per octave above),
//! log-compressed, plus a 12-bin chroma for chords and key.

use realfft::{RealFftPlanner, RealToComplex};
use std::sync::Arc;

pub const RATE: f32 = 48_000.0;
pub const N: usize = 1024;
pub const HOP: usize = 240;
pub const FPS: f32 = RATE / HOP as f32;
const BIN_HZ: f32 = RATE / N as f32;

/// One band: FFT bins `lo..hi` and its centre frequency.
#[derive(Clone, Copy, Debug)]
pub struct Band {
    pub lo: usize,
    pub hi: usize,
    pub hz: f32,
}

pub fn bands() -> Vec<Band> {
    let mut out = Vec::new();
    // Single bins up to 400 Hz (bins 1..=8: 47-375 Hz).
    for k in 1..=8 {
        out.push(Band {
            lo: k,
            hi: k + 1,
            hz: k as f32 * BIN_HZ,
        });
    }
    // Then three per octave from the next bin's edge up to 16 kHz.
    let mut lo_hz = 8.5 * BIN_HZ;
    while lo_hz < 16_000.0 {
        let hi_hz = (lo_hz * 2f32.powf(1.0 / 3.0)).min(16_000.0);
        let lo = (lo_hz / BIN_HZ).round() as usize;
        let hi = ((hi_hz / BIN_HZ).round() as usize).max(lo + 1);
        out.push(Band {
            lo,
            hi,
            hz: (lo_hz * hi_hz).sqrt(),
        });
        lo_hz = hi_hz;
        if hi_hz >= 16_000.0 {
            break;
        }
    }
    out
}

/// Decimation of the bass analysis (48 kHz to 3 kHz).
const BASS_DECIMATE: usize = 16;
/// Its window (341 ms: 2.9 Hz per bin, a semitone from about 55 Hz up).
const BASS_N: usize = 1024;
/// Input samples between two bass spectra (20 ms).
const BASS_HOP: usize = 960;

/// One second-order low-pass section (Butterworth pair at 600 Hz).
#[derive(Clone, Copy, Default)]
struct Biquad {
    b: [f32; 3],
    a: [f32; 2],
    z: [f32; 2],
}

impl Biquad {
    fn low_pass(hz: f32, q: f32) -> Self {
        let w = 2.0 * std::f32::consts::PI * hz / RATE;
        let alpha = w.sin() / (2.0 * q);
        let a0 = 1.0 + alpha;
        let c = w.cos();
        Self {
            b: [(1.0 - c) / 2.0 / a0, (1.0 - c) / a0, (1.0 - c) / 2.0 / a0],
            a: [-2.0 * c / a0, (1.0 - alpha) / a0],
            z: [0.0; 2],
        }
    }
    fn push(&mut self, x: f32) -> f32 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y
    }
}

/// Pitch classes of the bass register (55-330 Hz), from a long window on
/// the decimated signal: the short main window cannot tell bass notes apart.
pub struct Bass {
    filters: [Biquad; 2],
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    ring: Vec<f32>,
    pos: usize,
    count: usize,
    input: Vec<f32>,
    spectrum: Vec<realfft::num_complex::Complex<f32>>,
    scratch: Vec<realfft::num_complex::Complex<f32>>,
    bin: Vec<i8>,
    /// Power per pitch class of the newest bass spectrum.
    pub chroma: [f32; 12],
}

impl Default for Bass {
    fn default() -> Self {
        Self::new()
    }
}

impl Bass {
    pub fn new() -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(BASS_N);
        let bin_hz = RATE / BASS_DECIMATE as f32 / BASS_N as f32;
        let bin = (0..=BASS_N / 2)
            .map(|k| {
                let f = k as f32 * bin_hz;
                if !(55.0..=330.0).contains(&f) {
                    return -1;
                }
                let midi = 69.0 + 12.0 * (f / 440.0).log2();
                (midi.round() as i32).rem_euclid(12) as i8
            })
            .collect();
        Self {
            // A fourth-order Butterworth low-pass as two sections.
            filters: [
                Biquad::low_pass(600.0, 0.541),
                Biquad::low_pass(600.0, 1.307),
            ],
            spectrum: fft.make_output_vec(),
            scratch: fft.make_scratch_vec(),
            fft,
            window: (0..BASS_N)
                .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / BASS_N as f32).cos())
                .collect(),
            ring: vec![0.0; BASS_N],
            pos: 0,
            count: 0,
            input: vec![0.0; BASS_N],
            bin,
            chroma: [0.0; 12],
        }
    }

    /// Adds one 48 kHz sample.
    pub fn push(&mut self, x: f32) {
        let y = self.filters[0].push(x);
        let y = self.filters[1].push(y);
        self.count += 1;
        if self.count.is_multiple_of(BASS_DECIMATE) {
            self.ring[self.pos] = y;
            self.pos = (self.pos + 1) % BASS_N;
        }
        if self.count.is_multiple_of(BASS_HOP) {
            self.compute();
        }
    }

    fn compute(&mut self) {
        for i in 0..BASS_N {
            self.input[i] = self.ring[(self.pos + i) % BASS_N] * self.window[i];
        }
        self.fft
            .process_with_scratch(&mut self.input, &mut self.spectrum, &mut self.scratch)
            .ok();
        self.chroma = [0.0; 12];
        for (c, &pc) in self.spectrum.iter().zip(&self.bin) {
            if let Ok(pc) = usize::try_from(pc) {
                self.chroma[pc] += c.norm_sqr();
            }
        }
    }
}

pub struct Frontend {
    fft: Arc<dyn RealToComplex<f32>>,
    window: Vec<f32>,
    ring: Vec<f32>,
    pos: usize,
    filled: usize,
    since_hop: usize,
    input: Vec<f32>,
    spectrum: Vec<realfft::num_complex::Complex<f32>>,
    scratch: Vec<realfft::num_complex::Complex<f32>>,
    pub bands: Vec<Band>,
    /// Per frame: log magnitude per band, linear magnitude per bin.
    pub log_bands: Vec<f32>,
    pub mags: Vec<f32>,
    /// Chroma of this frame (power per pitch class, 200 Hz-5 kHz).
    pub chroma: [f32; 12],
    pub bass: Bass,
    /// Frame energy (mean square of the newest hop, mono).
    pub energy: f32,
    /// Energy in 30-150 Hz and over 5 kHz (from the spectrum, relative).
    pub low_power: f32,
    pub high_power: f32,
    chroma_bin: Vec<i8>,
    hop_acc: f32,
}

impl Default for Frontend {
    fn default() -> Self {
        Self::new()
    }
}

impl Frontend {
    pub fn new() -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(N);
        let spectrum = fft.make_output_vec();
        let scratch = fft.make_scratch_vec();
        let window = (0..N)
            .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / N as f32).cos())
            .collect();
        let bands = bands();
        let chroma_bin = (0..=N / 2)
            .map(|k| {
                let f = k as f32 * BIN_HZ;
                if !(200.0..=5_000.0).contains(&f) {
                    return -1;
                }
                let midi = 69.0 + 12.0 * (f / 440.0).log2();
                (midi.round() as i32).rem_euclid(12) as i8
            })
            .collect();
        Self {
            fft,
            window,
            ring: vec![0.0; N],
            pos: 0,
            filled: 0,
            since_hop: 0,
            input: vec![0.0; N],
            spectrum,
            scratch,
            log_bands: vec![0.0; bands.len()],
            mags: vec![0.0; N / 2 + 1],
            bands,
            chroma: [0.0; 12],
            bass: Bass::new(),
            energy: 0.0,
            low_power: 0.0,
            high_power: 0.0,
            chroma_bin,
            hop_acc: 0.0,
        }
    }

    /// Adds one mono sample; true when a new frame was computed.
    pub fn push(&mut self, x: f32) -> bool {
        let x = if x.is_finite() { x } else { 0.0 };
        self.bass.push(x);
        self.ring[self.pos] = x;
        self.pos = (self.pos + 1) % N;
        self.filled = (self.filled + 1).min(N);
        self.hop_acc += x * x;
        self.since_hop += 1;
        if self.since_hop < HOP {
            return false;
        }
        self.since_hop = 0;
        self.energy = self.hop_acc / HOP as f32;
        self.hop_acc = 0.0;
        self.compute();
        true
    }

    fn compute(&mut self) {
        for i in 0..N {
            self.input[i] = self.ring[(self.pos + i) % N] * self.window[i];
        }
        self.fft
            .process_with_scratch(&mut self.input, &mut self.spectrum, &mut self.scratch)
            .ok();
        // A full-scale sine gives a magnitude of about 1.
        let scale = 4.0 / N as f32;
        for (m, c) in self.mags.iter_mut().zip(&self.spectrum) {
            *m = c.norm() * scale;
        }
        for (out, b) in self.log_bands.iter_mut().zip(&self.bands) {
            let sum: f32 = self.mags[b.lo..b.hi.min(self.mags.len())].iter().sum();
            *out = (1.0 + 1_000.0 * sum).ln();
        }
        self.chroma = [0.0; 12];
        let (mut low, mut high) = (0.0, 0.0);
        for (k, m) in self.mags.iter().enumerate() {
            let p = m * m;
            if let Ok(pc) = usize::try_from(self.chroma_bin[k]) {
                self.chroma[pc] += p;
            }
            let f = k as f32 * BIN_HZ;
            if (30.0..150.0).contains(&f) {
                low += p;
            } else if f >= 5_000.0 {
                high += p;
            }
        }
        self.low_power = low;
        self.high_power = high;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bands_cover_the_range_in_order() {
        let b = bands();
        assert!(b.len() > 20 && b.len() < 34, "{}", b.len());
        for w in b.windows(2) {
            assert!(w[0].hi <= w[1].lo + 1 && w[0].hz < w[1].hz);
        }
        assert!(b.last().unwrap().hz < 16_500.0);
    }

    #[test]
    fn a_sine_lands_in_its_band() {
        let mut f = Frontend::new();
        for i in 0..4_800 {
            f.push(0.5 * (2.0 * std::f32::consts::PI * 1_000.0 * i as f32 / RATE).sin());
        }
        let (i, _) = f
            .log_bands
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap();
        let hz = f.bands[i].hz;
        assert!((800.0..1_300.0).contains(&hz), "{hz}");
    }
}
