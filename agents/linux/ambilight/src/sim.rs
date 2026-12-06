//! Deterministic offline simulation: a synthetic screen (any area of it can be
//! rendered, like a capture) goes through a pipeline (the new one or the
//! prototype's), the packets through a model of the firmware, and flicker metrics
//! are computed on the light the LEDs would show. The default sim screen is
//! 1280x360 with the real screen's size in mm, so all positions in mm hold.
//!
//! The firmware model: DRGB bytes pass the firmware's gamma table (`FW_GAMMA8`),
//! DRGB16 is taken as exact linear duty (its temporal dithering assumed perfect),
//! and the last frame is held until the stream timeout, then the rear goes to its
//! solid colour (`fallback`, black unless a solid colour was set before).

use crate::analyse::{Eye, ProbeClock, Strip};
use crate::color::{C3, FW_GAMMA8, dist, lin_to_oklab, srgb_to_linear};
use crate::config::{Params, Profile};
use crate::deep::Deep;
use crate::legacy::{LegacyLoop, SAMPLE_ROWS};
use crate::probe::{PicBox, Probe};
use crate::render::{Renderer, Sender};

pub const LEDS: usize = 40;
pub const STRIP_ROWS: usize = 8;
pub const HZ: f64 = 60.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Scene {
    /// A still, colourful picture.
    Static,
    /// The same with strong film grain (new noise every frame).
    Grain,
    /// A dim picture with grain: 8-bit quantisation at low light.
    DarkGrain,
    /// A near-black picture with small bright text blocks blinking on and off.
    DarkText,
    /// Brightness rising slowly and evenly (no reversals expected).
    Gradient,
    /// Three different pictures with hard cuts at 2.5 s and 5 s.
    Cuts,
    /// Fade to black, black, fade back in.
    Fade,
    /// 16:9 picture centred in 32:9 with black pillars, dark with wandering highlights.
    Letterbox,
    /// A still picture with two-frame white flashes at 3 s and 5 s.
    Flash,
    /// Grey level oscillating slowly around the prototype's dark threshold.
    Threshold,
    /// Mid grey with small colour noise (hue is pure noise here).
    LowSat,
    /// One third of the picture turns from dark blue to bright orange at 2.5 s and
    /// back at 5 s (a change, but not a scene cut).
    Partial,
    /// 16:9 film in the middle of the 32:9 screen: dark blue sky, a blue and a
    /// purple object side by side, from 3 % to 20 % of the height (not touching
    /// the top edge).
    BluePurple,
    /// 16:9 film, dark room, a flickering fire at the left / middle / right.
    FireLeft,
    FireCentre,
    FireRight,
    /// A 2.39:1 film with its black bars baked into a 16:9 video, centred on 32:9.
    Letterbox239,
    /// A browser window: grey tab/address bar along the top, a white page and a
    /// dark sidebar (all static) and a playing video at 6..43.5 % x 10..85 %.
    Browser,
    /// A 16:9 film that switches to the full 32:9 width at 4 s.
    Widen,
    /// Full width: the top quarter is black on the left and a lit sky on the right;
    /// a flickering fire at 25 % and one at 75 % of the width, 34-50 % down.
    LowFire,
    /// Full width, near black: a warm light at the middle that sinks from the top
    /// edge to 55 % of the height between 1 and 7 s.
    Sinking,
}

pub const ALL: [Scene; 21] = [
    Scene::Static,
    Scene::Grain,
    Scene::DarkGrain,
    Scene::DarkText,
    Scene::Gradient,
    Scene::Cuts,
    Scene::Fade,
    Scene::Letterbox,
    Scene::Flash,
    Scene::Threshold,
    Scene::LowSat,
    Scene::Partial,
    Scene::BluePurple,
    Scene::FireLeft,
    Scene::FireCentre,
    Scene::FireRight,
    Scene::Letterbox239,
    Scene::Browser,
    Scene::Widen,
    Scene::LowFire,
    Scene::Sinking,
];

/// The 16:9 picture centred on the 32:9 screen, in screen fractions.
const PIC169: (f32, f32) = (0.25, 0.75);

