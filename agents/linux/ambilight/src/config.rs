//! Pipeline parameters (style: presets, `--config` JSON, flags) and the
//! calibration profile (how this bar and this wall behave: `profile.json`).

use anyhow::{Context, Result, bail};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

pub use crate::geometry::Mapping;
pub use crate::under::UnderMode;

/// Largest wall spread (LED pitches) a profile can set; wider smears the whole bar.
pub const PSF_MAX: f32 = 6.0;

/// An f32 as a short decimal for JSON (0.6, not 0.6000000238).
fn r4(x: f32) -> f64 {
    (f64::from(x) * 1e4).round() / 1e4
}

/// Realtime packet format on UDP 21324.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Proto {
    /// `[2, timeout, R, G, B, ...]`, 8-bit, the firmware applies a 2.2 gamma.
    Drgb8,
    /// `[0x20, timeout, R16, G16, B16 (LE) ...]`, linear PWM duty (firmware >= 0.3.0).
    Drgb16,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Quality {
    /// Every second pixel column, no wall solver.
    Fast,
    /// Every pixel column, wall solver and chroma preservation.
    Full,
}

/// How the picture is turned into light. Everything time-related is in
/// milliseconds, colour distances are Oklab deltaE (0.02 ~ just noticeable).
#[derive(Clone, Debug, PartialEq)]
pub struct Params {
    pub preset: String,
    /// How far down the picture is read, as a fraction of its height: the top band
    /// (at most `max_rows`, every capture) and below it the deeper slices.
    pub depth: f32,
    /// Most pixel rows captured for the top band.
    pub max_rows: u32,
    /// How much the picture below the top band counts (0 = top band only). Where
    /// the top is dark it counts fully, where the top is lit only a tenth of that.
    pub lower_weight: f32,
    /// Slices grabbed per deep round (one KWin call each) and their most rows; the
    /// deep range is covered by cells that rounds visit in turn.
    pub deep_slices: u32,
    pub slice_rows: u32,
    /// Deep rounds per second (its own thread; 0 = top band only).
    pub deep_hz: f32,
    /// Read the rows below the top band with every capture, in the same grab, so
    /// movement there is as quick as at the top. Off: slices at `deep_hz`, which
    /// costs less and lags by most of a second.
    pub deep_live: bool,
    /// Extra weight of saturated pixels (by byte spread) in a window (0 = plain mean).
    pub chroma_weight: f32,
    /// Extra weight of bright pixels (by brightest byte).
    pub bright_weight: f32,
    /// Grey bins brighter than this many times their neighbourhood's median
    /// luminance are clipped to it (text, subtitles); 0 = off.
    pub highlight_cap: f32,
    /// Small coloured lights in dark surroundings ("sparks"): extra weight of
    /// bright, saturated pixels where the neighbourhood is dark (0 = off).
    pub spark_gain: f32,
    /// Most share of a bin's weight the sparks may take (0..0.9).
    pub spark_share: f32,
    /// Linear luminance at which the neighbourhood counts as half dark for sparks
    /// (the spark weight falls with the square of it).
    pub spark_dark: f32,
    /// Extra chroma for pale, light colours (pastel, haze), never for grey (0 = off).
    pub vibrance: f32,
    /// Dims light pale colours so a pale sky does not turn into white wall light
    /// (0 = off).
    pub pastel_dim: f32,
    /// Saturation boost (Oklab chroma factor; near-grey colours are left alone).
    pub sat: f32,
    /// Local contrast between neighbouring LEDs (lightness).
    pub contrast: f32,
    /// Legacy `--spread`: 1 = LEDs as they are, 0 = all LEDs at their mean.
    pub spread: f32,
    /// Legacy `--mode solid`: every LED shows the mean colour.
    pub solid: bool,
    pub attack_ms: f32,
    pub release_ms: f32,
    /// Time constant for changes at noise level.
    pub slow_ms: f32,
    /// Second smoothing stage (rounds off the corners of every move).
    pub smooth_ms: f32,
    /// At rest, chroma moves this much slower than lightness.
    pub chroma_mult: f32,
    /// Change size (deltaE) treated as noise.
    pub noise: f32,
    /// Dead band with hysteresis: a zone at rest only creeps below `hold_enter` and
    /// rests again below `hold_exit`.
    pub hold_enter: f32,
    pub hold_exit: f32,
    /// Median zone change between two captures that counts as a scene cut.
    pub cut: f32,
    /// Time constant right after a confirmed cut.
    pub cut_ms: f32,
    /// Oklab lightness under which the whole picture counts as dark ...
    pub dark_enter: f32,
    /// ... and over which it is bright again.
    pub dark_exit: f32,
    /// Dark this long, then the output fades to off.
    pub off_after_s: f32,
    pub dark_fade_ms: f32,
    /// Brightness cap, percent.
    pub max_bright: f32,
    pub quality: Quality,
    pub solver_lambda: f32,
    pub solver_smooth: f32,
    pub solver_iters: usize,
    /// How strongly lost chroma (wall mixing) is put back, 0..1.
    pub chroma_preserve: f32,
    pub proto: Proto,
    /// 8-bit output: a byte only changes when the wanted wire level is this much
    /// (in wire steps) beyond half a step away.
    pub hyst8: f32,
    /// 16-bit output: levels under this many wire steps are sent as 0 (temporal
    /// dithering of a sub-step level is visible flicker), with hysteresis.
    pub dither_floor: f32,
    /// A screen cell counts as picture (not a black bar) above this sRGB byte.
    pub bar_threshold: u8,
    /// A smaller picture box must hold this long before the box shrinks.
    pub area_shrink_s: f32,
    /// Probes per second while the box is being decided or the band suggests the
    /// picture changed (picture box detection); 0 = detection off.
    pub probe_hz: f32,
    /// Seconds between probes otherwise.
    pub probe_slow_s: f32,
    /// A cell that did not change for this long counts as static (page, chrome).
    pub static_s: f32,
    /// Detect the picture box (false: always the whole screen minus the crop).
    pub box_auto: bool,
    /// Single-zone light (`--under-ip`, the strip under the desk): where its one
    /// colour comes from (see `under`).
    pub under: UnderMode,
    /// `bottom`: the lowest share of the picture read.
    pub under_band: f32,
    /// Light at full picture brightness, 0..1 of the strip's stream range.
    pub under_level: f32,
    /// Oklab chroma factor.
    pub under_sat: f32,
    /// Attack, release and rest times are this many times the bar's.
    pub under_slow: f32,
    /// Summed linear level where the strip's supply steps up (0 = no guard).
    pub under_step: f32,
}

