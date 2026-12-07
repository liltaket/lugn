//! Offline simulation of the ambilight pipeline: synthetic screen strips, the
//! firmware's gamma/timeout model, flicker metrics. No screen, no network.
//!
//! ```sh
//! cargo run --release --bin ambisim                    # all scenes, prototype vs new
//! cargo run --release --bin ambisim -- --proto drgb16 --preset gaming
//! cargo run --release --bin ambisim -- --bench         # per-stage cost at 5120 px
//! cargo run --release --bin ambisim -- --dump cuts     # CSV of LED 10/20/30 over time
//! ```

use anyhow::{Context, Result, bail};
use lugn_ambilight::analyse::{Eye, Strip};
use lugn_ambilight::config::{Params, Profile, Quality};
use lugn_ambilight::deep::Deep;
use lugn_ambilight::probe::Probe;
use lugn_ambilight::render::Renderer;
use lugn_ambilight::sim::{self, ALL, RunOpts, Scene};
use std::time::Instant;

fn main() -> Result<()> {
    let mut params = Params::default();
    let mut width = 5120usize;
    let mut scenes: Vec<Scene> = ALL.to_vec();
    let mut bench = false;
    let mut dump = None;
    let mut jitter = false;
    let mut legacy = true;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = || args.next().with_context(|| format!("{a} needs a value"));
        match a.as_str() {
            "--width" => width = value()?.parse()?,
            "--scene" => {
                let v = value()?;
                scenes = vec![Scene::by_name(&v).with_context(|| format!("no scene {v}"))?];
            }
            "--preset" => params.apply_preset(&value()?)?,
            "--proto" => params.set("proto", &value()?.into())?,
            "--quality" => params.set("quality", &value()?.into())?,
            "--set" => {
                let kv = value()?;
                let (k, v) = kv.split_once('=').context("--set key=value")?;
                let v: serde_json::Value =
                    serde_json::from_str(v).unwrap_or_else(|_| v.to_owned().into());
                params.set(k, &v)?;
            }
            "--jitter" => jitter = true,
            "--no-legacy" => legacy = false,
            "--bench" => bench = true,
            "--dump" => dump = Some(value()?),
            _ => bail!(
                "usage: ambisim [--width 5120] [--scene NAME] [--preset P] [--proto drgb8|drgb16] \
                 [--quality fast|full] [--set key=value] [--jitter] [--no-legacy] [--bench] [--dump SCENE]"
            ),
        }
    }
    let profile = Profile::default();
    let opts = RunOpts {
        width,
        capture_jitter: jitter,
    };
    if bench {
        return run_bench(&params, &profile, width);
    }
    if let Some(name) = dump {
        let scene = Scene::by_name(&name).context("no such scene")?;
        let new = sim::run_new(scene, &params, &profile, opts);
        let old = sim::run_legacy(scene, opts);
        println!(
            "t,old10_r,old10_g,old10_b,new10_r,new10_g,new10_b,old20_l,new20_l,old30_l,new30_l"
        );
        for k in 0..new.frames.len() {
            let l = |c: [f32; 3]| lugn_ambilight::color::lin_to_oklab(c)[0];
            let (o, n) = (&old.frames[k], &new.frames[k]);
            println!(
                "{:.4},{:.4},{:.4},{:.4},{:.4},{:.4},{:.4},{:.4},{:.4},{:.4},{:.4}",
                k as f64 / sim::HZ,
                o[10][0],
                o[10][1],
                o[10][2],
                n[10][0],
                n[10][1],
                n[10][2],
                l(o[20]),
                l(n[20]),
                l(o[30]),
                l(n[30])
            );
        }
        return Ok(());
    }
    println!(
        "preset {} | proto {:?} | quality {:?} | width {width} | capture {}",
        params.preset,
        params.proto,
        params.quality,
        if jitter { "jittered 10-40 ms" } else { "60 Hz" }
    );
    println!(
        "{:<11} {:>4} | {:>7} {:>7} {:>8} {:>6} {:>6} {:>6} {:>7} {:>7} {:>6} {:>6}",
        "scene",
        "",
        "jitter",
        "p99",
        "steps/m",
        "rev/s",
        "monoRv",
        "on/off",
        "follow",
        "maxstep",
        "pkts",
        "gap_s"
    );
    for scene in scenes {
        let mut rows = Vec::new();
        if legacy {
            rows.push(("old", sim::run_legacy(scene, opts)));
        }
        rows.push(("new", sim::run_new(scene, &params, &profile, opts)));
        for (label, tr) in rows {
            let m = sim::metrics(scene, &tr);
            let extra = if scene == Scene::Flash {
                let (peak, back) = sim::flash_response(&tr);
                format!(" flash peak {peak:.0} back {back:.0} ms")
            } else if label == "new" {
                format!(
                    " box {:?} {:?}",
                    tr.final_box.map(|b| (b.x0, b.y0, b.x1, b.y1)),
                    tr.mapping
                )
            } else {
                String::new()
            };
            println!(
                "{:<11} {:>4} | {:>7.2} {:>7.1} {:>8.1} {:>6.2} {:>6.2} {:>6} {:>7.0} {:>7.0} {:>6} {:>6.2}{}",
                scene.name(),
                label,
                m.jitter,
                m.p99,
                m.steps_per_min,
                m.reversals,
                m.mono_reversals,
                m.on_off,
                m.follow_ms,
                m.max_step,
                tr.packets,
                tr.max_gap,
                extra
            );
        }
    }
    Ok(())
}