fn hash(a: u64) -> u64 {
    let mut z = a.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Uniform noise in -amp..=amp.
fn noise(seed: u64, amp: i32) -> i32 {
    if amp == 0 {
        return 0;
    }
    (hash(seed) % (2 * amp as u64 + 1)) as i32 - amp
}

fn hsv(h: f32, s: f32, v: f32) -> [f32; 3] {
    let i = (h * 6.0).floor();
    let f = h * 6.0 - i;
    let (p, q, t) = (v * (1.0 - s), v * (1.0 - f * s), v * (1.0 - (1.0 - f) * s));
    match (i as i32).rem_euclid(6) {
        0 => [v, t, p],
        1 => [q, v, p],
        2 => [p, v, t],
        3 => [p, q, v],
        4 => [t, p, v],
        _ => [v, p, q],
    }
}

fn picture(u: f32, kind: u8) -> [f32; 3] {
    match kind {
        // Warm/cool: orange sky into blue.
        0 => hsv(0.08 + 0.5 * u, 0.75, 0.55 + 0.25 * (u * 7.0).sin().abs()),
        // Green into purple.
        1 => hsv(0.33 + 0.45 * u, 0.6, 0.45),
        // White with a red block.
        2 => {
            if (0.4..0.6).contains(&u) {
                [0.9, 0.1, 0.1]
            } else {
                [0.85, 0.85, 0.85]
            }
        }
        // Rainbow-ish static.
        _ => hsv(u, 0.7, 0.6 + 0.2 * (u * 13.0).cos()),
    }
}

impl Scene {
    pub fn name(self) -> &'static str {
        match self {
            Scene::Static => "static",
            Scene::Grain => "grain",
            Scene::DarkGrain => "dark_grain",
            Scene::DarkText => "dark_text",
            Scene::Gradient => "gradient",
            Scene::Cuts => "cuts",
            Scene::Fade => "fade",
            Scene::Letterbox => "letterbox",
            Scene::Flash => "flash",
            Scene::Threshold => "threshold",
            Scene::LowSat => "lowsat",
            Scene::Partial => "partial",
            Scene::BluePurple => "blue_purple",
            Scene::FireLeft => "fire_left",
            Scene::FireCentre => "fire_centre",
            Scene::FireRight => "fire_right",
            Scene::Letterbox239 => "letterbox239",
            Scene::Browser => "browser",
            Scene::Widen => "widen",
            Scene::LowFire => "low_fire",
            Scene::Sinking => "sinking",
        }
    }

    pub fn by_name(name: &str) -> Option<Scene> {
        ALL.iter().copied().find(|s| s.name() == name)
    }

    pub fn duration(self) -> f64 {
        match self {
            Scene::Letterbox | Scene::Threshold => 12.0,
            Scene::Browser => 26.0,
            Scene::Widen => 7.0,
            Scene::LowFire => 6.0,
            _ => 8.0,
        }
    }

    /// Windows in which the input is steady (apart from noise): the output should
    /// be steady too.
    pub fn steady(self) -> Vec<(f64, f64)> {
        match self {
            Scene::Static | Scene::Grain | Scene::LowSat => vec![(1.5, 8.0)],
            Scene::DarkGrain | Scene::DarkText => vec![(2.5, 8.0)],
            Scene::Cuts => vec![(1.5, 2.5), (4.0, 5.0), (6.5, 8.0)],
            Scene::Letterbox => vec![(4.0, 12.0)],
            Scene::Flash => vec![(1.5, 2.95), (4.0, 4.95), (6.0, 8.0)],
            Scene::Fade => vec![(3.0, 5.0)],
            Scene::BluePurple | Scene::Letterbox239 => vec![(2.0, 8.0)],
            _ => vec![],
        }
    }

    /// Hard input changes and the time by which the output should have settled.
    pub fn cuts(self) -> Vec<(f64, f64)> {
        match self {
            Scene::Cuts => vec![(2.5, 4.0), (5.0, 6.5)],
            Scene::Partial => vec![(2.5, 4.5), (5.0, 7.5)],
            _ => vec![],
        }
    }

    /// Windows in which the input moves monotonically (no output reversals).
    pub fn monotonic(self) -> Vec<(f64, f64)> {
        match self {
            Scene::Gradient => vec![(0.5, 8.0)],
            Scene::Fade => vec![(1.1, 2.5), (5.1, 6.4)],
            // Only falls once the light has left the top band.
            Scene::Sinking => vec![(2.5, 8.0)],
            _ => vec![],
        }
    }

    /// sRGB colour (0..1 floats before noise) of screen pixel (`x`, `y`) of `w` x `h`.
    fn base(self, x: usize, w: usize, y: usize, h: usize, t: f64) -> [f32; 3] {
        let u = x as f32 / w as f32;
        let v = y as f32 / h as f32;
        let tf = t as f32;
        // Position inside the centred 16:9 picture (None in the pillars).
        let in169 = || {
            let (a, b) = PIC169;
            (a..b).contains(&u).then(|| (u - a) / (b - a))
        };
        match self {
            Scene::Static | Scene::Grain | Scene::Flash => {
                let flash = self == Scene::Flash
                    && ((3.0..3.034).contains(&t) || (5.0..5.034).contains(&t));
                if flash { [1.0; 3] } else { picture(u, 3) }
            }
            Scene::DarkGrain => {
                let k = 0.6 + 0.4 * u;
                [22.0 / 255.0 * k, 18.0 / 255.0 * k, 16.0 / 255.0]
            }
            Scene::DarkText => {
                // Ten text blocks, 24 px wide (at 5120), rows 2..6, each on or off
                // for 250 ms at random.
                let slot = (t / 0.25) as u64;
                let block = (u * 5120.0 / 24.0) as u64;
                let lit = (2..6).contains(&y)
                    && hash(block).is_multiple_of(21)
                    && hash(block * 1000 + slot).is_multiple_of(2);
                if lit {
                    [0.86, 0.86, 0.86]
                } else {
                    [8.0 / 255.0, 8.0 / 255.0, 10.0 / 255.0]
                }
            }
            Scene::Gradient => {
                let v = 0.15 + 0.7 * (tf / 8.0);
                hsv(0.1 + 0.6 * u, 0.6, v)
            }
            Scene::Cuts => picture(
                u,
                if t < 2.5 {
                    0
                } else if t < 5.0 {
                    1
                } else {
                    2
                },
            ),
            Scene::Fade => {
                let k = if t < 1.0 {
                    1.0
                } else if t < 2.5 {
                    1.0 - (tf - 1.0) / 1.5
                } else if t < 5.0 {
                    0.0
                } else if t < 6.5 {
                    (tf - 5.0) / 1.5
                } else {
                    1.0
                };
                picture(u, 0).map(|c| c * k)
            }
            Scene::Letterbox => {
                if !(0.25..0.75).contains(&u) {
                    return [0.0; 3];
                }
                let v = (u - 0.25) * 2.0;
                // Two small highlights jumping every 0.5 s.
                let slot = (t / 0.5) as u64;
                let lit = (0..2).any(|k| {
                    let pos = (hash(slot * 7 + k) % 1000) as f32 / 1000.0;
                    (v - pos).abs() < 0.01
                });
                if lit {
                    [0.7, 0.6, 0.4]
                } else {
                    [12.0 / 255.0, 10.0 / 255.0, 14.0 / 255.0]
                }
            }
            Scene::Threshold => {
                let level = (9.0 + 6.0 * (tf * std::f32::consts::TAU / 4.0).sin()) / 255.0;
                [level; 3]
            }
            Scene::LowSat => [110.0 / 255.0; 3],
            Scene::Partial => {
                if (0.33..0.66).contains(&u) && (2.5..5.0).contains(&t) {
                    [0.95, 0.55, 0.15]
                } else {
                    [0.1, 0.15, 0.35]
                }
            }
            Scene::BluePurple => match in169() {
                None => [0.0; 3],
                Some(q) if (0.03..0.20).contains(&v) && (0.30..0.45).contains(&q) => {
                    [40.0 / 255.0, 60.0 / 255.0, 1.0]
                }
                Some(q) if (0.03..0.20).contains(&v) && (0.50..0.65).contains(&q) => {
                    [150.0 / 255.0, 40.0 / 255.0, 230.0 / 255.0]
                }
                Some(_) => [25.0 / 255.0, 28.0 / 255.0, 48.0 / 255.0],
            },
            Scene::FireLeft | Scene::FireCentre | Scene::FireRight => {
                let Some(q) = in169() else { return [0.0; 3] };
                let at = match self {
                    Scene::FireLeft => 0.15,
                    Scene::FireCentre => 0.5,
                    _ => 0.85,
                };
                let flicker = 0.8 + 0.2 * (tf * 11.0).sin() * (tf * 3.7).cos();
                let d = ((q - at) / 0.06).powi(2) + ((v - 0.15) / 0.12).powi(2);
                if d < 1.0 {
                    let k = flicker * (1.0 - 0.5 * d);
                    [k, 0.45 * k, 0.08 * k]
                } else {
                    [32.0 / 255.0, 24.0 / 255.0, 20.0 / 255.0]
                }
            }
            Scene::Letterbox239 => {
                let Some(q) = in169() else { return [0.0; 3] };
                // 16:9 -> 2.39:1: bars of (1 - 1.778 / 2.39) / 2 = 12.8 % each.
                if !(0.128..0.872).contains(&v) {
                    return [0.0; 3];
                }
                let mut c = picture(q, 0);
                // The top of the film is a red sunset.
                if v < 0.4 {
                    c = [0.85, 0.25, 0.1];
                }
                let k = 0.9 + 0.1 * (tf * 2.0 + q * 9.0).sin();
                c.map(|x| x * k)
            }
            Scene::Widen => {
                if t < 4.0 && in169().is_none() {
                    return [0.0; 3];
                }
                hsv(
                    (u * 0.8 + 0.03 * tf).fract(),
                    0.7,
                    0.5 + 0.2 * (tf * 1.3 + u * 5.0).sin().abs(),
                )
            }
            Scene::LowFire => {
                let flicker = 0.85 + 0.15 * (tf * 11.0).sin() * (tf * 3.7).cos();
                for at in [0.25, 0.75] {
                    let d = ((u - at) / 0.035).powi(2) + ((v - 0.42) / 0.08).powi(2);
                    if d < 1.0 {
                        let k = flicker * (1.0 - 0.4 * d);
                        return [k, 0.45 * k, 0.08 * k];
                    }
                }
                match (v < 0.25, u < 0.5) {
                    (true, true) => [6.0 / 255.0, 6.0 / 255.0, 8.0 / 255.0],
                    (true, false) => [70.0 / 255.0, 100.0 / 255.0, 170.0 / 255.0],
                    _ => [14.0 / 255.0, 12.0 / 255.0, 12.0 / 255.0],
                }
            }
            Scene::Sinking => {
                let c = 0.05 + 0.5 * ((tf - 1.0) / 6.0).clamp(0.0, 1.0);
                if (u - 0.5).abs() < 0.04 && (v - c).abs() < 0.05 {
                    [1.0, 0.6, 0.2]
                } else {
                    [6.0 / 255.0, 6.0 / 255.0, 8.0 / 255.0]
                }
            }
            Scene::Browser => {
                if v < 0.06 {
                    return [60.0 / 255.0, 60.0 / 255.0, 64.0 / 255.0];
                }
                if u > 0.8 {
                    return [40.0 / 255.0, 40.0 / 255.0, 45.0 / 255.0];
                }
                if (0.06..0.435).contains(&u) && (0.10..0.85).contains(&v) {
                    let q = (u - 0.06) / 0.375;
                    return hsv(
                        (q * 0.4 + 0.05 * tf).fract(),
                        0.75,
                        0.55 + 0.3 * (tf * 0.9 + q * 4.0).sin().abs(),
                    );
                }
                [235.0 / 255.0, 235.0 / 255.0, 235.0 / 255.0]
            }
        }
    }

    /// The picture box the probe should find (screen px), for tests.
    pub fn expected_box(self, w: u32, h: u32) -> Option<PicBox> {
        let px = |f: f32, n: u32| (f * n as f32).round() as u32;
        match self {
            Scene::Letterbox
            | Scene::BluePurple
            | Scene::FireLeft
            | Scene::FireCentre
            | Scene::FireRight => Some(PicBox {
                x0: px(PIC169.0, w),
                y0: 0,
                x1: px(PIC169.1, w),
                y1: h,
            }),
            Scene::Letterbox239 => Some(PicBox {
                x0: px(PIC169.0, w),
                y0: px(0.128, h),
                x1: px(PIC169.1, w),
                y1: px(0.872, h),
            }),
            Scene::Browser => Some(PicBox {
                x0: px(0.06, w),
                y0: px(0.10, h),
                x1: px(0.435, w),
                y1: px(0.85, h),
            }),
            _ => None,
        }
    }

    /// Per-pixel noise amplitude (sRGB bytes) and whether it is per block (colour
    /// noise) or per pixel (grain).
    fn noise(self) -> (i32, bool) {
        match self {
            Scene::Grain => (14, false),
            Scene::DarkGrain => (6, false),
            Scene::DarkText => (2, false),
            Scene::Cuts | Scene::Flash | Scene::Partial => (4, false),
            Scene::BluePurple | Scene::Letterbox239 | Scene::Browser | Scene::Widen => (3, false),
            Scene::FireLeft | Scene::FireCentre | Scene::FireRight => (3, false),
            Scene::LowFire | Scene::Sinking => (2, false),
            Scene::Letterbox => (3, false),
            Scene::LowSat => (3, true),
            _ => (0, false),
        }
    }

    /// Writes the BGRX pixels of the screen area `(x0, y0, aw, ah)` of a `w` x `h`
    /// screen at time `t` (like a capture of that area).
    #[allow(clippy::too_many_arguments)]
    pub fn render_area(
        self,
        (x0, y0, aw, ah): (usize, usize, usize, usize),
        w: usize,
        h: usize,
        t: f64,
        frame: u64,
        buf: &mut Vec<u8>,
    ) {
        buf.clear();
        buf.resize(aw * ah * 4, 255);
        let (amp, blocky) = self.noise();
        for ay in 0..ah {
            let y = y0 + ay;
            for ax in 0..aw {
                let x = x0 + ax;
                let c = self.base(x, w, y, h, t);
                let mut px = [0u8; 3];
                for k in 0..3 {
                    let v = (c[k] * 255.0).round() as i32;
                    let n = if amp == 0 || c == [0.0; 3] {
                        0
                    } else if blocky {
                        let block = (x * 5120 / w / 200) as u64;
                        noise(frame * 7919 + block * 31 + k as u64, amp)
                    } else {
                        noise(
                            ((frame * 8 + y as u64) * 8192 + x as u64) * 3 + k as u64,
                            amp,
                        )
                    };
                    px[k] = (v + n).clamp(0, 255) as u8;
                }
                let o = (ay * aw + ax) * 4;
                buf[o] = px[2];
                buf[o + 1] = px[1];
                buf[o + 2] = px[0];
            }
        }
    }
}

