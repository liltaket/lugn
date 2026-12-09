//! Synthetic music with known times: kicks, snares, hats, a bass line that
//! must not count as kicks, pads, tempo changes.

use super::*;

struct Rng(u32);
impl Rng {
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 9) as f32 / 8_388_608.0 * 2.0 - 1.0
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Hit {
    Kick,
    Snare,
    Hat,
    Bass(f32),
    Sub(f32),
    Chord(usize),
}

fn render(hits: &[(f64, Hit)], secs: f64, pad: bool) -> Vec<f32> {
    let n = (secs * RATE as f64) as usize;
    let mut out = vec![0.0f32; n];
    let mut rng = Rng(7);
    let chords = [[0, 4, 7], [5, 9, 12], [7, 11, 14], [-3, 0, 4]];
    for &(t, hit) in hits {
        let start = (t * RATE as f64) as usize;
        match hit {
            Hit::Kick => {
                let mut ph = 0.0f32;
                for i in 0..(0.25 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    let f = 50.0 + 90.0 * (-tt / 0.03).exp();
                    ph += 2.0 * std::f32::consts::PI * f / RATE;
                    let click = if tt < 0.004 {
                        rng.next() * 0.3 * (1.0 - tt / 0.004)
                    } else {
                        0.0
                    };
                    let v = 0.8 * ph.sin() * (-tt / 0.12).exp() + click;
                    if let Some(o) = out.get_mut(start + i) {
                        *o += v;
                    }
                }
            }
            Hit::Snare => {
                for i in 0..(0.2 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    let tone = (2.0 * std::f32::consts::PI * 190.0 * tt).sin() * (-tt / 0.04).exp();
                    let noise = rng.next() * (-tt / 0.07).exp();
                    if let Some(o) = out.get_mut(start + i) {
                        *o += 0.35 * tone + 0.35 * noise;
                    }
                }
            }
            Hit::Hat => {
                let mut prev = 0.0;
                for i in 0..(0.05 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    let x = rng.next();
                    let hp = x - prev;
                    prev = x;
                    if let Some(o) = out.get_mut(start + i) {
                        *o += 0.12 * hp * (-tt / 0.015).exp();
                    }
                }
            }
            Hit::Bass(f) => {
                // A soft saw note, 200 ms, no click: a bass line, not a kick.
                let mut ph = 0.0f32;
                for i in 0..(0.2 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    ph = (ph + f / RATE) % 1.0;
                    let env = (tt / 0.015).min(1.0) * (1.0 - tt / 0.2);
                    if let Some(o) = out.get_mut(start + i) {
                        *o += 0.3 * (2.0 * ph - 1.0) * env;
                    }
                }
            }
            Hit::Sub(f) => {
                // A sine sub bass, 200 ms: no harmonics above the bass register.
                for i in 0..(0.2 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    let env = (tt / 0.015).min(1.0) * (1.0 - tt / 0.2);
                    if let Some(o) = out.get_mut(start + i) {
                        *o += 0.4 * (std::f32::consts::TAU * f * tt).sin() * env;
                    }
                }
            }
            Hit::Chord(c) => {
                // Held for most of a bar, like a pad or a guitar chord.
                for i in 0..(1.9 * RATE) as usize {
                    let tt = i as f32 / RATE;
                    let env = (tt / 0.005).min(1.0) * (-tt / 1.5).exp() * (1.0 - tt / 1.9);
                    let mut v = 0.0;
                    for semi in chords[c % 4] {
                        let f = 261.6 * 2f32.powf(semi as f32 / 12.0);
                        v += (2.0 * std::f32::consts::PI * f * tt).sin();
                    }
                    if let Some(o) = out.get_mut(start + i) {
                        *o += 0.08 * v * env;
                    }
                }
            }
        }
    }
    if pad {
        for (i, o) in out.iter_mut().enumerate() {
            let t = i as f32 / RATE;
            let lfo = 0.5 + 0.5 * (0.3 * t).sin();
            *o += 0.05
                * lfo
                * ((2.0 * std::f32::consts::PI * 220.0 * t).sin()
                    + (2.0 * std::f32::consts::PI * 277.2 * t).sin());
        }
    }
    out
}

/// Four-on-the-floor-ish pop pattern: kick 1 and 3, snare 2 and 4, hats on
/// eighths, an off-beat bass line, a chord per bar.
type Song = (Vec<(f64, Hit)>, Vec<(f64, u32)>);

