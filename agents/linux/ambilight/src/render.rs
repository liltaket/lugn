//! Output side: per-LED samples (left to right) -> filtered -> graded -> wall
//! solver on the physical LED positions -> calibration -> packet (flipped to the
//! wire order only here). Runs at the output rate, independent of capture.

use crate::analyse::Measurement;
use crate::color::{
    C3, FW_GAMMA8, clip_hue, lin_to_oklab, luminance, max3, mix, oklab_to_lin, oklab_to_lin_gamut,
    smoothstep,
};
use crate::config::{Params, Profile, Proto, Quality};
use crate::geometry::{Sampler, layout_for};
use crate::temporal::{Dark, Temporal};
use crate::wall::Wall;
use std::time::Instant;

/// Seconds the firmware keeps the last frame without a new one (byte 1).
pub const STREAM_TIMEOUT: u8 = 2;
/// An unchanged frame is still repeated this often (lost datagrams, keep-alive).
pub const RESEND_S: f64 = 0.4;

/// Per-stage time of the last `render`, microseconds.
#[derive(Clone, Copy, Debug, Default)]
pub struct StageTimes {
    pub temporal: f32,
    pub grade: f32,
    pub solve: f32,
    pub encode: f32,
}

pub struct Renderer {
    pub params: Params,
    pub profile: Profile,
    pub leds: usize,
    /// `--flip` on the command line (combined with the profile's flip).
    pub flip: bool,
    pub temporal: Temporal,
    pub dark: Dark,
    /// Measurement bins to one sample per LED.
    pub sampler: Sampler,
    samples: Vec<C3>,
    wall: Option<Wall>,
    graded: Vec<C3>,
    boosted: Vec<C3>,
    targets: Vec<C3>,
    solved: Vec<C3>,
    /// Final linear LED levels (0..1 = wire 0..255), after calibration and dark
    /// fade, left to right as mounted (the packet is in wire order).
    pub out: Vec<C3>,
    wire: Vec<C3>,
    pub packet: Vec<u8>,
    enc: Encoder,
    pub times: StageTimes,
}

impl Renderer {
    pub fn new(params: Params, profile: Profile, leds: usize, flip: bool) -> Renderer {
        Renderer {
            params,
            profile,
            leds,
            flip,
            temporal: Temporal::default(),
            dark: Dark::default(),
            sampler: Sampler::default(),
            samples: Vec::with_capacity(leds),
            wall: None,
            graded: Vec::new(),
            boosted: Vec::new(),
            targets: vec![[0.0; 3]; leds],
            solved: vec![[0.0; 3]; leds],
            out: vec![[0.0; 3]; leds],
            wire: vec![[0.0; 3]; leds],
            packet: Vec::with_capacity(2 + 6 * leds),
            enc: Encoder::default(),
            times: StageTimes::default(),
        }
    }

    /// A new capture as one linear colour per LED, left to right.
    pub fn observe(&mut self, t: f64, samples: &[C3]) {
        self.temporal.observe(t, samples, &self.params);
    }

    /// A new capture as screen bins: sampled per LED with the profile's geometry.
    pub fn observe_measurement(&mut self, m: &Measurement) {
        let mut samples = std::mem::take(&mut self.samples);
        self.sampler
            .sample(m, &self.profile, self.leds, &mut samples);
        self.temporal.observe(m.t, &samples, &self.params);
        self.samples = samples;
    }

    /// The packet's LED order is right to left.
    pub fn flipped(&self) -> bool {
        self.flip != self.profile.flip
    }