/// What the LEDs show (linear, 1 = wire 255) given the packets received.
pub struct Firmware {
    shown: Vec<C3>,
    last_rx: Option<f64>,
    pub fallback: C3,
    pub packets: u32,
    pub max_gap: f64,
}

impl Firmware {
    pub fn new() -> Firmware {
        Firmware {
            shown: vec![[0.0; 3]; LEDS],
            last_rx: None,
            fallback: [0.0; 3],
            packets: 0,
            max_gap: 0.0,
        }
    }

    pub fn receive(&mut self, t: f64, pkt: &[u8]) {
        if let Some(l) = self.last_rx {
            self.max_gap = self.max_gap.max(t - l);
        }
        self.last_rx = Some(t);
        self.packets += 1;
        let body = &pkt[2..];
        match pkt[0] {
            2 => {
                for (i, c) in body.chunks_exact(3).take(LEDS).enumerate() {
                    self.shown[i] =
                        [0, 1, 2].map(|k| f32::from(FW_GAMMA8[usize::from(c[k])]) / 255.0);
                }
            }
            0x20 => {
                for (i, c) in body.chunks_exact(6).take(LEDS).enumerate() {
                    self.shown[i] = [0, 1, 2]
                        .map(|k| f32::from(u16::from_le_bytes([c[2 * k], c[2 * k + 1]])) / 65535.0);
                }
            }
            _ => {}
        }
    }