fn song(bpm: f64, secs: f64, bass: bool) -> Song {
    let beat = 60.0 / bpm;
    let mut hits = Vec::new();
    let mut beats = Vec::new();
    let mut i = 0u32;
    let mut t = 0.5;
    while t < secs - 0.3 {
        let pos = i % 4;
        beats.push((t, pos));
        if pos == 0 || pos == 2 {
            hits.push((t, Hit::Kick));
        } else {
            hits.push((t, Hit::Snare));
        }
        hits.push((t, Hit::Hat));
        hits.push((t + beat / 2.0, Hit::Hat));
        if bass {
            hits.push((
                t + beat / 2.0,
                Hit::Bass(55.0 * if pos.is_multiple_of(2) { 1.0 } else { 1.5 }),
            ));
        }
        if pos == 0 {
            hits.push((t, Hit::Chord((i / 4) as usize)));
        }
        i += 1;
        t += beat;
    }
    (hits, beats)
}

struct Run {
    events: Vec<Event>,
    beats: Vec<(f64, EventType, f64)>,
    states: Vec<State>,
}

fn analyse(samples: &[f32]) -> Run {
    let mut a = Analyser::new();
    let mut seen = std::collections::HashSet::new();
    let mut run = Run {
        events: Vec::new(),
        beats: Vec::new(),
        states: Vec::new(),
    };
    let mut frame = 0u64;
    a.feed(samples, |a| {
        frame += 1;
        for e in a.events() {
            if seen.insert(e.id) {
                run.events.push(*e);
                if matches!(e.kind, EventType::Beat | EventType::Downbeat) {
                    run.beats.push((e.t_ms, e.kind, a.now_ms()));
                }
            }
        }
        if frame.is_multiple_of(20) {
            run.states.push(a.state());
        }
    });
    run
}