    /// Advances to `t` and builds the frame in `out` and `packet`.
    pub fn render(&mut self, t: f64, dt: f32) {
        let t0 = Instant::now();
        self.temporal.step(t, dt, &self.params);
        let max_l = self.temporal.y2.iter().map(|c| c[0]).fold(0.0, f32::max);
        self.dark.update(t, dt, max_l, &self.params);
        let t1 = Instant::now();
        self.grade();
        self.map_to_leds();
        let t2 = Instant::now();
        let p = &self.params;
        let full = p.quality == Quality::Full
            && self.profile.psf_width >= 0.2
            && !p.solid
            && self.targets.len() == self.leds;
        if full {
            let layout = layout_for(&self.profile, self.leds);
            let sigma = self.profile.psf_width.min(crate::config::PSF_MAX) * layout.pitch;
            let (lambda, mu) = (p.solver_lambda, p.solver_smooth);
            if !self
                .wall
                .as_ref()
                .is_some_and(|w| w.same(&layout.x_mm, sigma, lambda, mu))
            {
                self.wall = Some(Wall::new(&layout.x_mm, sigma, lambda, mu));
            }
            let wall = self.wall.as_mut().expect("just built");
            wall.solve(
                &self.targets,
                p.solver_iters,
                p.chroma_preserve,
                self.profile.chroma_boost,
                &mut self.solved,
            );
        } else {
            self.solved.copy_from_slice(&self.targets);
        }
        let t3 = Instant::now();
        self.calibrate();
        self.wire.clear();
        if self.flipped() {
            self.wire.extend(self.out.iter().rev());
        } else {
            self.wire.extend_from_slice(&self.out);
        }
        self.enc.encode(
            &self.wire,
            self.params.proto,
            self.params.hyst8,
            self.params.dither_floor,
            &mut self.packet,
        );
        let t4 = Instant::now();
        let us = |a: Instant, b: Instant| b.duration_since(a).as_secs_f32() * 1e6;
        self.times = StageTimes {
            temporal: us(t0, t1),
            grade: us(t1, t2),
            solve: us(t2, t3),
            encode: us(t3, t4),
        };
    }

    /// Lightness curve (black level), local contrast, saturation, vibrance and
    /// pastel dimming; to linear; local boost.
    fn grade(&mut self) {
        let p = &self.params;
        let prof = &self.profile;
        let z = &self.temporal.y2;
        let n = z.len();
        self.graded.resize(n, [0.0; 3]);
        // Gentle: the profile value is a quarter as strong as it reads, so an old
        // 0.2 no longer crushes shadows.
        let lb = prof.black_level * 0.25;
        let knee = 0.03f32;
        let curve = |l: f32| -> f32 {
            let x = l - lb;
            let y = if x <= -knee {
                0.0
            } else if x >= knee {
                x
            } else {
                (x + knee) * (x + knee) / (4.0 * knee)
            };
            y / (1.0 - lb).max(0.05)
        };
        let sat = p.sat * if prof.bypass { 1.0 } else { prof.saturation };
        for i in 0..n {
            let l = curve(z[i][0]);
            let neighbours = {
                let a = curve(z[i.saturating_sub(1)][0]);
                let b = curve(z[(i + 1).min(n - 1)][0]);
                0.5 * (a + b)
            };
            let mut l2 = (l + p.contrast * (l - neighbours)).clamp(0.0, 1.0);
            let c = z[i][1].hypot(z[i][2]);
            // Saturation only where there is colour; grey stays grey.
            let mut f = 1.0 + (sat - 1.0) * smoothstep(0.01, 0.05, c);
            // Pale and light (haze, pastel sky): more chroma and a little less
            // light, so the wall shows the tint instead of white. True grey and
            // white (chroma under 0.008) are left alone.
            let tinted = smoothstep(0.008, 0.03, c);
            if p.vibrance > 0.0 {
                f *= 1.0
                    + p.vibrance
                        * tinted
                        * (1.0 - smoothstep(0.06, 0.14, c))
                        * smoothstep(0.45, 0.70, z[i][0]);
            }
            if p.pastel_dim > 0.0 {
                l2 -= p.pastel_dim
                    * tinted
                    * (1.0 - smoothstep(0.05, 0.14, c * f))
                    * (l2 - 0.55).max(0.0);
            }
            // Keep the colour's saturation when its lightness moved.
            let k = if z[i][0] > 1e-4 { l2 / z[i][0] } else { 0.0 };
            let ok = [l2, z[i][1] * f * k.min(4.0), z[i][2] * f * k.min(4.0)];
            self.graded[i] = clip_hue(oklab_to_lin_gamut(ok));
        }
        if p.spread < 1.0 && n > 0 {
            let mean = mean_of(&self.graded);
            for g in &mut self.graded {
                *g = mix(mean, *g, p.spread);
            }
        }
        if prof.local_boost > 1.0 && !prof.bypass && !p.solid && n > 0 {
            local_boost(&mut self.graded, &mut self.boosted, prof.local_boost);
        }
    }