    pub fn display(&mut self, t: f64) -> &[C3] {
        if let Some(l) = self.last_rx {
            if t - l > f64::from(crate::render::STREAM_TIMEOUT) {
                let fallback = self.fallback;
                self.shown.iter_mut().for_each(|c| *c = fallback);
                self.max_gap = self.max_gap.max(t - l);
            }
        }
        &self.shown
    }
}

impl Default for Firmware {
    fn default() -> Self {
        Firmware::new()
    }
}

/// Light per output tick (`HZ`), per LED.
pub struct Trace {
    pub frames: Vec<Vec<C3>>,
    pub packets: u32,
    pub max_gap: f64,
    pub analyse_us: f64,
    pub render_us: f64,
    pub cuts_detected: u32,
    /// Picture box at the end and the mapping used.
    pub final_box: Option<PicBox>,
    pub mapping: Option<crate::geometry::Mapping>,
    /// Mean microseconds per probe analysis, and probes taken.
    pub probe_us: f64,
    pub probes: u32,
    /// Deep rounds taken and mean microseconds per round's analysis.
    pub deep_rounds: u32,
    pub deep_us: f64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RunOpts {
    /// Width of the synthetic 32:9 screen (height = width * 9 / 32).
    pub width: usize,
    /// Capture at irregular intervals (10-40 ms) while the output stays at 60 Hz.
    pub capture_jitter: bool,
}

pub fn run_new(scene: Scene, params: &Params, profile: &Profile, o: RunOpts) -> Trace {
    let (w, h) = (o.width, o.width * 9 / 32);
    // The sim screen stands for the 5120 x 1440 one: row limits scale with it.
    let params = &Params {
        max_rows: ((params.max_rows as usize * h).div_ceil(1440)).max(8) as u32,
        slice_rows: ((params.slice_rows as usize * h).div_ceil(1440)).max(8) as u32,
        ..params.clone()
    };
    let mut eye = Eye::new(w as u32, h as u32);
    let mut probe = Probe::new(w as u32, h as u32);
    let mut clock = ProbeClock::default();
    let mut evidence = false;
    let mut r = Renderer::new(params.clone(), profile.clone(), LEDS, false);
    let mut sender = Sender::default();
    let mut fw = Firmware::new();
    let mut buf = Vec::new();
    let mut line_bufs: Vec<Vec<u8>> = Vec::new();
    let mut deep = Deep::new();
    let mut deep_bufs: Vec<Vec<u8>> = Vec::new();
    let (mut next_deep, mut deep_us) = (0.0f64, 0.0f64);
    let n = (scene.duration() * HZ) as usize;
    let mut frames = Vec::with_capacity(n);
    let (mut next_cap, mut cap_k) = (0.0f64, 0u64);
    let (mut a_us, mut r_us, mut p_us) = (0.0f64, 0.0f64, 0.0f64);
    let (mut captures, mut probes) = (0u32, 0u32);
    for k in 0..n {
        let t = k as f64 / HZ;
        while next_cap <= t + 1e-9 {
            evidence |= eye.take_evidence();
            if clock.due(next_cap, params, probe.pending(), evidence) {
                let areas = probe.areas();
                line_bufs.resize(areas.len(), Vec::new());
                for (a, b) in areas.iter().zip(line_bufs.iter_mut()) {
                    let a = (a.0 as usize, a.1 as usize, a.2 as usize, a.3 as usize);
                    scene.render_area(a, w, h, next_cap, cap_k, b);
                }
                let strips: Vec<Strip> = areas
                    .iter()
                    .zip(&line_bufs)
                    .map(|(a, b)| Strip {
                        data: b,
                        stride: a.2 as usize * 4,
                        width: a.2 as usize,
                        height: a.3 as usize,
                        x0: a.0 as usize,
                        screen_width: w,
                    })
                    .collect();
                let t0 = std::time::Instant::now();
                let allowed = eye.allowed(profile);
                let pic = probe.update(
                    &strips,
                    next_cap,
                    params.bar_threshold,
                    params.static_s,
                    params.area_shrink_s,
                    allowed,
                );
                p_us += t0.elapsed().as_secs_f64() * 1e6;
                clock.done(next_cap);
                eye.set_picture(pic);
                evidence = false;
                probes += 1;
            }
            // Deep slices at their own rate (a thread of their own in the binary).
            if eye.take_deep_wanted() {
                next_deep = next_cap;
            }
            if let Some(plan) = eye.deep_plan(params, profile) {
                if next_cap + 1e-9 >= next_deep {
                    let areas = deep.next_areas(plan);
                    deep_bufs.resize(areas.len(), Vec::new());
                    for (a, b) in areas.iter().zip(deep_bufs.iter_mut()) {
                        let a = (a.0 as usize, a.1 as usize, a.2 as usize, a.3 as usize);
                        scene.render_area(a, w, h, next_cap, cap_k, b);
                    }
                    let strips: Vec<Strip> = areas
                        .iter()
                        .zip(&deep_bufs)
                        .map(|(a, b)| Strip {
                            data: b,
                            stride: a.2 as usize * 4,
                            width: a.2 as usize,
                            height: a.3 as usize,
                            x0: a.0 as usize,
                            screen_width: w,
                        })
                        .collect();
                    deep.update(&strips, next_cap, params);
                    deep_us += f64::from(deep.us);
                    next_deep = next_cap + 1.0 / f64::from(params.deep_hz);
                }
            }
            let (band, area) = eye.band(params, profile);
            let (ax, ay, aw, ah) = (
                area.0 as usize,
                area.1 as usize,
                area.2 as usize,
                area.3 as usize,
            );
            scene.render_area((ax, ay, aw, ah), w, h, next_cap, cap_k, &mut buf);
            let s = Strip {
                data: &buf,
                stride: aw * 4,
                width: aw,
                height: ah,
                x0: ax,
                screen_width: w,
            };
            r.observe_measurement(eye.measure(
                &s,
                area,
                band,
                next_cap,
                params,
                profile,
                Some(&deep),
            ));
            a_us += f64::from(eye.band_us);
            captures += 1;
            cap_k += 1;
            next_cap += if o.capture_jitter {
                0.010 + (hash(cap_k ^ 0xABCD) % 31) as f64 / 1000.0
            } else {
                1.0 / HZ
            };
        }
        let t0 = std::time::Instant::now();
        r.render(t, if k == 0 { 0.0 } else { (1.0 / HZ) as f32 });
        r_us += t0.elapsed().as_secs_f64() * 1e6;
        if sender.due(t, &r.packet) {
            fw.receive(t, &r.packet);
        }
        // Back to left-to-right order for the metrics and position tests.
        let mut shown = fw.display(t).to_vec();
        if r.flipped() {
            shown.reverse();
        }
        frames.push(shown);
    }
    Trace {
        frames,
        packets: fw.packets,
        max_gap: fw.max_gap,
        analyse_us: a_us / f64::from(captures.max(1)),
        render_us: r_us / n as f64,
        cuts_detected: r.temporal.cuts,
        final_box: eye.m.pic,
        mapping: r.sampler.used,
        probe_us: p_us / f64::from(probes.max(1)),
        probes,
        deep_rounds: deep.round as u32,
        deep_us: deep_us / (deep.round.max(1)) as f64,
    }
}

/// The prototype's loop as the web UI ran it (`--target wled --mode zones --hz 60`).
pub fn run_legacy(scene: Scene, o: RunOpts) -> Trace {
    let w = o.width;
    let mut lp = LegacyLoop::new(LEDS, w as u32);
    let mut fw = Firmware::new();
    let mut buf = Vec::new();
    let n = (scene.duration() * HZ) as usize;
    let mut frames = Vec::with_capacity(n);
    let mut a_us = 0.0;
    for k in 0..n {
        let t = k as f64 / HZ;
        scene.render_area((0, 0, w, STRIP_ROWS), w, w * 9 / 32, t, k as u64, &mut buf);
        let (rx, rw) = (lp.region.0 as usize, lp.region.1 as usize);
        let step = (STRIP_ROWS / SAMPLE_ROWS).max(1);
        let rows: Vec<Vec<u8>> = (0..STRIP_ROWS)
            .step_by(step)
            .take(SAMPLE_ROWS)
            .map(|y| buf[(y * w + rx) * 4..(y * w + rx + rw) * 4].to_vec())
            .collect();
        let t0 = std::time::Instant::now();
        let pkt = lp.step(t, &rows);
        a_us += t0.elapsed().as_secs_f64() * 1e6;
        if let Some(p) = pkt {
            fw.receive(t, &p);
        }
        frames.push(fw.display(t).to_vec());
    }
    Trace {
        frames,
        packets: fw.packets,
        max_gap: fw.max_gap,
        analyse_us: a_us / n as f64,
        render_us: 0.0,
        cuts_detected: 0,
        final_box: None,
        mapping: None,
        probe_us: 0.0,
        probes: 0,
        deep_rounds: 0,
        deep_us: 0.0,
    }
}

/// Flicker metrics of a trace (all on Oklab of the LED light).
#[derive(Clone, Copy, Debug, Default)]
pub struct Metrics {
    /// Mean frame-to-frame change per LED in steady windows (x1000).
    pub jitter: f64,
    /// 99th percentile of that change (x1000).
    pub p99: f64,
    /// Visible steps (change > 0.04) per LED per minute in steady windows.
    pub steps_per_min: f64,
    /// Lightness direction reversals per LED per second (steady and monotonic windows).
    pub reversals: f64,
    /// Lightness reversals per LED per second where the input only rises or falls.
    pub mono_reversals: f64,
    /// Changes between "bar dark" and "bar lit" over the whole run.
    pub on_off: u32,
    /// Worst time to settle after a cut, ms (within 0.03 of the settled value).
    pub follow_ms: f64,
    /// Largest jump of any LED in one frame anywhere (x1000).
    pub max_step: f64,
}

pub fn metrics(scene: Scene, tr: &Trace) -> Metrics {
    let ok: Vec<Vec<C3>> = tr
        .frames
        .iter()
        .map(|f| f.iter().map(|c| lin_to_oklab(*c)).collect())
        .collect();
    let idx = |t: f64| ((t * HZ) as usize).min(ok.len().saturating_sub(1));
    let mut m = Metrics::default();
    let mut changes = Vec::new();
    let mut steps = 0usize;
    let mut steady_frames = 0usize;
    let mut rev = 0usize;
    for (a, b) in scene.steady() {
        for k in idx(a) + 1..=idx(b) {
            steady_frames += 1;
            for i in 0..LEDS {
                let d = dist(ok[k][i], ok[k - 1][i]) as f64;
                changes.push(d);
                if d > 0.04 {
                    steps += 1;
                }
            }
        }
        rev += reversals(&ok, idx(a), idx(b));
    }
    if !changes.is_empty() {
        m.jitter = changes.iter().sum::<f64>() / changes.len() as f64 * 1000.0;
        changes.sort_by(f64::total_cmp);
        m.p99 = changes[(changes.len() * 99 / 100).min(changes.len() - 1)] * 1000.0;
        let minutes = steady_frames as f64 / HZ / 60.0;
        m.steps_per_min = steps as f64 / LEDS as f64 / minutes;
        m.reversals = rev as f64 / LEDS as f64 / (steady_frames as f64 / HZ);
    }
    let mut mono = 0usize;
    let mut mono_frames = 0usize;
    for (a, b) in scene.monotonic() {
        mono += reversals(&ok, idx(a), idx(b));
        mono_frames += idx(b) - idx(a);
    }
    if mono_frames > 0 {
        m.mono_reversals = mono as f64 / LEDS as f64 / (mono_frames as f64 / HZ);
    }
    let dark = |f: &Vec<C3>| f.iter().flatten().all(|v| *v < 0.5 / 255.0);
    m.on_off = tr
        .frames
        .windows(2)
        .filter(|w| dark(&w[0]) != dark(&w[1]))
        .count() as u32;
    for (cut, settle) in scene.cuts() {
        let end = &ok[idx(settle)];
        let from = idx(cut);
        let done = (from..=idx(settle))
            .find(|&k| (k..=idx(settle)).all(|j| (0..LEDS).all(|i| dist(ok[j][i], end[i]) < 0.03)))
            .unwrap_or(idx(settle));
        m.follow_ms = m.follow_ms.max((done - from) as f64 / HZ * 1000.0);
    }
    m.max_step = ok
        .windows(2)
        .flat_map(|w| (0..LEDS).map(move |i| dist(w[0][i], w[1][i]) as f64))
        .fold(0.0, f64::max)
        * 1000.0;
    m
}

/// Direction changes of each LED's lightness between frames `a..=b`, ignoring
/// moves under 0.002.
fn reversals(ok: &[Vec<C3>], a: usize, b: usize) -> usize {
    let mut n = 0;
    for i in 0..LEDS {
        let mut dir = 0i8;
        for k in a + 1..=b {
            let d = ok[k][i][0] - ok[k - 1][i][0];
            if d.abs() < 0.002 {
                continue;
            }
            let s = if d > 0.0 { 1 } else { -1 };
            if dir != 0 && s != dir {
                n += 1;
            }
            dir = s;
        }
    }
    n
}

/// Peak deviation (x1000) of any LED from its pre-flash value during the flashes
/// of `Scene::Flash`, and the time (ms) until it is back within 0.02.
pub fn flash_response(tr: &Trace) -> (f64, f64) {
    let ok: Vec<Vec<C3>> = tr
        .frames
        .iter()
        .map(|f| f.iter().map(|c| lin_to_oklab(*c)).collect())
        .collect();
    let mut peak = 0f64;
    let mut back = 0f64;
    for t in [3.0, 5.0] {
        let k0 = (t * HZ) as usize - 1;
        let before = ok[k0].clone();
        let mut last_off = k0;
        for (k, frame) in ok.iter().enumerate().take(k0 + 60).skip(k0) {
            let d = (0..LEDS)
                .map(|i| dist(frame[i], before[i]) as f64)
                .fold(0.0, f64::max);
            peak = peak.max(d);
            if d > 0.02 {
                last_off = k;
            }
        }
        back = back.max((last_off - k0) as f64 / HZ * 1000.0);
    }
    (peak * 1000.0, back)
}

/// sRGB-to-linear of a byte level, for building expectations in tests.
pub fn lin(byte: u8) -> f32 {
    srgb_to_linear(f32::from(byte) / 255.0)
}

#[cfg(test)]
mod tests {
    //! The thresholds the new pipeline must meet on every synthetic scene, and
    //! the prototype's measured faults they were derived from.
    use super::*;
    use crate::config::Proto;