impl Default for Params {
    fn default() -> Self {
        let mut p = Params {
            preset: String::new(),
            depth: 0.82,
            max_rows: 192,
            lower_weight: 1.0,
            deep_slices: 4,
            slice_rows: 48,
            deep_hz: 10.0,
            deep_live: true,
            chroma_weight: 4.0,
            bright_weight: 2.0,
            highlight_cap: 4.0,
            spark_gain: 40.0,
            spark_share: 0.2,
            spark_dark: 0.01,
            vibrance: 0.6,
            pastel_dim: 0.35,
            sat: 1.2,
            contrast: 0.2,
            spread: 1.0,
            solid: false,
            attack_ms: 80.0,
            release_ms: 220.0,
            slow_ms: 1500.0,
            smooth_ms: 40.0,
            chroma_mult: 1.5,
            noise: 0.02,
            hold_enter: 0.012,
            hold_exit: 0.004,
            cut: 0.12,
            cut_ms: 45.0,
            dark_enter: 0.10,
            dark_exit: 0.16,
            off_after_s: 1.5,
            dark_fade_ms: 600.0,
            max_bright: 100.0,
            quality: Quality::Full,
            solver_lambda: 0.08,
            solver_smooth: 0.02,
            solver_iters: 6,
            chroma_preserve: 0.6,
            proto: Proto::Drgb8,
            hyst8: 0.3,
            dither_floor: 0.3,
            bar_threshold: 16,
            area_shrink_s: 3.0,
            probe_hz: 1.0,
            probe_slow_s: 8.0,
            static_s: 60.0,
            box_auto: true,
            under: UnderMode::Bottom,
            under_band: 0.25,
            under_level: 0.6,
            under_sat: 1.15,
            under_slow: 2.0,
            under_step: 0.135,
        };
        p.apply_preset("cinema").expect("built-in preset");
        p
    }
}

