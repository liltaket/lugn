//! `beatbench`: runs the music analysis on files, as it would run live, and
//! scores it against reference beats (a JSON file per track).
//!
//! ```sh
//! cargo run --release --features bench --bin beatbench -- track.mp3 [--ref track.json] [--skip 10] [--dump out.json]
//! ```
//!
//! The reference is `{"beats": [[seconds, position_in_bar], ...], "onsets": [seconds, ...]}`
//! (position 1 = downbeat). Scores: beat F-measure within 70 ms at the same
//! metrical level and at the best of half, double and off-beat levels,
//! downbeat F, the median beat error, and onset F of all drum and note events
//! within 50 ms. `--dump` writes every event and the state every 50 ms;
//! `--lgau` every datagram as sent (sender ms and hex, one per line).

use anyhow::{Context, Result, bail};
use lugn_ambilight::beat::{Analyser, EventType};
use serde_json::{Value, json};
use std::collections::HashSet;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

fn decode(path: &str) -> Result<(Vec<f32>, u32)> {
    let mut bytes = std::fs::read(path).with_context(|| format!("open {path}"))?;
    // Symphonia 0.5 errors with "out of bounds" on empty (0-byte) ID3v2 tags.
    if bytes.len() >= 10 && &bytes[..3] == b"ID3" && bytes[6..10] == [0, 0, 0, 0] {
        bytes.drain(..10);
    }
    let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
    {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions {
            enable_gapless: true,
            ..Default::default()
        },
        &MetadataOptions::default(),
    )?;
    let mut format = probed.format;
    let track = format.default_track().context("no audio track")?;
    let id = track.id;
    let rate = track.codec_params.sample_rate.context("no sample rate")?;
    let mut decoder =
        symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())?;
    let mut mono = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(symphonia::core::errors::Error::IoError(_)) => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
            Err(e) => return Err(e.into()),
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count();
        let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buf.copy_interleaved_ref(decoded);
        for frame in buf.samples().chunks(channels) {
            mono.push(frame.iter().sum::<f32>() / channels as f32);
        }
    }
    Ok((mono, rate))
}

/// Linear resampling to 48 kHz (enough for onset analysis).
fn to_48k(x: &[f32], rate: u32) -> Vec<f32> {
    if rate == 48_000 {
        return x.to_vec();
    }
    let ratio = rate as f64 / 48_000.0;
    let n = (x.len() as f64 / ratio) as usize;
    (0..n)
        .map(|i| {
            let p = i as f64 * ratio;
            let j = p.floor() as usize;
            let f = (p - j as f64) as f32;
            let a = x[j.min(x.len() - 1)];
            let b = x[(j + 1).min(x.len() - 1)];
            a + (b - a) * f
        })
        .collect()
}

