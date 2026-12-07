//! Replays raw screen frames through the real analysis and render path and prints
//! the LED colours, so two builds can be compared on the same pictures.
//!
//! ```sh
//! cargo run --release --example replay -- --size 3657x1029 --box 599,0,3057,1029 \
//!     [--profile profile.json] [--set key=value ...] [--sequence] FRAME.bgrx ...
//! ```
//!
//! A frame is `width x height` pixels of BGRX (4 bytes per pixel, no header), the
//! format KWin hands the client. The picture box is fixed (`--box`, default the
//! whole frame) and the rows below the top band are read with the same grab
//! (`deep_live`).
//!
//! Default: every frame on its own, in steady state (the time filter's time
//! constants set to 0, the output run for 3 s so the dark fade has settled).
//! `--sequence`: the frames are one clip at 30 captures per second with the
//! preset's own time filter; one line per output tick (60 Hz).
//!
//! Output, one JSON object per line: `frame`, `analyse_us` (band, deep rows and
//! sampling of this capture), `samples` (the per-LED colours before the time
//! filter), `out` (final linear LED levels, left to right, after calibration and
//! the dark fade) and `env` (the dark fade, 0..1).

use anyhow::{Context, Result, bail};
use lugn_ambilight::analyse::{Eye, Strip};
use lugn_ambilight::color::C3;
use lugn_ambilight::config::{Params, Profile};
use lugn_ambilight::deep::Deep;
use lugn_ambilight::probe::PicBox;
use lugn_ambilight::render::Renderer;
use serde_json::{Value, json};
use std::time::Instant;

const LEDS: usize = 40;

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let (mut size, mut pic, mut profile) = (None, None, Profile::default());
    let mut params = Params::default();
    let mut sequence = false;
    let mut files = Vec::new();
    while let Some(a) = args.next() {
        match a.as_str() {
            "--size" => {
                let v = args.next().context("--size WxH")?;
                let (w, h) = v.split_once('x').context("--size WxH")?;
                size = Some((w.parse::<u32>()?, h.parse::<u32>()?));
            }
            "--box" => {
                let v = args.next().context("--box x0,y0,x1,y1")?;
                let n: Vec<u32> = v.split(',').map(str::parse).collect::<Result<_, _>>()?;
                if n.len() != 4 {
                    bail!("--box x0,y0,x1,y1");
                }
                pic = Some(PicBox {
                    x0: n[0],
                    y0: n[1],
                    x1: n[2],
                    y1: n[3],
                });
            }
            "--profile" => {
                profile = Profile::load(args.next().context("--profile FILE")?.as_ref())?
            }
            "--preset" => params.apply_preset(&args.next().context("--preset NAME")?)?,
            "--set" => {
                let v = args.next().context("--set key=value")?;
                let (k, x) = v.split_once('=').context("--set key=value")?;
                let val = x
                    .parse::<f64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| Value::from(x));
                params.set(k, &val)?;
            }
            "--sequence" => sequence = true,
            _ => files.push(a),
        }
    }
    let (w, h) = size.context("--size WxH is required")?;
    let pic = pic.unwrap_or(PicBox::full(w, h));
    params.box_auto = true;
    params.deep_live = true;
    if sequence {
        run_sequence(&files, (w, h), pic, &params, &profile)
    } else {
        for f in &files {
            let data = read(f, w, h)?;
            // A fresh analysis per frame is in steady state at once. Best of
            // three: the first run also warms the caches.
            let mut us = f32::MAX;
            let mut m = None;
            for _ in 0..3 {
                let mut eye = Eye::new(w, h);
                eye.set_picture(pic);
                let mut deep = Deep::new();
                let t0 = Instant::now();
                let got = capture(&mut eye, &mut deep, &data, (w, h), 0.0, &params, &profile);
                us = us.min(t0.elapsed().as_secs_f32() * 1e6);
                m = Some(got);
            }
            let m = m.expect("three runs");
            let steady = Params {
                attack_ms: 0.0,
                release_ms: 0.0,
                slow_ms: 0.0,
                smooth_ms: 0.0,
                ..params.clone()
            };
            let mut r = Renderer::new(steady, profile.clone(), LEDS, false);
            let mut samples = Vec::new();
            r.sampler.sample(&m, &profile, LEDS, &mut samples);
            for k in 0..90 {
                let t = f64::from(k) / 30.0;
                r.observe(t, &samples);
                r.render(t, if k == 0 { 0.0 } else { 1.0 / 30.0 });
            }
            println!("{}", line(f, us, &samples, &r));
        }
        Ok(())
    }
}