/// Cost of each stage per frame, both qualities: the band under the top edge of a
/// full-width picture (the worst case) and one line probe.
fn run_bench(params: &Params, profile: &Profile, width: usize) -> Result<()> {
    let height = width * 9 / 32;
    let mut buf = Vec::new();
    for quality in [Quality::Fast, Quality::Full] {
        let mut p = params.clone();
        p.quality = quality;
        let mut eye = Eye::new(width as u32, height as u32);
        let mut probe = Probe::new(width as u32, height as u32);
        let mut r = Renderer::new(p.clone(), profile.clone(), 40, false);
        let n = 600u32;
        let (mut a, mut tt, mut g, mut s, mut e, mut pr) = (0f64, 0f64, 0f64, 0f64, 0f64, 0f64);
        let mut band = (0, 0, 0, 0);
        let mut lines: Vec<Vec<u8>> = Vec::new();
        let mut deep = Deep::new();
        let mut cells: Vec<Vec<u8>> = Vec::new();
        let (mut du, mut dn, mut dpx) = (0f64, 0u32, 0u64);
        for k in 0..n {
            let t = f64::from(k) / 60.0;
            if k % 10 == 0 {
                let areas = probe.areas();
                lines.resize(areas.len(), Vec::new());
                for (ar, b) in areas.iter().zip(lines.iter_mut()) {
                    let ar = (ar.0 as usize, ar.1 as usize, ar.2 as usize, ar.3 as usize);
                    Scene::Grain.render_area(ar, width, height, t, u64::from(k), b);
                }
                let strips: Vec<Strip> = areas
                    .iter()
                    .zip(&lines)
                    .map(|(ar, b)| Strip {
                        data: b,
                        stride: ar.2 as usize * 4,
                        width: ar.2 as usize,
                        height: ar.3 as usize,
                        x0: ar.0 as usize,
                        screen_width: width,
                    })
                    .collect();
                let t0 = Instant::now();
                let pic = probe.update(
                    &strips,
                    t,
                    p.bar_threshold,
                    p.static_s,
                    p.area_shrink_s,
                    eye.allowed(profile),
                );
                pr += t0.elapsed().as_secs_f64() * 1e6;
                eye.set_picture(pic);
            }
            // Deep slices at 10 Hz.
            if let (0, Some(plan)) = (k % 6, eye.deep_plan(&p, profile)) {
                let areas = deep.next_areas(plan);
                cells.resize(areas.len(), Vec::new());
                for (ar, b) in areas.iter().zip(cells.iter_mut()) {
                    let ar = (ar.0 as usize, ar.1 as usize, ar.2 as usize, ar.3 as usize);
                    Scene::Grain.render_area(ar, width, height, t, u64::from(k), b);
                }
                let strips: Vec<Strip> = areas
                    .iter()
                    .zip(&cells)
                    .map(|(ar, b)| Strip {
                        data: b,
                        stride: ar.2 as usize * 4,
                        width: ar.2 as usize,
                        height: ar.3 as usize,
                        x0: ar.0 as usize,
                        screen_width: width,
                    })
                    .collect();
                deep.update(&strips, t, &p);
                du += f64::from(deep.us);
                dn += 1;
                dpx = areas.iter().map(|a| u64::from(a.2) * u64::from(a.3)).sum();
            }
            let (b, area) = eye.band(&p, profile);
            band = b;
            let (ax, ay, aw, ah) = (
                area.0 as usize,
                area.1 as usize,
                area.2 as usize,
                area.3 as usize,
            );
            Scene::Grain.render_area((ax, ay, aw, ah), width, height, t, u64::from(k), &mut buf);
            let strip = Strip {
                data: &buf,
                stride: aw * 4,
                width: aw,
                height: ah,
                x0: ax,
                screen_width: width,
            };
            let t0 = Instant::now();
            eye.measure(&strip, area, band, t, &p, profile, Some(&deep));
            r.observe_measurement(&eye.m);
            a += t0.elapsed().as_secs_f64() * 1e6;
            r.render(t, 1.0 / 60.0);
            tt += f64::from(r.times.temporal);
            g += f64::from(r.times.grade);
            s += f64::from(r.times.solve);
            e += f64::from(r.times.encode);
        }
        let nf = f64::from(n);
        let total = (a + tt + g + s + e) / nf;
        println!(
            "{quality:?}: analyse+sample {:.1} us | temporal {:.1} | grade {:.1} | solve {:.1} | calibrate+encode {:.1} | total {:.1} us/frame = {:.2} % of one core at 60 Hz (band {}x{} of a {width}x{height} screen) | line probe {:.0} us each ({} px) | deep round {:.0} us each ({} px in {} slices, {} phases)",
            a / nf,
            tt / nf,
            g / nf,
            s / nf,
            e / nf,
            total,
            total * 60.0 / 1e6 * 100.0,
            band.2,
            band.3,
            pr / f64::from(n / 10),
            probe.pixels(),
            du / f64::from(dn.max(1)),
            dpx,
            deep.last.len(),
            deep.plan.map_or(0, |pl| pl.phases),
        );
    }
    Ok(())
}