pub const PRESETS: [&str; 3] = ["cinema", "gaming", "subtle"];

impl Params {
    /// Sets the style values of a preset (leaves output, quality and area alone).
    pub fn apply_preset(&mut self, name: &str) -> Result<()> {
        let v = match name {
            "cinema" => {
                json!({"sat": 1.2, "contrast": 0.2, "attack_ms": 80, "release_ms": 220,
                "slow_ms": 1500, "smooth_ms": 40, "noise": 0.02, "cut_ms": 45, "chroma_mult": 1.5})
            }
            "gaming" => {
                json!({"sat": 1.3, "contrast": 0.3, "attack_ms": 35, "release_ms": 120,
                "slow_ms": 500, "smooth_ms": 15, "noise": 0.015, "cut_ms": 25, "chroma_mult": 1.2})
            }
            "subtle" => {
                json!({"sat": 1.0, "contrast": 0.0, "attack_ms": 220, "release_ms": 700,
                "slow_ms": 2500, "smooth_ms": 80, "noise": 0.03, "cut_ms": 150, "chroma_mult": 2.0,
                "max_bright": 70})
            }
            other => bail!("unknown preset {other} ({})", PRESETS.join(", ")),
        };
        self.merge_json(&v)?;
        self.preset = name.to_owned();
        Ok(())
    }

    /// Overrides fields present in a JSON object (a `--config` file). A `preset`
    /// key is applied first, then the other keys on top.
    pub fn merge_json(&mut self, v: &Value) -> Result<()> {
        let obj = v.as_object().context("config must be a JSON object")?;
        if let Some(p) = obj.get("preset").and_then(Value::as_str) {
            self.apply_preset(p)?;
        }
        for (k, val) in obj {
            if k == "preset" {
                continue;
            }
            self.set(k, val)
                .with_context(|| format!("config key {k}"))?;
        }
        Ok(())
    }