    const W: usize = 1280;

    fn opts() -> RunOpts {
        RunOpts {
            width: W,
            capture_jitter: false,
        }
    }

    fn new(scene: Scene, proto: Proto) -> (Metrics, Trace) {
        let p = Params {
            proto,
            ..Params::default()
        };
        let tr = run_new(scene, &p, &Profile::default(), opts());
        (metrics(scene, &tr), tr)
    }

    fn old(scene: Scene) -> (Metrics, Trace) {
        // The prototype's faults were measured on a 2560 px strip.
        let tr = run_legacy(
            scene,
            RunOpts {
                width: 2560,
                capture_jitter: false,
            },
        );
        (metrics(scene, &tr), tr)
    }

    #[test]
    fn steady_pictures_give_steady_light() {
        for proto in [Proto::Drgb8, Proto::Drgb16] {
            for scene in [Scene::Static, Scene::Grain, Scene::LowSat, Scene::DarkGrain] {
                let (m, tr) = new(scene, proto);
                assert!(m.jitter < 0.5, "{scene:?} {proto:?} {m:?}");
                assert!(m.steps_per_min < 2.0, "{scene:?} {proto:?} {m:?}");
                assert!(m.reversals < 0.2, "{scene:?} {proto:?} {m:?}");
                assert!(tr.max_gap < 0.5, "{scene:?} stream gap {}", tr.max_gap);
            }
        }
    }