fn run_sequence(
    files: &[String],
    (w, h): (u32, u32),
    pic: PicBox,
    params: &Params,
    profile: &Profile,
) -> Result<()> {
    let mut eye = Eye::new(w, h);
    eye.set_picture(pic);
    let mut deep = Deep::new();
    let mut r = Renderer::new(params.clone(), profile.clone(), LEDS, false);
    let mut samples = Vec::new();
    for (k, f) in files.iter().enumerate() {
        let data = read(f, w, h)?;
        let t = k as f64 / 30.0;
        let t0 = Instant::now();
        let m = capture(&mut eye, &mut deep, &data, (w, h), t, params, profile);
        let us = t0.elapsed().as_secs_f32() * 1e6;
        r.sampler.sample(&m, profile, LEDS, &mut samples);
        r.observe(t, &samples);
        for half in 0..2 {
            r.render(
                t + f64::from(half) / 60.0,
                if k == 0 && half == 0 { 0.0 } else { 1.0 / 60.0 },
            );
            println!("{}", line(f, us, &samples, &r));
        }
    }
    Ok(())
}

fn read(f: &str, w: u32, h: u32) -> Result<Vec<u8>> {
    let data = std::fs::read(f).with_context(|| format!("cannot read {f}"))?;
    if data.len() != (w * h * 4) as usize {
        bail!("{f}: {} bytes, want {}x{}x4", data.len(), w, h);
    }
    Ok(data)
}

/// One capture as the client takes it with `deep_live`: the band and its margins
/// down to the end of the deep range in one grab.
fn capture(
    eye: &mut Eye,
    deep: &mut Deep,
    data: &[u8],
    (w, h): (u32, u32),
    t: f64,
    p: &Params,
    prof: &Profile,
) -> lugn_ambilight::analyse::Measurement {
    let (band, area) = eye.band(p, prof);
    let plan = eye.deep_plan(p, prof);
    let stride = w as usize * 4;
    let wanted_h = match plan {
        Some(plan) => plan.y1.saturating_sub(area.1).max(area.3),
        None => area.3,
    }
    .min(h - area.1);
    let at = |x: u32, y: u32| &data[y as usize * stride + x as usize * 4..];
    let strip = Strip {
        data: at(area.0, area.1),
        stride,
        width: area.2 as usize,
        height: (area.3 as usize).min(wanted_h as usize),
        x0: area.0 as usize,
        screen_width: w as usize,
    };
    if let Some(plan) = plan {
        let cells: Vec<Strip> = deep
            .all_areas(plan)
            .into_iter()
            .map(|(x, y, cw, ch)| Strip {
                data: at(x, y),
                stride,
                width: cw as usize,
                height: ch as usize,
                x0: x as usize,
                screen_width: w as usize,
            })
            .collect();
        deep.update(&cells, t, p);
    }
    eye.measure(&strip, area, band, t, p, prof, Some(deep))
        .clone()
}

fn line(f: &str, us: f32, samples: &[C3], r: &Renderer) -> String {
    let name = std::path::Path::new(f)
        .file_stem()
        .map_or_else(|| f.to_owned(), |s| s.to_string_lossy().into_owned());
    let r6 = |c: &C3| c.map(|v| (f64::from(v) * 1e6).round() / 1e6);
    json!({
        "frame": name,
        "analyse_us": (f64::from(us) * 10.0).round() / 10.0,
        "samples": samples.iter().map(r6).collect::<Vec<_>>(),
        "out": r.out.iter().map(r6).collect::<Vec<_>>(),
        "env": r.dark.env,
    })
    .to_string()
}