    /// Sets one field by its JSON/flag name.
    pub fn set(&mut self, key: &str, val: &Value) -> Result<()> {
        let num = || -> Result<f32> {
            let x = val
                .as_f64()
                .or_else(|| val.as_str().and_then(|s| s.parse().ok()))
                .context("expected a number")?;
            if !x.is_finite() {
                bail!("not a finite number");
            }
            Ok(x as f32)
        };
        let ranged = |lo: f32, hi: f32| -> Result<f32> {
            let x = num()?;
            if !(lo..=hi).contains(&x) {
                bail!("must be {lo}..{hi}");
            }
            Ok(x)
        };
        match key {
            // Accepted for old configs: LEDs sample the picture directly now, and
            // the band depth follows the picture height (`depth`).
            "zones" | "row_decay" => {
                num()?;
            }
            "depth" => self.depth = ranged(0.02, 0.9)?,
            "lower_weight" => self.lower_weight = ranged(0.0, 3.0)?,
            "deep_slices" => self.deep_slices = ranged(0.0, 8.0)? as u32,
            "slice_rows" => self.slice_rows = ranged(8.0, 720.0)? as u32,
            "deep_hz" => self.deep_hz = ranged(0.0, 30.0)?,
            "deep_live" => self.deep_live = ranged(0.0, 1.0)? >= 0.5,
            "max_rows" => self.max_rows = ranged(8.0, 1440.0)? as u32,
            "chroma_weight" => self.chroma_weight = ranged(0.0, 20.0)?,
            "bright_weight" => self.bright_weight = ranged(0.0, 20.0)?,
            "highlight_cap" => self.highlight_cap = ranged(0.0, 100.0)?,
            "spark_gain" => self.spark_gain = ranged(0.0, 400.0)?,
            "spark_share" => self.spark_share = ranged(0.0, 0.9)?,
            "spark_dark" => self.spark_dark = ranged(0.0, 1.0)?,
            "vibrance" => self.vibrance = ranged(0.0, 3.0)?,
            "pastel_dim" => self.pastel_dim = ranged(0.0, 1.0)?,
            "sat" => self.sat = ranged(0.0, 3.0)?,
            "contrast" => self.contrast = ranged(0.0, 2.0)?,
            "spread" => self.spread = ranged(0.0, 1.0)?,
            "solid" => self.solid = val.as_bool().context("expected true/false")?,
            "attack_ms" => self.attack_ms = ranged(0.0, 5000.0)?,
            "release_ms" => self.release_ms = ranged(0.0, 10000.0)?,
            "slow_ms" => self.slow_ms = ranged(0.0, 20000.0)?,
            "smooth_ms" => self.smooth_ms = ranged(0.0, 2000.0)?,
            "chroma_mult" => self.chroma_mult = ranged(0.1, 10.0)?,
            "noise" => self.noise = ranged(0.001, 0.5)?,
            "hold_enter" => self.hold_enter = ranged(0.0, 0.2)?,
            "hold_exit" => self.hold_exit = ranged(0.0, 0.2)?,
            "cut" => self.cut = ranged(0.01, 2.0)?,
            "cut_ms" => self.cut_ms = ranged(0.0, 2000.0)?,
            "dark_enter" => self.dark_enter = ranged(0.0, 1.0)?,
            "dark_exit" => self.dark_exit = ranged(0.0, 1.0)?,
            "off_after" | "off_after_s" => self.off_after_s = ranged(0.0, 600.0)?,
            "dark_fade_ms" => self.dark_fade_ms = ranged(0.0, 10000.0)?,
            "max_bright" => self.max_bright = ranged(1.0, 100.0)?,
            "quality" => {
                self.quality = match val.as_str() {
                    Some("fast") => Quality::Fast,
                    Some("full") => Quality::Full,
                    _ => bail!("quality is fast or full"),
                }
            }
            "solver_lambda" => self.solver_lambda = ranged(0.0, 10.0)?,
            "solver_smooth" => self.solver_smooth = ranged(0.0, 10.0)?,
            "solver_iters" => self.solver_iters = ranged(0.0, 100.0)? as usize,
            "chroma_preserve" => self.chroma_preserve = ranged(0.0, 1.0)?,
            "proto" => {
                self.proto = match val.as_str() {
                    Some("drgb8") => Proto::Drgb8,
                    Some("drgb16") => Proto::Drgb16,
                    _ => bail!("proto is drgb8 or drgb16"),
                }
            }
            "hyst8" => self.hyst8 = ranged(0.0, 3.0)?,
            "dither_floor" => self.dither_floor = ranged(0.0, 10.0)?,
            "bar_threshold" => self.bar_threshold = ranged(0.0, 254.0)? as u8,
            "area_shrink_s" => self.area_shrink_s = ranged(0.0, 60.0)?,
            "probe_hz" => self.probe_hz = ranged(0.0, 10.0)?,
            "probe_slow_s" => self.probe_slow_s = ranged(0.5, 600.0)?,
            "static_s" => self.static_s = ranged(1.0, 600.0)?,
            "box" => {
                self.box_auto = match val.as_str() {
                    Some("auto") => true,
                    Some("full") => false,
                    _ => bail!("box is auto or full"),
                }
            }
            "under" => {
                self.under = val
                    .as_str()
                    .and_then(UnderMode::parse)
                    .with_context(|| format!("under is {}", UnderMode::NAMES.join(", ")))?
            }
            "under_band" => self.under_band = ranged(0.02, 1.0)?,
            "under_level" => self.under_level = ranged(0.0, 1.0)?,
            "under_sat" => self.under_sat = ranged(0.0, 3.0)?,
            "under_slow" => self.under_slow = ranged(0.1, 20.0)?,
            "under_step" => self.under_step = ranged(0.0, 1.0)?,
            other => bail!("unknown setting {other}"),
        }
        Ok(())
    }