    #[test]
    fn prototype_faults_reproduce() {
        // Grain and colour noise near grey pass straight through (hue wobble).
        assert!(old(Scene::LowSat).0.reversals > 5.0);
        assert!(old(Scene::Grain).0.reversals > 1.0);
        // Sparse text in a dark scene switches the bar on and off.
        assert!(old(Scene::DarkText).0.on_off > 5);
        // A dark film with small highlights: the zones follow the lit extent.
        let (m, _) = old(Scene::Letterbox);
        assert!(m.p99 > 200.0 && m.steps_per_min > 40.0, "{m:?}");
        // On a fade to black the stream stops and the firmware times out.
        assert!(old(Scene::Fade).1.max_gap > 1.0);
        // A two-frame flash blinks the whole bar.
        assert!(flash_response(&old(Scene::Flash).1).0 > 500.0);
    }

    #[test]
    fn dark_scenes_with_sparse_highlights_stay_calm() {
        for proto in [Proto::Drgb8, Proto::Drgb16] {
            let (m, tr) = new(Scene::Letterbox, proto);
            let (o, _) = old(Scene::Letterbox);
            assert!(m.steps_per_min < 15.0 && m.p99 < 60.0, "{proto:?} {m:?}");
            assert!(m.steps_per_min * 5.0 < o.steps_per_min);
            assert_box(Scene::Letterbox, &tr);
            let (m, _) = new(Scene::DarkText, proto);
            assert!(m.steps_per_min < 3.0 && m.on_off <= 2, "{proto:?} {m:?}");
        }
    }