    /// Graded samples are already one per LED; `solid` puts all at their mean.
    fn map_to_leds(&mut self) {
        let n = self.leds;
        self.targets.resize(n, [0.0; 3]);
        if self.graded.len() != n {
            self.targets.iter_mut().for_each(|t| *t = [0.0; 3]);
            return;
        }
        if self.params.solid {
            let mean = mean_of(&self.graded);
            self.targets.iter_mut().for_each(|t| *t = mean);
            return;
        }
        self.targets.copy_from_slice(&self.graded);
    }

    /// LED mixing matrix, white point, gain, per-channel transfer, brightness cap,
    /// dark fade.
    fn calibrate(&mut self) {
        let prof = &self.profile;
        let cap = self.params.max_bright / 100.0 * self.dark.env;
        let last = self.out.len().saturating_sub(1).max(1) as f32;
        for (i, (o, x)) in self.out.iter_mut().zip(&self.solved).enumerate() {
            let mut c = *x;
            if !prof.bypass {
                let m = &prof.matrix;
                c = [
                    m[0][0] * c[0] + m[0][1] * c[1] + m[0][2] * c[2],
                    m[1][0] * c[0] + m[1][1] * c[1] + m[1][2] * c[2],
                    m[2][0] * c[0] + m[2][1] * c[1] + m[2][2] * c[2],
                ];
                for k in 0..3 {
                    c[k] *= prof.white[k] * prof.gain;
                }
                c = clip_hue(c);
                for k in 0..3 {
                    if prof.transfer[k] != 1.0 {
                        c[k] = c[k].powf(prof.transfer[k]);
                    }
                }
            } else {
                c = clip_hue(c);
            }
            // 0 at the left end, 1 at the right end.
            let side = i as f32 / last;
            let level = match prof.balance {
                _ if prof.bypass => cap,
                b if b >= 0.0 => cap * (1.0 - b * (1.0 - side)),
                b => cap * (1.0 + b * side),
            };
            *o = [c[0] * level, c[1] * level, c[2] * level];
        }
    }

    /// Mean colour after filtering, as sRGB 0..255 (for the stock-firmware path).
    pub fn mean_srgb(&self) -> C3 {
        let m = mean_of(&self.out);
        m.map(|v| crate::color::linear_to_srgb(v) * 255.0)
    }

    /// The filtered samples as linear colours (for the stock-firmware zones path).
    pub fn zone_linear(&self) -> Vec<C3> {
        self.temporal.y2.iter().map(|c| oklab_to_lin(*c)).collect()
    }
}

/// The wall mixes the whole bar together, so each LED is pushed away from the
/// bar's mean colour (`boost` times its distance, in Oklab), but only along its own
/// hue: its lightness moves (within what half to double its light allows) and its
/// chroma may grow up to sqrt(`boost`) times, while its saturation never drops, so
/// no LED turns towards white or towards another hue. Then the whole bar is scaled
/// so its mean luminance - what the blurred wall shows - stays as it was (a scale
/// turns no hue). Black stays black, grey stays grey.
pub fn local_boost(graded: &mut [C3], scratch: &mut Vec<C3>, boost: f32) {
    let mean = mean_of(graded);
    let mo = lin_to_oklab(mean);
    scratch.clear();
    for own in graded.iter() {
        scratch.push(boost_one(*own, mo, boost));
    }
    let after = mean_of(scratch);
    let k = if luminance(after) > 1e-9 {
        luminance(mean) / luminance(after)
    } else {
        1.0
    };
    for (g, b) in graded.iter_mut().zip(scratch.iter()) {
        *g = clip_hue(b.map(|v| v * k));
    }
}