    pub fn to_json(&self) -> Value {
        let mut v = json!({
            "preset": self.preset, "depth": r4(self.depth), "max_rows": self.max_rows,
            "chroma_weight": r4(self.chroma_weight), "bright_weight": r4(self.bright_weight), "highlight_cap": r4(self.highlight_cap), "sat": r4(self.sat), "contrast": r4(self.contrast),
            "spread": r4(self.spread), "solid": self.solid, "attack_ms": r4(self.attack_ms),
            "release_ms": r4(self.release_ms), "slow_ms": r4(self.slow_ms), "smooth_ms": r4(self.smooth_ms),
            "chroma_mult": r4(self.chroma_mult), "noise": r4(self.noise), "hold_enter": r4(self.hold_enter),
            "hold_exit": r4(self.hold_exit), "cut": r4(self.cut), "cut_ms": r4(self.cut_ms),
            "dark_enter": r4(self.dark_enter), "dark_exit": r4(self.dark_exit),
            "off_after_s": r4(self.off_after_s), "dark_fade_ms": r4(self.dark_fade_ms),
            "max_bright": r4(self.max_bright),
            "quality": match self.quality { Quality::Fast => "fast", Quality::Full => "full" },
            "solver_lambda": r4(self.solver_lambda), "solver_smooth": r4(self.solver_smooth),
            "solver_iters": self.solver_iters, "chroma_preserve": r4(self.chroma_preserve),
            "proto": match self.proto { Proto::Drgb8 => "drgb8", Proto::Drgb16 => "drgb16" },
            "hyst8": r4(self.hyst8), "dither_floor": r4(self.dither_floor),
            "bar_threshold": self.bar_threshold, "area_shrink_s": r4(self.area_shrink_s),
            "probe_hz": r4(self.probe_hz), "probe_slow_s": r4(self.probe_slow_s), "static_s": r4(self.static_s),
            "box": if self.box_auto { "auto" } else { "full" },
        });
        let deep = json!({
            "lower_weight": r4(self.lower_weight), "deep_slices": self.deep_slices,
            "slice_rows": self.slice_rows, "deep_hz": r4(self.deep_hz),
            "deep_live": u8::from(self.deep_live),
            "spark_gain": r4(self.spark_gain), "spark_share": r4(self.spark_share),
            "spark_dark": r4(self.spark_dark), "vibrance": r4(self.vibrance),
            "pastel_dim": r4(self.pastel_dim),
            "under": self.under.name(), "under_band": r4(self.under_band),
            "under_level": r4(self.under_level), "under_sat": r4(self.under_sat),
            "under_slow": r4(self.under_slow), "under_step": r4(self.under_step),
        });
        if let (Some(o), Value::Object(d)) = (v.as_object_mut(), deep) {
            o.extend(d);
        }
        v
    }
}