    #[test]
    fn cuts_are_followed_together_and_fast() {
        for proto in [Proto::Drgb8, Proto::Drgb16] {
            let (m, tr) = new(Scene::Cuts, proto);
            assert_eq!(tr.cuts_detected, 2, "{proto:?}");
            assert!(m.follow_ms < 350.0, "{proto:?} {m:?}");
            assert!(m.steps_per_min < 1.0, "{proto:?} {m:?}");
        }
        let mut p = Params::default();
        p.apply_preset("gaming").unwrap();
        let tr = run_new(Scene::Cuts, &p, &Profile::default(), opts());
        assert!(metrics(Scene::Cuts, &tr).follow_ms < 200.0);
        // A change in part of the picture (no cut): attack/release, then rest. The
        // changing third is not taken for a video window.
        let (m, tr) = new(Scene::Partial, Proto::Drgb8);
        assert!(m.follow_ms < 900.0 && m.steps_per_min == 0.0, "{m:?}");
        assert_eq!(
            tr.final_box,
            Some(PicBox::full(W as u32, (W * 9 / 32) as u32))
        );
    }

    #[test]
    fn flashes_fades_and_the_dark_threshold() {
        for proto in [Proto::Drgb8, Proto::Drgb16] {
            let (_, tr) = new(Scene::Flash, proto);
            assert!(flash_response(&tr).0 < 150.0, "{proto:?}");
            let (m, tr) = new(Scene::Fade, proto);
            // Lit -> dark -> lit, once each, and the stream never times out.
            assert_eq!(m.on_off, 3, "{proto:?} {m:?}");
            assert!(m.mono_reversals < 0.1, "{proto:?} {m:?}");
            assert!(tr.max_gap < 0.5);
            let (m, _) = new(Scene::Gradient, proto);
            assert_eq!(m.mono_reversals, 0.0, "{proto:?} {m:?}");
            let (m, _) = new(Scene::Threshold, proto);
            assert!(m.on_off <= 2, "{proto:?} {m:?}");
        }
    }

    #[test]
    fn irregular_capture_does_not_shake_the_output() {
        let p = Params::default();
        for scene in [Scene::Grain, Scene::Letterbox] {
            let tr = run_new(
                scene,
                &p,
                &Profile::default(),
                RunOpts {
                    width: W,
                    capture_jitter: true,
                },
            );
            let m = metrics(scene, &tr);
            assert!(m.jitter < 2.0 && m.steps_per_min < 15.0, "{scene:?} {m:?}");
        }
    }

    /// The detected box is within 2 px of the scene's picture.
    fn assert_box(scene: Scene, tr: &Trace) {
        let want = scene.expected_box(W as u32, (W * 9 / 32) as u32).unwrap();
        let got = tr.final_box.expect("a box");
        let close = |a: u32, b: u32| a.abs_diff(b) <= 2;
        assert!(
            close(got.x0, want.x0)
                && close(got.y0, want.y0)
                && close(got.x1, want.x1)
                && close(got.y1, want.y1),
            "{scene:?}: box {got:?}, picture {want:?}"
        );
    }

    fn oklab_last(tr: &Trace) -> Vec<C3> {
        tr.frames
            .last()
            .unwrap()
            .iter()
            .map(|c| lin_to_oklab(*c))
            .collect()
    }

    fn hue(c: C3) -> f32 {
        c[2].atan2(c[1]).to_degrees()
    }

    #[test]
    fn blue_and_purple_side_by_side_stay_distinct() {
        // With the calibrated profile, an old wide wall spread and shadow cut-off.
        let his = Profile {
            white: [1.03, 0.8, 0.66],
            saturation: 1.32,
            chroma_boost: 0.86,
            psf_width: 20.0f32.min(crate::config::PSF_MAX),
            black_level: 0.2,
            ..Profile::default()
        };
        for prof in [Profile::default(), his] {
            let tr = run_new(Scene::BluePurple, &Params::default(), &prof, opts());
            assert_box(Scene::BluePurple, &tr);
            assert_eq!(tr.mapping, Some(crate::geometry::Mapping::Physical));
            let ok = oklab_last(&tr);
            // Blue at 30..45 % of the 596 mm picture = -119..-30 mm: LEDs 12..17;
            // purple at 50..65 % = 0..+89 mm: LEDs 20..24.
            let (blue, purple) = (ok[15], ok[22]);
            let chroma = |c: C3| c[1].hypot(c[2]);
            assert!(
                chroma(blue) > 0.08 && chroma(purple) > 0.08,
                "{blue:?} {purple:?}"
            );
            let dh = (hue(blue) - hue(purple)).abs();
            assert!(dh > 25.0, "hues {} vs {}", hue(blue), hue(purple));
            // The sky beside them is not dragged into either colour.
            assert!(ok[3][0] < blue[0] && ok[36][0] < purple[0]);
        }
    }

    #[test]
    fn a_fire_lights_the_leds_under_it() {
        for (scene, at) in [
            (Scene::FireLeft, 3.5f32),
            (Scene::FireCentre, 19.5),
            (Scene::FireRight, 35.5),
        ] {
            let tr = run_new(scene, &Params::default(), &Profile::default(), opts());
            assert_box(scene, &tr);
            let ok = oklab_last(&tr);
            let peak = (0..LEDS)
                .max_by(|&a, &b| ok[a][0].total_cmp(&ok[b][0]))
                .unwrap();
            assert!(
                (peak as f32 - at).abs() <= 3.0,
                "{scene:?}: brightest LED {peak}, want ~{at}"
            );
            let far = if at < 20.0 { 39 } else { 0 };
            assert!(
                ok[far][0] < 0.7 * ok[peak][0],
                "{scene:?}: far LED {} vs {}",
                ok[far][0],
                ok[peak][0]
            );
            // Orange, not white.
            assert!(
                hue(ok[peak]) > 30.0 && hue(ok[peak]) < 90.0,
                "{scene:?} hue {}",
                hue(ok[peak])
            );
        }
    }