fn boost_one(own: C3, mo: C3, boost: f32) -> C3 {
    if max3(own) <= 1e-6 {
        return own;
    }
    let o = lin_to_oklab(own);
    // Oklab lightness is about the cube root of light: half to double the light.
    let l = (mo[0] + boost * (o[0] - mo[0])).clamp(0.7937 * o[0], (1.26 * o[0] + 0.02).min(1.0));
    let c = o[1].hypot(o[2]);
    let (a, b) = if c > 1e-4 {
        let u = [o[1] / c, o[2] / c];
        let pushed = [
            mo[1] + boost * (o[1] - mo[1]),
            mo[2] + boost * (o[2] - mo[2]),
        ];
        // Saturation (chroma per lightness) never drops, and chroma grows at
        // most sqrt(boost) times beyond what the lightness change brings.
        let s = l / o[0];
        let lo = c * s;
        let along = (pushed[0] * u[0] + pushed[1] * u[1]).clamp(lo, lo.max(boost.sqrt() * c));
        (u[0] * along, u[1] * along)
    } else {
        (o[1], o[2])
    };
    clip_hue(oklab_to_lin_gamut([l, a, b]))
}

fn mean_of(c: &[C3]) -> C3 {
    let n = c.len().max(1) as f32;
    let mut m = [0f32; 3];
    for x in c {
        m[0] += x[0];
        m[1] += x[1];
        m[2] += x[2];
    }
    [m[0] / n, m[1] / n, m[2] / n]
}

/// Turns linear LED levels into a DRGB/DRGB16 packet, with hysteresis so a level
/// that sits between two output steps does not toggle between them.
#[derive(Default, Clone)]
pub struct Encoder {
    bytes: Vec<u8>,
    lit16: Vec<bool>,
}