/// Calibration of this bar against this screen and wall (`profile.json`).
#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    /// White point: per-channel gains so screen white looks white on the wall.
    pub white: [f32; 3],
    /// Per-channel transfer exponent applied to linear LED levels (1 = none).
    pub transfer: [f32; 3],
    /// Overall gain (before the brightness cap).
    pub gain: f32,
    /// Multiplies the preset's saturation.
    pub saturation: f32,
    /// Most extra chroma the wall solver may add where mixing on the wall
    /// would wash colours out (0 = none, 1 = up to double).
    pub chroma_boost: f32,
    /// Width (sigma, in LED pitches) of one LED's light on the wall; 0 = no wall
    /// model. Larger values in old profiles are clamped to `PSF_MAX`.
    pub psf_width: f32,
    /// How far each LED is pushed from the bar's mean colour, so that left and
    /// right stay apart after the wall has mixed them (1 = off).
    pub local_boost: f32,
    /// Evens out a wall that reflects one side less: positive dims towards the
    /// left end, negative towards the right end (0 = off).
    pub balance: f32,
    /// LED order on the wire is right to left (true for this bar as mounted).
    pub flip: bool,
    /// Visible screen size, mm (xrandr reports it).
    pub screen_mm: [f32; 2],
    /// Centre of the first to centre of the last LED, mm.
    pub bar_span_mm: f32,
    /// Centre to centre across the mount between the two banks of LEDs, mm
    /// (0 = one evenly spaced bank).
    pub bar_gap_mm: f32,
    /// Bar centre right of the screen centre, mm.
    pub bar_offset_mm: f32,
    /// How the picture is laid onto the bar.
    pub mapping: Mapping,
    /// Each LED's sample window is one pitch wide plus this fraction.
    pub window_overlap: f32,
    /// Screen fractions ignored at the left/right edge (panels, docks).
    pub crop_left: f32,
    pub crop_right: f32,
    /// Pixel rows skipped at the top (a top panel).
    pub skip_top: u32,
    /// Shadow cut-off: a quarter of this (Oklab lightness) is treated as black.
    pub black_level: f32,
    /// LED mixing matrix (row-major, applied to linear RGB) for gamut correction.
    pub matrix: [[f32; 3]; 3],
    /// "Before" view: white, transfer, gain and matrix are ignored.
    pub bypass: bool,
}

impl Default for Profile {
    fn default() -> Self {
        Profile {
            white: [1.0, 1.0, 1.0],
            transfer: [1.0, 1.0, 1.0],
            gain: 1.0,
            saturation: 1.0,
            chroma_boost: 0.5,
            psf_width: 1.5,
            local_boost: 1.0,
            balance: 0.0,
            flip: true,
            screen_mm: [1193.0, 336.0],
            bar_span_mm: 496.0,
            bar_gap_mm: 80.0,
            bar_offset_mm: 0.0,
            mapping: Mapping::Auto,
            window_overlap: 0.5,
            crop_left: 0.0,
            crop_right: 0.0,
            skip_top: 0,
            black_level: 0.0,
            matrix: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            bypass: false,
        }
    }
}

impl Profile {
    pub fn default_path() -> PathBuf {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("lugn-ambilight").join("profile.json")
    }