    /// Box detection off: these test what is read below the top band.
    fn deep_run(scene: Scene, lower_weight: f32) -> Trace {
        let p = Params {
            lower_weight,
            box_auto: false,
            ..Params::default()
        };
        run_new(scene, &p, &Profile::default(), opts())
    }

    #[test]
    fn a_fire_below_a_dark_top_lights_its_leds_and_a_lit_top_keeps_its_colour() {
        let tr = deep_run(Scene::LowFire, 1.0);
        let top_only = deep_run(Scene::LowFire, 0.0);
        assert!(
            tr.deep_rounds >= 50,
            "{} deep rounds in 6 s",
            tr.deep_rounds
        );
        let (ok, base) = (oklab_last(&tr), oklab_last(&top_only));
        // Left: the top is black, the fire 34-50 % down at 25 % of the width (LED
        // ~9.5 when the 32:9 picture is fitted onto the bar). Without the deep
        // slices it is dark there.
        let peak = (0..20)
            .max_by(|&a, &b| ok[a][0].total_cmp(&ok[b][0]))
            .unwrap();
        assert!(
            (peak as f32 - 9.5).abs() <= 3.0,
            "brightest left LED {peak}"
        );
        assert!(ok[peak][0] > 0.35, "fire only {:?}", ok[peak]);
        assert!(base[peak][0] < 0.05, "top only {:?}", base[peak]);
        assert!(
            hue(ok[peak]) > 30.0 && hue(ok[peak]) < 90.0,
            "hue {}",
            hue(ok[peak])
        );
        // Away from the fire the left stays dark.
        assert!(ok[1][0] < 0.5 * ok[peak][0] && ok[18][0] < 0.5 * ok[peak][0]);
        // Right: a lit sky on top; the same fire below changes it only a little
        // and it stays blue.
        for i in 20..40 {
            assert!(
                dist(ok[i], base[i]) < 0.06,
                "LED {i}: {:?} vs {:?}",
                ok[i],
                base[i]
            );
            assert!(hue(ok[i]) < -60.0, "LED {i} hue {}", hue(ok[i]));
        }
    }

    #[test]
    fn a_light_sinking_through_the_slices_fades_without_flicker() {
        let tr = deep_run(Scene::Sinking, 1.0);
        let top_only = deep_run(Scene::Sinking, 0.0);
        let l = |tr: &Trace, t: f64| lin_to_oklab(tr.frames[(t * HZ) as usize][19])[0];
        // Still visible near the middle of the picture (top band alone: background).
        assert!(
            l(&tr, 7.5) > l(&top_only, 7.5) + 0.2,
            "{} vs {}",
            l(&tr, 7.5),
            l(&top_only, 7.5)
        );
        // Crossing the top band's end and every cell boundary: no frame-to-frame
        // jumps, and no visible wobble - a turn counts once the light moved back
        // 0.01 (Oklab L) from its last extreme; one slow swell is allowed.
        let lum: Vec<f32> = tr.frames.iter().map(|f| lin_to_oklab(f[19])[0]).collect();
        let from = (1.5 * HZ) as usize;
        let (mut dir, mut extreme, mut turns, mut worst) = (0i8, lum[from], 0, 0f32);
        for k in from + 1..lum.len() {
            worst = worst.max((lum[k] - lum[k - 1]).abs());
            let d = lum[k] - extreme;
            if (dir >= 0 && d > 0.0) || (dir <= 0 && d < 0.0) {
                extreme = lum[k];
            } else if d.abs() > 0.01 {
                turns += i32::from(dir != 0);
                dir = if d > 0.0 { 1 } else { -1 };
                extreme = lum[k];
            }
            if dir == 0 && (lum[k] - lum[from]).abs() > 0.01 {
                dir = if lum[k] > lum[from] { 1 } else { -1 };
            }
        }
        assert!(turns <= 2, "{turns} visible turns");
        assert!(worst < 0.02, "largest step {worst}");
        let m = metrics(Scene::Sinking, &tr);
        assert!(m.mono_reversals < 0.2, "{m:?}");
    }

    #[test]
    fn letterbox_inside_pillarbox_reads_the_film_not_the_bars() {
        let tr = run_new(
            Scene::Letterbox239,
            &Params::default(),
            &Profile::default(),
            opts(),
        );
        assert_box(Scene::Letterbox239, &tr);
        let m = metrics(Scene::Letterbox239, &tr);
        assert!(m.steps_per_min < 3.0, "{m:?}");
        // The film's top edge is a red sunset: the bar is red, not dark.
        let ok = oklab_last(&tr);
        let lit = ok
            .iter()
            .filter(|c| c[0] > 0.3 && hue(**c) < 50.0 && hue(**c) > 0.0)
            .count();
        assert!(lit >= 36, "{lit} red LEDs of 40");
    }

    #[test]
    fn a_video_under_browser_chrome_is_found() {
        let tr = run_new(
            Scene::Browser,
            &Params::default(),
            &Profile::default(),
            opts(),
        );
        assert_box(Scene::Browser, &tr);
        assert_eq!(tr.mapping, Some(crate::geometry::Mapping::Fit));
        // Every LED shows the (saturated) video, none the grey bar or white page.
        let ok = oklab_last(&tr);
        assert!(ok.iter().all(|c| c[1].hypot(c[2]) > 0.05), "{ok:?}");
    }

    #[test]
    fn probing_is_rare_while_the_picture_holds_and_quick_when_it_changes() {
        // A still picture: the first probe, then only every `probe_slow_s` (8 s).
        let tr = run_new(
            Scene::Static,
            &Params::default(),
            &Profile::default(),
            opts(),
        );
        assert!(tr.probes <= 2, "{} probes in 8 s", tr.probes);
        // A 16:9 film that turns full width at 4 s: the band's margins see it and
        // the box grows within about two seconds, long before the next slow probe.
        let tr = run_new(
            Scene::Widen,
            &Params::default(),
            &Profile::default(),
            opts(),
        );
        assert_eq!(
            tr.final_box,
            Some(PicBox::full(W as u32, (W * 9 / 32) as u32)),
            "{} probes",
            tr.probes
        );
        assert!(tr.probes <= 8, "{} probes", tr.probes);
    }
}