impl Encoder {
    pub fn encode(&mut self, lin: &[C3], proto: Proto, hyst8: f32, floor: f32, out: &mut Vec<u8>) {
        let n = lin.len() * 3;
        out.clear();
        match proto {
            Proto::Drgb8 => {
                self.bytes.resize(n, 0);
                out.extend_from_slice(&[2, STREAM_TIMEOUT]);
                for (k, v) in lin.iter().flatten().enumerate() {
                    let b = pick_byte(v * 255.0, self.bytes[k], hyst8);
                    self.bytes[k] = b;
                    out.push(b);
                }
            }
            Proto::Drgb16 => {
                self.lit16.resize(n, false);
                out.extend_from_slice(&[0x20, STREAM_TIMEOUT]);
                for (k, v) in lin.iter().flatten().enumerate() {
                    let wire = v * 255.0;
                    // Under the floor the firmware would dither between 0 and 1,
                    // which flickers visibly at that level.
                    let lit = if self.lit16[k] {
                        wire >= floor * 0.5
                    } else {
                        wire >= floor
                    };
                    self.lit16[k] = lit;
                    let x = if lit {
                        (v.clamp(0.0, 1.0) * 65535.0).round() as u16
                    } else {
                        0
                    };
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
    }
}

/// The DRGB byte for wanted wire level `w` (0..255 linear), given the byte sent
/// last time. Changes only when `w` is clearly closer to another output step.
pub fn pick_byte(w: f32, last: u8, hyst: f32) -> u8 {
    let w = w.clamp(0.0, 255.0);
    // First byte whose wire value reaches w, and the step below it.
    let hi = FW_GAMMA8.partition_point(|&x| f32::from(x) < w).min(255);
    let lo_val = if hi > 0 { FW_GAMMA8[hi - 1] } else { 0 };
    let lo = FW_GAMMA8.partition_point(|&x| x < lo_val);
    let best = if hi == 0 || f32::from(FW_GAMMA8[hi]) - w <= w - f32::from(lo_val) {
        hi
    } else {
        lo
    };
    // Smallest byte with that wire value (stable choice).
    let best = FW_GAMMA8.partition_point(|&x| x < FW_GAMMA8[best]) as u8;
    let cur = f32::from(FW_GAMMA8[usize::from(last)]);
    let new = f32::from(FW_GAMMA8[usize::from(best)]);
    if new == cur {
        return last;
    }
    if (w - cur).abs() > 0.5 * (new - cur).abs() + hyst {
        best
    } else {
        last
    }
}

/// Decides when a frame goes out: changed frames at once, unchanged ones every
/// `RESEND_S` so the firmware's stream timeout never fires while we run.
#[derive(Default)]
pub struct Sender {
    last: Vec<u8>,
    at: Option<f64>,
    pub skipped: u32,
}

impl Sender {
    pub fn due(&mut self, t: f64, packet: &[u8]) -> bool {
        let fresh = self.last.as_slice() != packet;
        if fresh || self.at.is_none_or(|a| t - a >= RESEND_S) {
            self.last.clear();
            self.last.extend_from_slice(packet);
            self.at = Some(t);
            true
        } else {
            self.skipped += 1;
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_choice_hits_the_wire_level_and_holds_between_steps() {
        // Wire 1 is byte 18..26; wire 0.4 rounds to 0.
        assert_eq!(pick_byte(0.4, 0, 0.3), 0);
        assert_eq!(FW_GAMMA8[usize::from(pick_byte(1.0, 0, 0.3))], 1);
        // From wire 1, a level of 1.6 is not far enough to switch to 2 ...
        let b1 = pick_byte(1.0, 0, 0.3);
        assert_eq!(pick_byte(1.6, b1, 0.3), b1);
        // ... 1.9 is.
        assert_eq!(FW_GAMMA8[usize::from(pick_byte(1.9, b1, 0.3))], 2);
        // Full scale lands on the firmware cap.
        assert_eq!(FW_GAMMA8[usize::from(pick_byte(255.0, 0, 0.3))], 230);
        // No hysteresis: nearest step.
        for w in [3.2f32, 57.0, 100.4, 199.0] {
            let b = pick_byte(w, 0, 0.0);
            let got = f32::from(FW_GAMMA8[usize::from(b)]);
            let best = FW_GAMMA8
                .iter()
                .map(|&x| (f32::from(x) - w).abs())
                .fold(f32::MAX, f32::min);
            assert!((got - w).abs() <= best + 1e-6, "{w} -> {got}");
        }
    }

    #[test]
    fn drgb16_packet_layout() {
        let mut e = Encoder::default();
        let mut pkt = Vec::new();
        e.encode(&[[1.0, 0.5, 0.0]], Proto::Drgb16, 0.3, 0.3, &mut pkt);
        assert_eq!(pkt[0], 0x20);
        assert_eq!(pkt[1], STREAM_TIMEOUT);
        assert_eq!(u16::from_le_bytes([pkt[2], pkt[3]]), 65535);
        assert_eq!(u16::from_le_bytes([pkt[4], pkt[5]]), 32768);
        assert_eq!(u16::from_le_bytes([pkt[6], pkt[7]]), 0);
        assert_eq!(pkt.len(), 8);
        // A level under the floor is 0, with hysteresis on the way down.
        let level = |e: &mut Encoder, wire: f32, pkt: &mut Vec<u8>| {
            e.encode(&[[wire / 255.0, 0.0, 0.0]], Proto::Drgb16, 0.3, 0.3, pkt);
            u16::from_le_bytes([pkt[2], pkt[3]])
        };
        assert_eq!(level(&mut e, 0.1, &mut pkt), 0);
        assert_eq!(level(&mut e, 0.2, &mut pkt), 0);
        assert!(level(&mut e, 0.35, &mut pkt) > 0);
        assert!(level(&mut e, 0.2, &mut pkt) > 0);
        assert_eq!(level(&mut e, 0.1, &mut pkt), 0);
    }

    #[test]
    fn sender_resends_unchanged_frames_slowly() {
        let mut s = Sender::default();
        assert!(s.due(0.0, &[2, 2, 1]));
        assert!(!s.due(0.1, &[2, 2, 1]));
        assert!(s.due(0.2, &[2, 2, 9]));
        assert!(!s.due(0.5, &[2, 2, 9]));
        assert!(s.due(0.61, &[2, 2, 9]));
    }

    #[test]
    fn white_in_gives_white_out_and_the_profile_applies() {
        let p = Params {
            attack_ms: 0.0,
            slow_ms: 0.0,
            smooth_ms: 0.0,
            release_ms: 0.0,
            ..Params::default()
        };
        let mut r = Renderer::new(p, Profile::default(), 40, false);
        let zones = vec![[1.0, 1.0, 1.0]; 40];
        for k in 0..5 {
            r.observe(k as f64 * 0.016, &zones);
            r.render(k as f64 * 0.016, 0.016);
        }
        assert!(
            r.out
                .iter()
                .all(|c| c.iter().all(|v| (v - 1.0).abs() < 0.02)),
            "{:?}",
            r.out[0]
        );
        r.profile.white = [1.0, 0.5, 0.25];
        r.render(0.1, 0.016);
        assert!((r.out[5][1] - 0.5).abs() < 0.02 && (r.out[5][2] - 0.25).abs() < 0.02);
        r.profile.bypass = true;
        r.render(0.12, 0.016);
        assert!((r.out[5][1] - 1.0).abs() < 0.02);
    }

    #[test]
    fn local_boost_parts_the_sides_and_balance_dims_one_end() {
        let p = Params {
            attack_ms: 0.0,
            slow_ms: 0.0,
            smooth_ms: 0.0,
            release_ms: 0.0,
            contrast: 0.0,
            ..Params::default()
        };
        let prof = Profile {
            psf_width: 0.0,
            ..Profile::default()
        };
        let mut r = Renderer::new(p, prof, 40, false);
        // Reddish on the left, bluish on the right, black in the last two zones.
        let samples: Vec<C3> = (0..40)
            .map(|i| match i {
                0..=18 => [0.4, 0.1, 0.2],
                19..=37 => [0.2, 0.1, 0.4],
                _ => [0.0; 3],
            })
            .collect();
        for k in 0..5 {
            r.observe(k as f64 * 0.016, &samples);
            r.render(k as f64 * 0.016, 0.016);
        }
        let plain = r.out.clone();
        r.profile.local_boost = 1.8;
        r.render(0.1, 0.016);
        // Both sides more colourful, each in its own hue; black stays black.
        for i in [5, 30] {
            let (a, b) = (lin_to_oklab(plain[i]), lin_to_oklab(r.out[i]));
            assert!(chroma(b) > 1.03 * chroma(a), "LED {i}: {a:?} -> {b:?}");
            assert!(hue_diff(a, b) < 1.0, "LED {i}: {a:?} -> {b:?}");
        }
        assert!(r.out[39].iter().all(|v| *v < 1e-5), "black stays black");

        r.profile.local_boost = 1.0;
        r.profile.balance = 0.25;
        r.render(0.12, 0.016);
        assert!((r.out[0][0] - 0.75 * plain[0][0]).abs() < 0.01);
        assert!((r.out[37][2] - plain[37][2] * (1.0 - 0.25 * 2.0 / 39.0)).abs() < 0.01);
    }

    fn chroma(c: C3) -> f32 {
        c[1].hypot(c[2])
    }

    fn hue_diff(a: C3, b: C3) -> f32 {
        let d = (b[2].atan2(b[1]) - a[2].atan2(a[1]))
            .to_degrees()
            .rem_euclid(360.0);
        d.min(360.0 - d)
    }

    #[test]
    fn local_boost_never_turns_a_pale_led_white_and_keeps_the_mean() {
        // A pale blue LED next to a saturated blue bar: pushing it away from the
        // mean per channel made it warm white (1, 1, 0.92).
        let mut g = vec![[0.30, 0.60, 0.90]; 40];
        g[20] = [0.85, 0.90, 0.91];
        g[30] = [0.0; 3];
        g[35] = [0.4, 0.4, 0.4];
        let before = g.clone();
        let mean = mean_of(&g);
        local_boost(&mut g, &mut Vec::new(), 1.7);
        let (a, b) = (lin_to_oklab(before[20]), lin_to_oklab(g[20]));
        assert!(hue_diff(a, b) < 1.0, "{:?} -> {:?}", before[20], g[20]);
        assert!(
            chroma(b) / b[0] >= chroma(a) / a[0] - 1e-4,
            "{:?} -> {:?}",
            before[20],
            g[20]
        );
        assert!(g[20][2] > g[20][0], "still blue, not warm: {:?}", g[20]);
        assert_eq!(g[30], [0.0; 3], "black stays black");
        assert!(
            chroma(lin_to_oklab(g[35])) < 1e-3,
            "grey stays grey: {:?}",
            g[35]
        );
        let after = mean_of(&g);
        assert!((luminance(after) - luminance(mean)).abs() < 0.01 * luminance(mean));
        assert!(crate::color::dist(lin_to_oklab(after), lin_to_oklab(mean)) < 0.02);
    }

    /// Steady output (no time filter) for one sample per LED.
    fn steady(p: Params, samples: &[C3]) -> Vec<C3> {
        let p = Params {
            attack_ms: 0.0,
            release_ms: 0.0,
            slow_ms: 0.0,
            smooth_ms: 0.0,
            contrast: 0.0,
            ..p
        };
        let prof = Profile {
            psf_width: 0.0,
            ..Profile::default()
        };
        let mut r = Renderer::new(p, prof, samples.len(), false);
        for k in 0..5 {
            r.observe(f64::from(k) * 0.016, samples);
            r.render(f64::from(k) * 0.016, 0.016);
        }
        r.out
    }

    #[test]
    fn pale_light_colours_gain_chroma_and_lose_light_but_grey_and_white_do_not() {
        let plain = Params {
            vibrance: 0.0,
            pastel_dim: 0.0,
            ..Params::default()
        };
        // A pale sky (Oklab L ~0.87, chroma ~0.04).
        let sky = vec![[0.55, 0.65, 0.80]; 40];
        let (a, b) = (
            lin_to_oklab(steady(plain.clone(), &sky)[10]),
            lin_to_oklab(steady(Params::default(), &sky)[10]),
        );
        assert!(chroma(b) > 1.3 * chroma(a), "{a:?} -> {b:?}");
        assert!(b[0] < a[0] - 0.02, "{a:?} -> {b:?}");
        assert!(hue_diff(a, b) < 2.0, "{a:?} -> {b:?}");
        // Saturated colours are not touched.
        let red = vec![[0.8, 0.05, 0.02]; 40];
        assert_eq!(steady(plain.clone(), &red), steady(Params::default(), &red));
        // White, grey and black come out exactly as without the rule.
        for c in [[1.0; 3], [0.9; 3], [0.2; 3], [0.01; 3], [0.0; 3]] {
            let z = vec![c; 40];
            assert_eq!(
                steady(plain.clone(), &z),
                steady(Params::default(), &z),
                "{c:?}"
            );
        }
        assert!(
            steady(Params::default(), &[[0.0; 3]; 40])
                .iter()
                .all(|c| c.iter().all(|v| *v < 1e-5))
        );
    }

    #[test]
    fn flip_reverses_only_the_wire_order() {
        let p = Params {
            attack_ms: 0.0,
            slow_ms: 0.0,
            smooth_ms: 0.0,
            contrast: 0.0,
            proto: Proto::Drgb16,
            ..Params::default()
        };
        let prof = Profile {
            psf_width: 0.0,
            flip: false,
            ..Profile::default()
        };
        let mut r = Renderer::new(p, prof, 40, false);
        let samples: Vec<C3> = (0..40)
            .map(|i| {
                if i < 20 {
                    [0.8, 0.0, 0.0]
                } else {
                    [0.0, 0.0, 0.8]
                }
            })
            .collect();
        for k in 0..5 {
            r.observe(k as f64 * 0.016, &samples);
            r.render(k as f64 * 0.016, 0.016);
        }
        let red = |pkt: &[u8], led: usize| u16::from_le_bytes([pkt[2 + 6 * led], pkt[3 + 6 * led]]);
        assert!(r.out[0][0] > 0.5 && r.out[39][2] > 0.5);
        assert!(red(&r.packet, 0) > 30000 && red(&r.packet, 39) < 2000);
        r.profile.flip = true;
        r.render(0.1, 0.016);
        assert!(r.out[0][0] > 0.5, "out stays left to right");
        assert!(red(&r.packet, 0) < 2000 && red(&r.packet, 39) > 30000);
    }
}