fn f_measure(det: &[f64], truth: &[f64], tol: f64) -> f64 {
    let mut used = vec![false; det.len()];
    let mut hits = 0;
    for t in truth {
        let mut best: Option<(usize, f64)> = None;
        for (i, d) in det.iter().enumerate() {
            let e = (d - t).abs();
            if !used[i] && e <= tol && best.is_none_or(|(_, b)| e < b) {
                best = Some((i, e));
            }
        }
        if let Some((i, _)) = best {
            used[i] = true;
            hits += 1;
        }
    }
    let p = hits as f64 / det.len().max(1) as f64;
    let r = hits as f64 / truth.len().max(1) as f64;
    if p + r == 0.0 {
        0.0
    } else {
        2.0 * p * r / (p + r)
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut file = None;
    let mut reference = None;
    let mut dump = None;
    let mut odf_path: Option<String> = None;
    let mut lgau_path: Option<String> = None;
    let mut skip = 10.0f64;
    let mut lgau_out = String::new();
    let mut odf_out: Vec<f32> = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--ref" => reference = it.next().cloned(),
            "--dump" => dump = it.next().cloned(),
            "--odf" => odf_path = it.next().cloned(),
            "--lgau" => lgau_path = it.next().cloned(),
            "--skip" => {
                skip = it
                    .next()
                    .context("--skip requires seconds")?
                    .parse()
                    .context("invalid --skip value")?;
            }
            s if !s.starts_with("--") => file = Some(s.to_string()),
            other => bail!("unknown argument {other}"),
        }
    }
    let file = file.context(
        "usage: beatbench FILE [--ref REF.json] [--skip SECONDS] [--dump OUT.json] [--odf OUT.bin] [--lgau OUT.txt]",
    )?;
    let (mono, rate) = decode(&file)?;
    let x = to_48k(&mono, rate);
    let secs = x.len() as f64 / 48_000.0;

    let started = std::time::Instant::now();
    let mut a = Analyser::new();
    let mut seen = HashSet::new();
    let mut events = Vec::new();
    let mut beat_conf: Vec<(f64, f32)> = Vec::new();
    let mut beat_diag: Vec<Value> = Vec::new();
    let mut states = Vec::new();
    let mut leads = Vec::new();
    let mut frame = 0u64;
    let mut last_number = 0u32;
    let mut last_bar = 0u32;
    let mut bar_diag: Vec<Value> = Vec::new();
    let mut seq = 0u16;
    for chunk in x.chunks(240) {
        a.feed(chunk, |a| {
            frame += 1;
            if odf_path.is_some() {
                let o = a.odfs();
                odf_out.extend([o.kick, o.snare, o.hat, o.note, o.beat]);
                odf_out.extend(o.band8);
                odf_out.extend(o.lin);
                odf_out.extend(a.rise());
                odf_out.extend([o.beat_body, o.beat_attack]);
            }
            for e in a.events() {
                if seen.insert(e.id) {
                    events.push(*e);
                    if matches!(e.kind, EventType::Beat | EventType::Downbeat) {
                        beat_conf.push((e.t_ms / 1_000.0, a.state().beat_confidence));
                    }
                }
            }
            if a.last_grid_beat.0 != last_number {
                last_number = a.last_grid_beat.0;
                let st = a.state();
                beat_diag.push(json!({"t": a.last_grid_beat.1 / 1_000.0, "conf": st.beat_confidence, "bpm": st.bpm, "bar": st.bar_confidence, "terms": a.beat_diag().to_vec(), "factors": a.beat_factors().to_vec()}));
            }
            if a.bar_diag.0 != last_bar {
                last_bar = a.bar_diag.0;
                let (n, t, f, ph) = a.bar_diag;
                bar_diag.push(json!({"n": n, "t": t / 1_000.0, "f": f.to_vec(), "phase": ph}));
            }
            if frame.is_multiple_of(2) {
                seq = seq.wrapping_add(1);
                let p = a.packet(seq);
                if lgau_path.is_some() {
                    let hex: String = p.iter().map(|b| format!("{b:02x}")).collect();
                    lgau_out.push_str(&format!("{:.1} {hex}\n", a.now_ms()));
                }
            }
            if frame.is_multiple_of(10) {
                let s = a.state();
                if s.beat_confidence > 0.35 {
                    leads.push(s.next_beat_ms - s.now_ms);
                }
                states.push(s);
            }
        });
    }
    let cpu = started.elapsed().as_secs_f64();
    if let Some(p) = &lgau_path {
        // One line per datagram (every 10 ms): sender ms, then the bytes in hex.
        std::fs::write(p, &lgau_out)?;
    }
    if let Some(p) = &odf_path {
        // Little-endian f32 rows: kick snare hat note beat band8[8] lin[4] rise[bands]
        // beat_body beat_attack.
        let bytes: Vec<u8> = odf_out.iter().flat_map(|v| v.to_le_bytes()).collect();
        std::fs::write(p, bytes)?;
        eprintln!("odf row length {}", odf_out.len() as u64 / frame.max(1));
    }

    let beats: Vec<f64> = events
        .iter()
        .filter(|e| matches!(e.kind, EventType::Beat | EventType::Downbeat))
        .map(|e| e.t_ms / 1_000.0)
        .collect();
    let downs: Vec<f64> = events
        .iter()
        .filter(|e| e.kind == EventType::Downbeat)
        .map(|e| e.t_ms / 1_000.0)
        .collect();
    let count = |k: EventType| events.iter().filter(|e| e.kind == k).count() as f64 / secs;
    let conf_mean =
        states.iter().map(|s| s.beat_confidence as f64).sum::<f64>() / states.len().max(1) as f64;
    let trusted = states.iter().filter(|s| s.beat_confidence >= 0.35).count() as f64
        / states.len().max(1) as f64;
    let mut bpms: Vec<f32> = states
        .iter()
        .filter(|s| s.beat_confidence >= 0.35)
        .map(|s| s.bpm)
        .collect();
    bpms.sort_by(f32::total_cmp);
    let bpm_med = bpms.get(bpms.len() / 2).copied().unwrap_or(0.0);
    leads.sort_by(f64::total_cmp);
    let lead_med = leads.get(leads.len() / 2).copied().unwrap_or(0.0);

    println!("{file}");
    println!(
        "  {secs:.0} s, analysed in {cpu:.2} s ({:.0}x real time); tempo {bpm_med:.1} BPM (median while trusted), trusted {:.0} % of the time, mean confidence {conf_mean:.2}, next beat known {lead_med:.0} ms ahead (median)",
        secs / cpu,
        trusted * 100.0
    );
    println!(
        "  events/s: kick {:.2} snare {:.2} hat {:.2} note {:.2} drop {:.3}; beats {}",
        count(EventType::Kick),
        count(EventType::Snare),
        count(EventType::Hat),
        count(EventType::Note),
        count(EventType::Drop),
        beats.len()
    );

    if let Some(r) = reference {
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&r)?)?;
        let ref_beats: Vec<(f64, i64)> = v["beats"]
            .as_array()
            .context("beats")?
            .iter()
            .map(|b| (b[0].as_f64().unwrap_or(0.0), b[1].as_i64().unwrap_or(0)))
            .collect();
        // Skip the opening warm-up (default 10 s): the tracker needs time, as does a listener.
        let from = skip;
        let truth: Vec<f64> = ref_beats
            .iter()
            .map(|b| b.0)
            .filter(|t| *t >= from)
            .collect();
        let det: Vec<f64> = beats.iter().copied().filter(|t| *t >= from).collect();
        let tol = 0.07;
        let same = f_measure(&det, &truth, tol);
        let half_a: Vec<f64> = truth.iter().step_by(2).copied().collect();
        let half_b: Vec<f64> = truth.iter().skip(1).step_by(2).copied().collect();
        let mut double = truth.clone();
        for w in truth.windows(2) {
            double.push((w[0] + w[1]) / 2.0);
        }
        double.sort_by(f64::total_cmp);
        let offbeat: Vec<f64> = truth.windows(2).map(|w| (w[0] + w[1]) / 2.0).collect();
        let levels = [
            ("same", same),
            (
                "half",
                f_measure(&det, &half_a, tol).max(f_measure(&det, &half_b, tol)),
            ),
            ("double", f_measure(&det, &double, tol)),
            ("off-beat", f_measure(&det, &offbeat, tol)),
        ];
        let (best_name, best) = levels
            .iter()
            .fold(("", 0.0), |acc, l| if l.1 > acc.1 { *l } else { acc });
        let mut errs: Vec<f64> = det
            .iter()
            .filter_map(|d| {
                let set = match best_name {
                    "half" | "same" => &truth,
                    _ => &double,
                };
                set.iter()
                    .map(|t| (d - t) * 1_000.0)
                    .min_by(|a, b| a.abs().total_cmp(&b.abs()))
            })
            .filter(|e| e.abs() < 100.0)
            .collect();
        errs.sort_by(f64::total_cmp);
        let med_err = errs.get(errs.len() / 2).copied().unwrap_or(f64::NAN);
        let ref_down: Vec<f64> = ref_beats
            .iter()
            .filter(|b| b.1 == 1 && b.0 >= from)
            .map(|b| b.0)
            .collect();
        let det_down: Vec<f64> = downs.iter().copied().filter(|t| *t >= from).collect();
        let down_f = f_measure(&det_down, &ref_down, tol);
        let ref_bpm = {
            let mut ibi: Vec<f64> = ref_beats.windows(2).map(|w| w[1].0 - w[0].0).collect();
            ibi.sort_by(f64::total_cmp);
            60.0 / ibi.get(ibi.len() / 2).copied().unwrap_or(0.5)
        };
        let onsets: Vec<f64> = v["onsets"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_f64())
                    .filter(|t| *t >= from)
                    .collect()
            })
            .unwrap_or_default();
        let ours: Vec<f64> = events
            .iter()
            .filter(|e| {
                matches!(
                    e.kind,
                    EventType::Kick | EventType::Snare | EventType::Hat | EventType::Note
                )
            })
            .map(|e| e.t_ms / 1_000.0)
            .filter(|t| *t >= from)
            .collect();
        let onset_f = f_measure(&ours, &onsets, 0.05);
        // For lights the question is simpler: does a flash land on a beat?
        let all_ref: Vec<f64> = ref_beats.iter().map(|b| b.0).collect();
        let on_beat = det
            .iter()
            .filter(|d| all_ref.iter().any(|t| (*d - t).abs() <= tol))
            .count() as f64
            / det.len().max(1) as f64;
        let kicks_on: Vec<f64> = events
            .iter()
            .filter(|e| matches!(e.kind, EventType::Kick | EventType::Snare))
            .map(|e| e.t_ms / 1_000.0)
            .filter(|t| *t >= from)
            .collect();
        let mut on_err: Vec<f64> = ours
            .iter()
            .filter_map(|d| {
                onsets
                    .iter()
                    .map(|t| (d - t) * 1_000.0)
                    .min_by(|a, b| a.abs().total_cmp(&b.abs()))
            })
            .filter(|e| e.abs() < 50.0)
            .collect();
        on_err.sort_by(f64::total_cmp);
        let drum_grid = kicks_on
            .iter()
            .filter(|d| {
                let mut g = double.clone();
                g.extend(all_ref.iter());
                g.iter().any(|t| (*d - t).abs() <= 0.05)
            })
            .count() as f64
            / kicks_on.len().max(1) as f64;
        let trusted_beats: Vec<f64> = beat_conf
            .iter()
            .filter(|b| b.0 >= from && b.1 >= 0.35)
            .map(|b| b.0)
            .collect();
        let trusted_on = trusted_beats
            .iter()
            .filter(|d| all_ref.iter().any(|t| (*d - t).abs() <= tol))
            .count() as f64
            / trusted_beats.len().max(1) as f64;
        let span = all_ref.last().copied().unwrap_or(0.0) - from;
        let covered =
            (trusted_beats.len() as f64 * 60.0 / bpm_med.max(1.0) as f64 / span.max(1.0)).min(1.0);
        println!(
            "  trusted flashes on a beat {:.0} % (covering {:.0} % of the music after {from:.0} s)",
            trusted_on * 100.0,
            covered * 100.0
        );
        println!(
            "  flashes on a beat {:.0} %; kick/snare on the 8th grid {:.0} %; onset median error {:+.0} ms",
            on_beat * 100.0,
            drum_grid * 100.0,
            on_err.get(on_err.len() / 2).copied().unwrap_or(f64::NAN)
        );
        println!(
            "  vs reference ({ref_bpm:.1} BPM): beat F same level {same:.3}, best {best:.3} ({best_name}); median error {med_err:+.0} ms; downbeat F {down_f:.3}; onset F {onset_f:.3}"
        );
        for (name, f) in levels {
            print!("    {name} {f:.3}");
        }
        println!();
    }
    if let Some(path) = dump {
        let ev: Vec<Value> = events
            .iter()
            .map(|e| json!({"t": e.t_ms / 1_000.0, "kind": format!("{:?}", e.kind), "strength": e.strength}))
            .collect();
        let st: Vec<Value> = states
            .iter()
            .step_by(1)
            .map(|s| json!({"t": s.now_ms / 1_000.0, "bpm": s.bpm, "conf": s.beat_confidence, "bar": s.bar_confidence, "energy": s.energy, "build": s.build}))
            .collect();
        std::fs::write(
            &path,
            serde_json::to_string(
                &json!({"events": ev, "states": st, "beats": beat_diag, "bar": bar_diag}),
            )?,
        )?;
    }
    Ok(())
}