/// F-measure of detections against truth within `tol` ms.
fn f_measure(det: &[f64], truth: &[f64], tol: f64) -> f64 {
    let mut used = vec![false; det.len()];
    let mut hits = 0;
    for t in truth {
        if let Some((i, _)) = det
            .iter()
            .enumerate()
            .filter(|(i, d)| !used[*i] && (*d - t).abs() <= tol)
            .min_by(|a, b| (a.1 - t).abs().total_cmp(&(b.1 - t).abs()))
        {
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

fn times(events: &[Event], kind: EventType, from_ms: f64) -> Vec<f64> {
    events
        .iter()
        .filter(|e| e.kind == kind && e.t_ms >= from_ms)
        .map(|e| e.t_ms)
        .collect()
}

fn truth(hits: &[(f64, Hit)], kind: Hit, from_ms: f64) -> Vec<f64> {
    hits.iter()
        .filter(|(t, h)| *h == kind && t * 1_000.0 >= from_ms)
        .map(|(t, _)| t * 1_000.0)
        .collect()
}

#[test]
fn detection_time_matches_the_sound() {
    let hits: Vec<(f64, Hit)> = (0..20).map(|i| (0.5 + i as f64 * 0.5, Hit::Kick)).collect();
    let run = analyse(&render(&hits, 11.0, false));
    let det = times(&run.events, EventType::Kick, 0.0);
    assert_eq!(det.len(), 20, "{det:?}");
    let mean: f64 = det
        .iter()
        .zip(&hits)
        .map(|(d, (t, _))| d - t * 1_000.0)
        .sum::<f64>()
        / 20.0;
    assert!(
        mean.abs() < 4.0,
        "detections are {mean:.1} ms off on average"
    );
}

#[test]
fn drums_are_told_apart_and_the_bass_line_is_not_a_kick() {
    let (hits, _) = song(120.0, 20.0, true);
    let run = analyse(&render(&hits, 20.0, false));
    let from = 2_000.0;
    let fk = f_measure(
        &times(&run.events, EventType::Kick, from),
        &truth(&hits, Hit::Kick, from),
        30.0,
    );
    let fs = f_measure(
        &times(&run.events, EventType::Snare, from),
        &truth(&hits, Hit::Snare, from),
        30.0,
    );
    let fh = f_measure(
        &times(&run.events, EventType::Hat, from),
        &truth(&hits, Hit::Hat, from),
        30.0,
    );
    assert!(fk > 0.9, "kick F {fk:.2}");
    assert!(fs > 0.85, "snare F {fs:.2}");
    assert!(fh > 0.8, "hat F {fh:.2}");
}

#[test]
fn the_beat_is_found_and_announced_ahead() {
    for bpm in [96.0, 120.0, 128.0, 174.0] {
        let (hits, beats) = song(bpm, 24.0, true);
        let run = analyse(&render(&hits, 24.0, true));
        let from = 6_000.0;
        let truth: Vec<f64> = beats
            .iter()
            .map(|b| b.0 * 1_000.0)
            .filter(|t| *t >= from)
            .collect();
        let det: Vec<f64> = run
            .beats
            .iter()
            .map(|b| b.0)
            .filter(|t| *t >= from)
            .collect();
        // Metrical level may be half or double.
        let half: Vec<f64> = truth.iter().step_by(2).copied().collect();
        let half2: Vec<f64> = truth.iter().skip(1).step_by(2).copied().collect();
        let mut double = truth.clone();
        let p = 60_000.0 / bpm;
        double.extend(truth.iter().map(|t| t + p / 2.0));
        double.sort_by(f64::total_cmp);
        let f = [&truth, &half, &half2, &double]
            .iter()
            .map(|t| f_measure(&det, t, 70.0))
            .fold(0.0, f64::max);
        let late = run.states.last().unwrap();
        assert!(f > 0.9, "{bpm} BPM: beat F {f:.2}, tempo {}", late.bpm);
        assert!(
            late.beat_confidence > 0.4,
            "{bpm} BPM: confidence {}",
            late.beat_confidence
        );
    }
}

#[test]
fn the_next_beat_is_known_well_before_it_sounds() {
    let (hits, beats) = song(120.0, 20.0, true);
    let samples = render(&hits, 20.0, false);
    let mut a = Analyser::new();
    let mut leads = Vec::new();
    let truth: Vec<f64> = beats.iter().map(|b| b.0 * 1_000.0).collect();
    a.feed(&samples, |a| {
        let s = a.state();
        if s.now_ms < 8_000.0 || s.beat_confidence < 0.3 {
            return;
        }
        // How far ahead the coming beat was announced, when it was right.
        if let Some(t) = truth.iter().find(|t| (*t - s.next_beat_ms).abs() < 25.0) {
            leads.push(t - s.now_ms);
        }
    });
    let max_lead = leads.iter().cloned().fold(0.0, f64::max);
    assert!(max_lead > 200.0, "lead {max_lead:.0} ms");
}

#[test]
fn the_downbeat_follows_chords_and_drums() {
    let (hits, beats) = song(120.0, 30.0, false);
    let run = analyse(&render(&hits, 30.0, false));
    let downs: Vec<f64> = run
        .beats
        .iter()
        .filter(|b| b.1 == EventType::Downbeat && b.0 > 15_000.0)
        .map(|b| b.0)
        .collect();
    let truth: Vec<f64> = beats
        .iter()
        .filter(|b| b.1 == 0 && b.0 > 15.0)
        .map(|b| b.0 * 1_000.0)
        .collect();
    let f = f_measure(&downs, &truth, 70.0);
    assert!(f > 0.8, "downbeat F {f:.2} ({} found)", downs.len());
}

/// Four on the floor says nothing about the bar, and there are no chords:
/// the sub bass alone, a new note each bar, marks the first beat.
#[test]
fn the_downbeat_follows_the_bass_note() {
    let beat = 60.0 / 124.0;
    let roots = [55.0, 73.4, 82.4, 65.4];
    let mut hits = Vec::new();
    let mut truth = Vec::new();
    let mut i = 0usize;
    let mut t = 0.5;
    while t < 39.5 {
        hits.push((t, Hit::Kick));
        hits.push((t + beat / 2.0, Hit::Hat));
        let root = roots[(i / 4) % 4];
        hits.push((t, Hit::Sub(root)));
        hits.push((t + beat / 2.0, Hit::Sub(root)));
        if i.is_multiple_of(4) && t > 20.0 {
            truth.push(t * 1_000.0);
        }
        i += 1;
        t += beat;
    }
    let run = analyse(&render(&hits, 40.0, false));
    let downs: Vec<f64> = run
        .beats
        .iter()
        .filter(|b| b.1 == EventType::Downbeat && b.0 > 20_000.0)
        .map(|b| b.0)
        .collect();
    let f = f_measure(&downs, &truth, 70.0);
    assert!(f > 0.8, "downbeat F {f:.2} ({} found)", downs.len());
}

#[test]
fn a_pad_alone_has_no_trusted_beat() {
    let run = analyse(&render(&[], 15.0, true));
    let late = run.states.last().unwrap();
    assert!(late.beat_confidence < 0.2, "{}", late.beat_confidence);
    assert!(
        run.events
            .iter()
            .filter(|e| matches!(e.kind, EventType::Kick | EventType::Snare))
            .count()
            <= 2
    );
}

#[test]
fn slow_ballad_stays_at_true_tempo() {
    let (hits, beats) = song(72.0, 28.0, false);
    let run = analyse(&render(&hits, 28.0, true));
    let late = run.states.last().unwrap();
    assert!(
        (late.bpm - 72.0).abs() < 3.0,
        "slow 72 BPM ballad drifted/doubled to {:.1} BPM",
        late.bpm
    );
    let from = 8_000.0;
    let truth: Vec<f64> = beats
        .iter()
        .map(|b| b.0 * 1_000.0)
        .filter(|t| *t >= from)
        .collect();
    let det: Vec<f64> = run
        .beats
        .iter()
        .map(|b| b.0)
        .filter(|t| *t >= from)
        .collect();
    let f = f_measure(&det, &truth, 70.0);
    assert!(f > 0.9, "72 BPM ballad beat F {f:.2}");
    assert!(late.beat_confidence > 0.4, "conf {}", late.beat_confidence);
}

#[test]
fn syncopated_offbeat_bass_does_not_flip_the_grid() {
    // Modern dark-pop groove: 107 BPM, snare on 2 and 4, kick on 1, strong
    // syncopated low hit on the off-beat after 1.
    let bpm = 107.0;
    let beat = 60.0 / bpm;
    let mut hits = Vec::new();
    let mut beats = Vec::new();
    let mut t = 0.5;
    let mut i = 0u32;
    while t < 24.0 - 0.3 {
        let pos = i % 4;
        beats.push((t, pos));
        if pos == 0 {
            hits.push((t, Hit::Kick));
            hits.push((t + beat / 2.0, Hit::Kick));
            hits.push((t + beat / 2.0, Hit::Bass(55.0)));
        } else if pos == 1 || pos == 3 {
            hits.push((t, Hit::Snare));
        } else {
            hits.push((t, Hit::Bass(65.4)));
        }
        hits.push((t, Hit::Hat));
        i += 1;
        t += beat;
    }
    let run = analyse(&render(&hits, 24.0, true));
    let from = 8_000.0;
    let truth: Vec<f64> = beats
        .iter()
        .map(|b| b.0 * 1_000.0)
        .filter(|t| *t >= from)
        .collect();
    let det: Vec<f64> = run
        .beats
        .iter()
        .map(|b| b.0)
        .filter(|t| *t >= from)
        .collect();
    let f = f_measure(&det, &truth, 70.0);
    assert!(f > 0.9, "syncopated pop beat F {f:.2}");
}

#[test]
fn rubato_tempo_drift_drops_confidence() {
    // Chords and sparse hits whose spacing wanders irregularly between 0.35 s and 0.95 s.
    let mut hits = Vec::new();
    let mut t = 0.5;
    let mut i = 0usize;
    let intervals = [0.42, 0.78, 0.36, 0.91, 0.53, 0.84, 0.39, 0.72, 0.61, 0.95];
    while t < 22.0 {
        hits.push((t, Hit::Chord(i % 4)));
        if i.is_multiple_of(2) {
            hits.push((t, Hit::Bass(65.0)));
        }
        t += intervals[i % intervals.len()];
        i += 1;
    }
    let run = analyse(&render(&hits, 22.0, true));
    let trusted_after_6s = run
        .states
        .iter()
        .filter(|s| s.now_ms >= 6_000.0 && s.beat_confidence >= 0.35)
        .count();
    let total_after_6s = run.states.iter().filter(|s| s.now_ms >= 6_000.0).count();
    let share = trusted_after_6s as f64 / total_after_6s.max(1) as f64;
    assert!(
        share < 0.25,
        "rubato sequence trusted {:.0} % of the time",
        share * 100.0
    );
}

/// Runs the tracker alone on an onset function with a pulse at each of
/// `hits` (100 fps frames, height); returns the beats' frames.
fn track(hits: &[(usize, f32)], frames: usize) -> (Vec<f64>, tracker::Tracker) {
    let mut odf = vec![0.02f32; frames];
    for &(f, v) in hits {
        if let Some(o) = odf.get_mut(f) {
            *o = v;
        }
        if let Some(o) = odf.get_mut(f + 1) {
            *o = v * 0.4;
        }
    }
    let mut t = tracker::Tracker::new();
    let beats = odf
        .iter()
        .filter_map(|&v| t.push(v).map(|b| b.frame))
        .collect();
    (beats, t)
}

/// Share of `beats` in `from..to` within 4 frames of the grid `start + k * period`.
fn on_grid(beats: &[f64], from: f64, to: f64, start: f64, period: f64) -> f64 {
    let inside: Vec<f64> = beats
        .iter()
        .copied()
        .filter(|b| *b >= from && *b < to)
        .collect();
    let hit = inside
        .iter()
        .filter(|b| {
            let d = (*b - start).rem_euclid(period);
            d.min(period - d) <= 4.0
        })
        .count();
    hit as f64 / inside.len().max(1) as f64
}

#[test]
fn an_established_grid_outlasts_an_off_beat_passage() {
    // 120 BPM for 30 s, then 12 s in which the drums thin out and a stab on
    // every off-beat is more than twice as strong as what is left on the
    // beats, then back.
    let mut hits = Vec::new();
    for k in 0..200usize {
        let f = 50 + k * 50;
        let thin = (3_000..4_200).contains(&f);
        if thin {
            hits.push((f, 0.6));
            hits.push((f + 25, 1.4));
        } else {
            hits.push((f, if k % 2 == 0 { 1.6 } else { 1.3 }));
            if k % 4 == 2 {
                hits.push((f + 25, 1.2));
            }
        }
    }
    let (beats, t) = track(&hits, 6_000);
    let through = on_grid(&beats, 1_000.0, 6_000.0, 50.0, 50.0);
    assert!(through > 0.97, "on the old grid {through:.2}");
    let n = beats.iter().filter(|b| **b >= 1_000.0).count();
    assert!((98..=102).contains(&n), "{n} beats in 50 s at 120 BPM");
    assert!(t.confidence > 0.5, "confidence {}", t.confidence);
}

#[test]
fn an_established_grid_keeps_its_level() {
    // 75 BPM with a clear pulse, then eighth notes as strong as the beats:
    // the grid stays at 75 and does not double.
    let mut hits = Vec::new();
    for k in 0..75usize {
        let f = 40 + k * 80;
        hits.push((f, 1.5));
        if f >= 2_800 {
            hits.push((f + 40, 1.5));
        }
    }
    let (beats, t) = track(&hits, 6_000);
    let late: Vec<f64> = beats.iter().copied().filter(|b| *b >= 3_600.0).collect();
    assert!(
        (28..=32).contains(&late.len()),
        "{} beats in 24 s at 75 BPM",
        late.len()
    );
    assert!(on_grid(&beats, 3_600.0, 6_000.0, 40.0, 80.0) > 0.95);
    assert!((t.bpm - 75.0).abs() < 2.0, "{} BPM", t.bpm);
}

#[test]
fn a_new_tempo_is_followed() {
    // 120 BPM for 30 s, then 150 BPM at once (no silence between).
    let mut hits = Vec::new();
    let mut f = 50usize;
    while f < 6_000 {
        hits.push((f, 1.5));
        f += if f < 3_000 { 50 } else { 40 };
    }
    let (beats, t) = track(&hits, 6_000);
    assert!((t.bpm - 150.0).abs() < 3.0, "{} BPM", t.bpm);
    // Within 8 s the beats are the new song's.
    let late: Vec<f64> = beats.iter().copied().filter(|b| *b >= 3_800.0).collect();
    let ibi_ok = late
        .windows(2)
        .filter(|w| ((w[1] - w[0]) - 40.0).abs() <= 3.0)
        .count();
    assert!(
        ibi_ok as f64 >= 0.9 * (late.len() - 1) as f64,
        "{ibi_ok} of {} intervals at the new tempo",
        late.len() - 1
    );
    assert!(t.confidence > 0.5, "confidence {}", t.confidence);
}

/// Kick and snare on alternate beats from 0.5 s, hats on each of `div`
/// even parts of the beat (`gain` hits each); returns the beat times (ms).
fn drums_and_hats(
    hits: &mut Vec<(f64, Hit)>,
    bpm: f64,
    secs: f64,
    div: usize,
    gain: usize,
) -> Vec<f64> {
    let beat = 60.0 / bpm;
    let mut truth = Vec::new();
    let mut t = 0.5;
    let mut i = 0;
    while t < secs - 0.5 {
        truth.push(t * 1_000.0);
        hits.push((t, if i % 2 == 0 { Hit::Kick } else { Hit::Snare }));
        for s in 0..div {
            for _ in 0..gain {
                hits.push((t + beat * s as f64 / div as f64, Hit::Hat));
            }
        }
        i += 1;
        t += beat;
    }
    truth
}

#[test]
fn sixteenth_hats_do_not_double_the_pulse() {
    // 90 BPM, kick and snare on the beats, hats on every sixteenth: the
    // model locks at 180 (every eighth has an onset, every sixteenth is
    // allowed for), but every other of its beats carries a hat only.
    let mut hits = Vec::new();
    let truth = drums_and_hats(&mut hits, 90.0, 40.0, 4, 1);
    let run = analyse(&render(&hits, 40.0, true));
    let from = 20_000.0;
    let late = run.states.iter().find(|s| s.now_ms >= from).unwrap();
    assert!((late.bpm - 90.0).abs() < 3.0, "{:.1} BPM at 20 s", late.bpm);
    let det: Vec<f64> = run
        .beats
        .iter()
        .map(|b| b.0)
        .filter(|t| *t >= from)
        .collect();
    let truth: Vec<f64> = truth.into_iter().filter(|t| *t >= from).collect();
    let f = f_measure(&det, &truth, 40.0);
    assert!(
        f > 0.95,
        "beat F at the pulse {f:.2} ({} beats for {})",
        det.len(),
        truth.len()
    );
    let end = run.states.last().unwrap();
    assert!(
        end.beat_confidence > 0.5,
        "confidence {}",
        end.beat_confidence
    );
    assert!(
        (end.bpm - 90.0).abs() < 3.0,
        "{:.1} BPM at the end",
        end.bpm
    );
}

#[test]
fn a_triple_feel_is_not_trusted_in_twos() {
    // 12/8: three hats to the beat. Two of them make a pulse at 1.5 times
    // the tempo, which the model cannot tell from a straight beat with
    // eighth notes; the accents can (they come every third hat).
    for bpm in [100.0f64, 112.0, 120.0] {
        let mut hits = Vec::new();
        drums_and_hats(&mut hits, bpm, 40.0, 3, 2);
        let run = analyse(&render(&hits, 40.0, true));
        let late: Vec<&State> = run.states.iter().filter(|s| s.now_ms > 12_000.0).collect();
        let wrong = late
            .iter()
            .filter(|s| {
                let r = s.bpm as f64 / bpm;
                s.beat_confidence >= 0.35 && (r - 1.0).abs() > 0.05 && (r - 0.5).abs() > 0.03
            })
            .count();
        assert!(
            (wrong as f64) < 0.1 * late.len() as f64,
            "{bpm} BPM in 12/8: trusted at another tempo in {wrong} of {} states",
            late.len()
        );
    }
}

/// Runs the tracker on kicks (body) and snares (attack) on alternate
/// beats `period` frames apart, with a hat of the same height (neither body
/// nor attack to speak of) on each of the `hats` even parts between two
/// beats; returns the beats given out, and the tracker.
fn kick_snare_and_hats(period: usize, hats: usize, frames: usize) -> (Vec<f64>, tracker::Tracker) {
    let mut t = tracker::Tracker::new();
    let mut beats = Vec::new();
    for f in 0..frames {
        let (k, x) = (f / period, f % period);
        let drum = |first: bool| {
            let v = if first { 1.0 } else { 0.4 };
            if k % 2 == 0 {
                (v, v, 0.1 * v)
            } else {
                (v, 0.1 * v, v)
            }
        };
        let part = (1..hats).find(|h| x == h * period / hats || x == h * period / hats + 1);
        let (sum, body, attack) = match (x, part) {
            (0, _) => drum(true),
            (1, _) => drum(false),
            (_, Some(h)) if x == h * period / hats => (1.0, 0.1, 0.25),
            (_, Some(_)) => (0.4, 0.04, 0.1),
            _ => (0.02, 0.0, 0.0),
        };
        if let Some(b) = t.push_obs(tracker::BeatObs { sum, body, attack }) {
            beats.push(b.frame);
        }
    }
    (beats, t)
}

#[test]
fn hats_as_loud_as_the_drums_do_not_double_the_pulse() {
    // 87 BPM: kick, hat, snare, hat, all as loud. The onsets alone say 174;
    // that the snare comes on every fourth of them, and the tempo, say 87.
    let (beats, t) = kick_snare_and_hats(69, 2, 6_000);
    assert!((t.bpm - 87.0).abs() < 2.0, "{} BPM", t.bpm);
    let late: Vec<f64> = beats.iter().copied().filter(|b| *b >= 3_000.0).collect();
    assert!(
        (41..=45).contains(&late.len()),
        "{} beats in 30 s at 87 BPM",
        late.len()
    );
    let on = on_grid(&beats, 3_000.0, 6_000.0, 0.0, 69.0);
    assert!(on > 0.95, "on the drums {on:.2}");
    assert!(t.confidence > 0.5, "confidence {}", t.confidence);
}

#[test]
fn kick_and_snare_in_turn_keep_a_fast_pulse() {
    // 176 BPM with a kick or a snare on every beat: fast, but the pulse.
    let (beats, t) = kick_snare_and_hats(34, 1, 6_000);
    assert!((t.bpm - 176.5).abs() < 3.0, "{} BPM", t.bpm);
    let late = beats.iter().filter(|b| **b >= 3_000.0).count();
    assert!((85..=91).contains(&late), "{late} beats in 30 s at 176 BPM");
    assert!(t.confidence > 0.5, "confidence {}", t.confidence);
}

#[test]
fn a_compound_metre_is_trusted_on_its_own_grid() {
    // 6/8 with the eighths at 160 a minute: an accent on every third. Every
    // grid the tracker may give out with trust has its beats on eighths.
    let mut t = tracker::Tracker::new();
    let (mut trusted, mut on) = (0, 0);
    for f in 0..6_000usize {
        let (k, x) = (f / 37, f % 37);
        let v = if k % 3 == 0 { 1.4 } else { 0.5 };
        let sum = match x {
            0 => v,
            1 => 0.4 * v,
            _ => 0.02,
        };
        if let Some(b) = t.push_obs(tracker::BeatObs::scalar(sum)) {
            if f >= 2_000 && t.confidence >= 0.35 {
                trusted += 1;
                let d = b.frame.rem_euclid(37.0);
                on += usize::from(d.min(37.0 - d) <= 4.0);
            }
        }
    }
    assert!(trusted >= 40, "{trusted} trusted beats in 40 s");
    assert!(
        on as f64 >= 0.95 * trusted as f64,
        "{on} of {trusted} trusted beats on an eighth"
    );
}

/// Runs the tracker on drums (body and attack) of height 1 on every beat
/// at 120 BPM and a hit without either, of height `between`, on every
/// half-beat; returns the share of beats on the drums, and the confidence.
fn drums_with_hits_between(between: f32) -> (f64, f32) {
    let mut t = tracker::Tracker::new();
    let mut beats = Vec::new();
    for f in 0..6_000usize {
        let (sum, drum) = match f % 50 {
            0 => (1.0, 1.0),
            1 => (0.4, 0.4),
            25 => (between, 0.0),
            26 => (between * 0.4, 0.0),
            _ => (0.02, 0.0),
        };
        let obs = tracker::BeatObs {
            sum,
            body: drum,
            attack: drum,
        };
        if let Some(b) = t.push_obs(obs) {
            beats.push(b.frame);
        }
    }
    (on_grid(&beats, 3_000.0, 6_000.0, 0.0, 50.0), t.confidence)
}

#[test]
fn louder_hits_between_the_beats_put_the_phase_in_doubt() {
    // The model follows the drums. While what lies between them is the
    // weaker, that grid is trusted; once it is clearly the louder, the
    // music may as well be heard half a beat over, and it is not.
    let (on, confidence) = drums_with_hits_between(0.7);
    assert!(
        on > 0.95 && confidence > 0.5,
        "weaker between: on {on:.2}, confidence {confidence:.2}"
    );
    let (on, confidence) = drums_with_hits_between(1.3);
    assert!(
        on > 0.95,
        "the model left the drums ({on:.2}): the test needs another pattern"
    );
    assert!(
        confidence < 0.35,
        "louder between: confidence {confidence:.2}"
    );
}

#[test]
fn silence_from_the_start() {
    let mut a = Analyser::new();
    a.feed(&vec![0.0; 9_600], |_| {});
    assert!(a.silent());
    let p = a.packet(3);
    assert_eq!(&p[0..4], b"LGAU");
    assert_eq!(p[4], 2);
    assert_eq!(p[5] & 1, 1);
    assert_eq!(u16::from_le_bytes([p[6], p[7]]), 3);
}

#[test]
fn packet_layout() {
    let (hits, _) = song(120.0, 10.0, false);
    let samples = render(&hits, 10.0, false);
    let mut a = Analyser::new();
    a.feed(&samples, |_| {});
    let p = a.packet(9);
    assert_eq!(p.len(), PACKET_LEN);
    let now = u32::from_le_bytes([p[8], p[9], p[10], p[11]]);
    assert!((now as f64 - a.now_ms()).abs() <= 1.0);
    let bpm = u16::from_le_bytes([p[12], p[13]]) as f32 / 100.0;
    assert!(
        (bpm - 120.0).abs() < 2.0 || (bpm - 60.0).abs() < 1.0 || (bpm - 240.0).abs() < 2.0,
        "{bpm}"
    );
    let ahead = u16::from_le_bytes([p[16], p[17]]);
    assert!(ahead <= 1_100, "{ahead}");
    // Newest event first, ages non-decreasing.
    let ages: Vec<u16> = (0..4)
        .map(|i| u16::from_le_bytes([p[24 + i * 6 + 2], p[24 + i * 6 + 3]]))
        .collect();
    assert!(ages.windows(2).all(|w| w[0] <= w[1]), "{ages:?}");
}

fn tone(hz: f32, amp: f32, secs: f32) -> Vec<f32> {
    let n = (secs * RATE) as usize;
    (0..n)
        .map(|i| amp * (std::f32::consts::TAU * hz * i as f32 / RATE).sin())
        .collect()
}

#[test]
fn spectrum_bytes_follow_the_sound_at_any_volume() {
    for amp in [0.5, 0.02] {
        let mut a = Analyser::new();
        a.feed(&tone(90.0, amp, 2.0), |_| {});
        let low = a.packet(1);
        assert_eq!(
            low[64 + 1],
            255,
            "90 Hz tops band 1 at {amp}: {:?}",
            &low[64..]
        );
        assert!(
            low[64 + 6] < 60,
            "2-5 kHz stays low at {amp}: {:?}",
            &low[64..]
        );
        // After a second at 3 kHz the high band leads and the bass has gone.
        a.feed(&tone(3_000.0, amp, 1.0), |_| {});
        let _ = a.packet(2);
        a.feed(&tone(3_000.0, amp, 0.05), |_| {});
        let high = a.packet(3);
        assert_eq!(
            high[64 + 6],
            255,
            "3 kHz tops band 6 at {amp}: {:?}",
            &high[64..]
        );
        assert!(high[64 + 1] < 60, "bass gone at {amp}: {:?}", &high[64..]);
    }
    let mut a = Analyser::new();
    a.feed(&vec![0.0; 9_600], |_| {});
    assert!(a.packet(4)[64..].iter().all(|b| *b == 0));
}

/// Writes the synthetic songs as WAV files for `beatbench` (with a reference
/// JSON next to each): `SYNTH_OUT=dir cargo test write_synthetic -- --ignored`.
#[test]
#[ignore]
fn write_synthetic() {
    let Some(dir) = std::env::var_os("SYNTH_OUT") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    for bpm in [96.0, 120.0, 128.0, 174.0] {
        let (hits, beats) = song(bpm, 60.0, true);
        let x = render(&hits, 60.0, true);
        let mut b = Vec::new();
        let data = (x.len() * 2) as u32;
        b.extend(b"RIFF");
        b.extend((36 + data).to_le_bytes());
        b.extend(b"WAVEfmt ");
        b.extend(16u32.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(48_000u32.to_le_bytes());
        b.extend(96_000u32.to_le_bytes());
        b.extend(2u16.to_le_bytes());
        b.extend(16u16.to_le_bytes());
        b.extend(b"data");
        b.extend(data.to_le_bytes());
        for v in &x {
            b.extend(((v.clamp(-1.0, 1.0) * 32_767.0) as i16).to_le_bytes());
        }
        let name = format!("s{}", bpm as u32);
        std::fs::write(dir.join(format!("{name}.wav")), b).unwrap();
        let rb: Vec<String> = beats
            .iter()
            .map(|(t, p)| format!("[{t:.4},{}]", p + 1))
            .collect();
        let on: Vec<String> = hits.iter().map(|(t, _)| format!("{t:.4}")).collect();
        std::fs::write(
            dir.join(format!("{name}.json")),
            format!(
                "{{\"duration\":60,\"beats\":[{}],\"onsets\":[{}]}}",
                rb.join(","),
                on.join(",")
            ),
        )
        .unwrap();
    }
}

/// The example datagram in `agents/linux/protocol/lgau-v2.example.hex`, which
/// Lugn's decoder test reads, is what this analyser sends after 10 s of a
/// 120 BPM pattern. After a change to the analysis, rewrite it with
/// `LGAU_WRITE=1 cargo test the_example_datagram`.
#[test]
fn the_example_datagram_is_current() {
    let (hits, _) = song(120.0, 10.0, true);
    let samples = render(&hits, 10.0, false);
    let mut a = Analyser::new();
    a.feed(&samples, |_| {});
    let p = a.packet(7);
    let hex: String = p.iter().map(|b| format!("{b:02x}")).collect();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../protocol/lgau-v2.example.hex"
    );
    if std::env::var_os("LGAU_WRITE").is_some() {
        std::fs::write(path, format!("{hex}\n")).unwrap();
    }
    let stored = std::fs::read_to_string(path).unwrap();
    assert_eq!(stored.trim(), hex, "rewrite with LGAU_WRITE=1");
}