    pub fn load(path: &Path) -> Result<Profile> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("cannot read {}", path.display()))?;
        let v: Value = serde_json::from_str(&text)
            .with_context(|| format!("{} is not valid JSON", path.display()))?;
        Profile::from_json(&v)
    }

    /// Unknown keys are ignored (the UI may store its own notes); known keys must
    /// be valid, otherwise the whole profile is rejected and the old one stays.
    pub fn from_json(v: &Value) -> Result<Profile> {
        let obj: &Map<String, Value> = v.as_object().context("profile must be a JSON object")?;
        let mut p = Profile::default();
        let num = |key: &str, lo: f32, hi: f32| -> Result<Option<f32>> {
            match obj.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(x) => {
                    let f = x
                        .as_f64()
                        .with_context(|| format!("{key} must be a number"))?
                        as f32;
                    if !f.is_finite() || !(lo..=hi).contains(&f) {
                        bail!("{key} must be {lo}..{hi}");
                    }
                    Ok(Some(f))
                }
            }
        };
        let triple = |key: &str, lo: f32, hi: f32| -> Result<Option<[f32; 3]>> {
            match obj.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(x) => {
                    let a = x
                        .as_array()
                        .with_context(|| format!("{key} must be [r, g, b]"))?;
                    if a.len() != 3 {
                        bail!("{key} must have 3 values");
                    }
                    let mut out = [0f32; 3];
                    for (o, e) in out.iter_mut().zip(a) {
                        let f = e
                            .as_f64()
                            .with_context(|| format!("{key} values must be numbers"))?
                            as f32;
                        if !f.is_finite() || !(lo..=hi).contains(&f) {
                            bail!("{key} values must be {lo}..{hi}");
                        }
                        *o = f;
                    }
                    Ok(Some(out))
                }
            }
        };
        if let Some(x) = triple("white", 0.0, 2.0)? {
            p.white = x;
        }
        if let Some(x) = triple("transfer", 0.2, 5.0)? {
            p.transfer = x;
        }
        if let Some(x) = num("gain", 0.0, 4.0)? {
            p.gain = x;
        }
        if let Some(x) = num("saturation", 0.0, 3.0)? {
            p.saturation = x;
        }
        if let Some(x) = num("chroma_boost", 0.0, 2.0)? {
            p.chroma_boost = x;
        }
        if let Some(x) = num("psf_width", 0.0, 100.0)? {
            p.psf_width = x.min(PSF_MAX);
        }
        if let Some(x) = num("local_boost", 1.0, 3.0)? {
            p.local_boost = x;
        }
        if let Some(x) = num("balance", -0.5, 0.5)? {
            p.balance = x;
        }
        if let Some(v) = obj.get("screen_mm").filter(|v| !v.is_null()) {
            let a = v.as_array().context("screen_mm must be [width, height]")?;
            let w = a.first().and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let h = a.get(1).and_then(Value::as_f64).unwrap_or(0.0) as f32;
            if a.len() != 2 || !(100.0..=5000.0).contains(&w) || !(50.0..=3000.0).contains(&h) {
                bail!("screen_mm must be [100..5000, 50..3000]");
            }
            p.screen_mm = [w, h];
        }
        if let Some(x) = num("bar_span_mm", 50.0, 3000.0)? {
            p.bar_span_mm = x;
        }
        if let Some(x) = num("bar_gap_mm", 0.0, 500.0)? {
            p.bar_gap_mm = x;
        }
        if let Some(x) = num("bar_offset_mm", -1000.0, 1000.0)? {
            p.bar_offset_mm = x;
        }
        if let Some(x) = num("window_overlap", 0.0, 3.0)? {
            p.window_overlap = x;
        }
        match obj.get("mapping") {
            None | Some(Value::Null) => {}
            Some(v) => {
                p.mapping = match v.as_str() {
                    Some("auto") => Mapping::Auto,
                    Some("physical") => Mapping::Physical,
                    Some("fit") => Mapping::Fit,
                    _ => bail!("mapping is auto, physical or fit"),
                }
            }
        }
        if p.bar_gap_mm >= p.bar_span_mm {
            bail!("bar_gap_mm must be smaller than bar_span_mm");
        }
        if let Some(x) = num("crop_left", 0.0, 0.45)? {
            p.crop_left = x;
        }
        if let Some(x) = num("crop_right", 0.0, 0.45)? {
            p.crop_right = x;
        }
        if let Some(x) = num("skip_top", 0.0, 400.0)? {
            p.skip_top = x as u32;
        }
        if let Some(x) = num("black_level", 0.0, 0.5)? {
            p.black_level = x;
        }
        for (key, flag) in [("flip", &mut p.flip), ("bypass", &mut p.bypass)] {
            match obj.get(key) {
                None | Some(Value::Null) => {}
                Some(Value::Bool(b)) => *flag = *b,
                Some(_) => bail!("{key} must be true or false"),
            }
        }
        if let Some(m) = obj.get("matrix").filter(|m| !m.is_null()) {
            let rows = m.as_array().context("matrix must be 3 rows of 3 numbers")?;
            if rows.len() != 3 {
                bail!("matrix must be 3 rows of 3 numbers");
            }
            for (r, row) in rows.iter().enumerate() {
                let row = row
                    .as_array()
                    .context("matrix must be 3 rows of 3 numbers")?;
                if row.len() != 3 {
                    bail!("matrix must be 3 rows of 3 numbers");
                }
                for (c, e) in row.iter().enumerate() {
                    let f = e.as_f64().context("matrix values must be numbers")? as f32;
                    if !f.is_finite() || !(-2.0..=2.0).contains(&f) {
                        bail!("matrix values must be -2..2");
                    }
                    p.matrix[r][c] = f;
                }
            }
        }
        Ok(p)
    }

    pub fn to_json(&self) -> Value {
        json!({
            "white": self.white.map(r4), "transfer": self.transfer.map(r4), "gain": r4(self.gain),
            "saturation": r4(self.saturation), "chroma_boost": r4(self.chroma_boost),
            "psf_width": r4(self.psf_width), "flip": self.flip,
            "local_boost": r4(self.local_boost), "balance": r4(self.balance),
            "screen_mm": self.screen_mm.map(r4), "bar_span_mm": r4(self.bar_span_mm),
            "bar_gap_mm": r4(self.bar_gap_mm), "bar_offset_mm": r4(self.bar_offset_mm),
            "mapping": match self.mapping { Mapping::Auto => "auto", Mapping::Physical => "physical", Mapping::Fit => "fit" },
            "window_overlap": r4(self.window_overlap), "crop_left": r4(self.crop_left),
            "crop_right": r4(self.crop_right), "skip_top": self.skip_top,
            "black_level": r4(self.black_level), "matrix": self.matrix.map(|row| row.map(r4)), "bypass": self.bypass,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_and_config_merge() {
        let mut p = Params::default();
        assert_eq!(p.preset, "cinema");
        p.merge_json(&json!({"preset": "gaming", "attack_ms": 10, "proto": "drgb16"}))
            .unwrap();
        assert_eq!(p.preset, "gaming");
        assert_eq!(p.attack_ms, 10.0);
        assert_eq!(p.release_ms, 120.0);
        assert_eq!(p.proto, Proto::Drgb16);
        assert!(p.merge_json(&json!({"depth": 5})).is_err());
        // Old keys are accepted.
        assert!(p.merge_json(&json!({"zones": 16, "row_decay": 4})).is_ok());
        assert!(p.merge_json(&json!({"nope": 1})).is_err());
        // The colour features each turn off with 0.
        p.merge_json(&json!({"spark_gain": 0, "spark_share": 0, "spark_dark": 0,
            "vibrance": 0, "pastel_dim": 0}))
            .unwrap();
        assert_eq!((p.spark_gain, p.vibrance, p.pastel_dim), (0.0, 0.0, 0.0));
        assert!(p.merge_json(&json!({"spark_share": 0.95})).is_err());
        assert!(p.apply_preset("disco").is_err());
        let round = {
            let mut q = Params::default();
            q.merge_json(&p.to_json()).unwrap();
            q
        };
        assert_eq!(round, p);
    }

    #[test]
    fn profile_round_trip_and_validation() {
        let mut p = Profile {
            white: [1.0, 0.8, 0.7],
            flip: true,
            ..Profile::default()
        };
        p.matrix[0][1] = -0.1;
        let q = Profile::from_json(&p.to_json()).unwrap();
        assert_eq!(p, q);
        assert!(Profile::from_json(&json!({"white": [1, 2]})).is_err());
        assert!(Profile::from_json(&json!({"gain": "x"})).is_err());
        assert!(Profile::from_json(&json!({"gain": 99})).is_err());
        assert!(Profile::from_json(&json!({"matrix": [[1, 0, 0], [0, 1, 0]]})).is_err());
        // Unknown and retired keys are kept out of the way, not an error.
        assert!(Profile::from_json(&json!({"note": "kitchen wall", "map_right": 0.655})).is_ok());
        // An old wide wall spread is clamped, his calibration is kept.
        let old = Profile::from_json(&json!({"psf_width": 20, "white": [1.03, 0.8, 0.66],
            "saturation": 1.32, "black_level": 0.2}))
        .unwrap();
        assert_eq!(old.psf_width, PSF_MAX);
        assert_eq!(old.white, [1.03, 0.8, 0.66]);
        assert!(old.flip, "flip defaults to on for this bar");
        assert!(Profile::from_json(&json!({"mapping": "stretch"})).is_err());
        assert!(Profile::from_json(&json!({"bar_gap_mm": 600})).is_err());
    }
}
