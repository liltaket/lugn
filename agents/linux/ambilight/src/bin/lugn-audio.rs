//! `lugn-audio`: music features for Lugn's music-reactive lights.
//!
//! Records what the PC plays (the monitor of an output, through `pw-record`),
//! analyses it (`lugn_ambilight::beat`: drum onsets, tempo, the next beat
//! ahead, bar position, section energy) and sends a 72-byte LGAU v2 datagram
//! per 10 ms (at once on a new event) to Lugn over UDP. `--v1` sends the older
//! 24-byte band-level datagram (`lugn_ambilight::audio`) instead. Recording
//! runs only while some application plays to that output (an uncorked stream),
//! checked once a second, so the output is never kept awake by this program and
//! nothing is recorded while nothing plays. No audio is stored or sent.
//!
//! ```sh
//! lugn-audio --to 192.0.2.10:21330                 # the default output
//! lugn-audio --to lugn.local:21330 --sink alsa_output.optical-stereo
//! lugn-audio --to 127.0.0.1:21330 --verbose        # prints every beat
//! ```

use anyhow::{Context, Result, bail};
use lugn_ambilight::audio::{Analyser, Features, HOP, Packet};
use lugn_ambilight::beat::{self, EventType};
use serde_json::Value;
use std::io::Read;
use std::net::{ToSocketAddrs, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const USAGE: &str =
    "usage: lugn-audio --to HOST:PORT [--sink NAME] [--latency-ms 5] [--v1] [--verbose]
  --to          where Lugn listens (musicReactive.port in its config, default 21330)
  --sink        the output whose sound is analysed (default: the default output)
  --latency-ms  PipeWire buffer for the recording (default 5)
  --v1          send the older 24-byte band-level datagram (Lugn before music light v2)
  --verbose     print beats (or v1 onsets) and a line of numbers every 2 s";

struct Options {
    to: String,
    sink: Option<String>,
    latency_ms: u32,
    v1: bool,
    verbose: bool,
}

fn parse() -> Result<Options> {
    let mut o = Options {
        to: String::new(),
        sink: None,
        latency_ms: 5,
        v1: false,
        verbose: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = || args.next().with_context(|| format!("{a} needs a value"));
        match a.as_str() {
            "--to" => o.to = value()?,
            "--sink" => o.sink = Some(value()?),
            "--latency-ms" => o.latency_ms = value()?.parse()?,
            "--v1" => o.v1 = true,
            "--verbose" => o.verbose = true,
            "-h" | "--help" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            other => bail!("unknown argument {other}\n{USAGE}"),
        }
    }
    if o.to.is_empty() {
        bail!("--to is required\n{USAGE}");
    }
    if !(1..=100).contains(&o.latency_ms) {
        bail!("--latency-ms must be 1..100");
    }
    Ok(o)
}

fn default_sink() -> Result<String> {
    let out = Command::new("pactl")
        .arg("get-default-sink")
        .stderr(Stdio::null())
        .output()
        .context("pactl get-default-sink")?;
    let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if name.is_empty() {
        bail!("no default output");
    }
    Ok(name)
}

/// Whether an application plays to `sink` now (an uncorked stream on it).
fn playing(sink: &str) -> Result<bool> {
    let sinks = Command::new("pactl")
        .args(["-f", "json", "list", "sinks", "short"])
        .stderr(Stdio::null())
        .output()
        .context("pactl list sinks")?;
    let sinks: Value = serde_json::from_slice(&sinks.stdout).context("pactl sinks json")?;
    let Some(index) = sinks.as_array().and_then(|a| {
        a.iter()
            .find(|s| s.get("name").and_then(Value::as_str) == Some(sink))
            .and_then(|s| s.get("index").and_then(Value::as_u64))
    }) else {
        return Ok(false);
    };
    let inputs = Command::new("pactl")
        .args(["-f", "json", "list", "sink-inputs"])
        .stderr(Stdio::null())
        .output()
        .context("pactl list sink-inputs")?;
    let inputs: Value = serde_json::from_slice(&inputs.stdout).context("pactl sink-inputs json")?;
    Ok(inputs.as_array().is_some_and(|a| {
        a.iter().any(|i| {
            i.get("sink").and_then(Value::as_u64) == Some(index)
                && i.get("corked").and_then(Value::as_bool) == Some(false)
        })
    }))
}

fn record(sink: &str, latency_ms: u32) -> Result<Child> {
    Command::new("pw-record")
        .args([
            // Raw samples: without it the stream starts with a header.
            "--raw",
            "--target",
            sink,
            "--format",
            "f32",
            "--rate",
            "48000",
            "--channels",
            "2",
            "--latency",
            &format!("{latency_ms}ms"),
            "-P",
            "{ stream.capture.sink=true node.name=lugn-audio media.role=Music node.dont-reconnect=true }",
            "-",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("pw-record")
}

/// Sends a hop's features: every second hop, at once on an onset, twice a
/// second while silent.
struct Out {
    sock: UdpSocket,
    seq: u16,
    hop: u64,
    last_silent: Option<Instant>,
    started: Instant,
    sent: u64,
}

impl Out {
    fn hop(&mut self, f: &Features) {
        self.hop += 1;
        let onset = f.onset.iter().any(|o| *o > 0.0);
        let due = if f.silent {
            self.last_silent
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
        } else {
            onset || self.hop.is_multiple_of(2)
        };
        if !due {
            return;
        }
        if f.silent {
            self.last_silent = Some(Instant::now());
        } else {
            self.last_silent = None;
        }
        self.seq = self.seq.wrapping_add(1);
        let t_ms = self.started.elapsed().as_millis() as u32;
        let p = Packet::encode(f, self.seq, t_ms);
        // A lost datagram is replaced 10 ms later; errors (Lugn restarting) are not fatal.
        if self.sock.send(&p).is_ok() {
            self.sent += 1;
        }
    }
}

/// LGAU v2: every second 5 ms frame, at once on a new event, twice a second
/// while silent.
struct OutV2 {
    seq: u16,
    frame: u64,
    last_silent: Option<Instant>,
    sent: u64,
}

impl OutV2 {
    fn frame(&mut self, sock: &UdpSocket, a: &mut beat::Analyser) {
        self.frame += 1;
        let urgent = a.take_urgent();
        let due = if a.silent() {
            self.last_silent
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
        } else {
            urgent || self.frame.is_multiple_of(2)
        };
        if !due {
            return;
        }
        self.last_silent = a.silent().then(Instant::now);
        self.seq = self.seq.wrapping_add(1);
        let p = a.packet(self.seq);
        if sock.send(&p).is_ok() {
            self.sent += 1;
        }
    }
}

/// Analyses with `beat` and sends LGAU v2 until the recording ends or nothing
/// plays any more.
fn run_v2(
    o: &Options,
    stop: &AtomicBool,
    sink: &str,
    sock: &UdpSocket,
    out: &mut OutV2,
    pipe: &mut impl Read,
) {
    let mut a = beat::Analyser::new();
    let mut buf = vec![0u8; HOP * 2 * 4];
    let mut mono = vec![0f32; HOP];
    let mut last_check = Instant::now();
    let mut window = Instant::now();
    let mut last_id: Option<u16> = None;
    let mut counts = [0u32; 8];
    while !stop.load(Ordering::Relaxed) {
        if pipe.read_exact(&mut buf).is_err() {
            eprintln!("lugn-audio: recording ended");
            return;
        }
        for (i, m) in mono.iter_mut().enumerate() {
            let l = f32::from_le_bytes(buf[i * 8..i * 8 + 4].try_into().expect("4 bytes"));
            let r = f32::from_le_bytes(buf[i * 8 + 4..i * 8 + 8].try_into().expect("4 bytes"));
            let x = 0.5 * (l + r);
            // One bad sample would poison the filters for good.
            *m = if x.is_finite() {
                x.clamp(-4.0, 4.0)
            } else {
                0.0
            };
        }
        a.feed(&mono, |a| {
            out.frame(sock, a);
            // Events newer than the last one seen, oldest first.
            let new: Vec<beat::Event> = a
                .events()
                .iter()
                .take_while(|e| Some(e.id) != last_id)
                .copied()
                .collect();
            if let Some(e) = a.events().first() {
                last_id = Some(e.id);
            }
            for e in new.iter().rev() {
                counts[e.kind as usize % 8] += 1;
                if o.verbose && matches!(e.kind, EventType::Beat | EventType::Downbeat) {
                    let s = a.state();
                    eprintln!(
                        "  {} {:.1} BPM, trust {:.2}, bar {:.2}, energy {:.2}",
                        if e.kind == EventType::Downbeat {
                            "DOWNBEAT"
                        } else {
                            "beat    "
                        },
                        s.bpm,
                        s.beat_confidence,
                        s.bar_confidence,
                        s.energy
                    );
                }
            }
        });
        if o.verbose && window.elapsed() >= Duration::from_secs(2) {
            let s = a.state();
            eprintln!(
                "  2 s: kick {} snare {} hat {} note {} beats {}, {:.1} dBFS, {:.1} BPM, {} sent",
                counts[EventType::Kick as usize],
                counts[EventType::Snare as usize],
                counts[EventType::Hat as usize],
                counts[EventType::Note as usize],
                counts[EventType::Beat as usize] + counts[EventType::Downbeat as usize],
                s.loud_db,
                s.bpm,
                out.sent
            );
            (window, counts) = (Instant::now(), [0; 8]);
        }
        // Stop recording once nothing plays any more (checked once a second).
        if last_check.elapsed() >= Duration::from_secs(1) {
            last_check = Instant::now();
            if a.silent() && !playing(sink).unwrap_or(true) {
                eprintln!("lugn-audio: nothing plays, recording stopped");
                return;
            }
        }
    }
}

fn run(o: &Options, stop: &AtomicBool) -> Result<()> {
    let addr =
        o.to.to_socket_addrs()
            .with_context(|| format!("resolving {}", o.to))?
            .next()
            .context("no address")?;
    let sock = UdpSocket::bind("0.0.0.0:0")?;
    sock.connect(addr)?;
    let mut out2 = OutV2 {
        seq: 0,
        frame: 0,
        last_silent: None,
        sent: 0,
    };
    let mut out = Out {
        sock: sock.try_clone()?,
        seq: 0,
        hop: 0,
        last_silent: None,
        started: Instant::now(),
        sent: 0,
    };
    let mut announced = String::new();
    while !stop.load(Ordering::Relaxed) {
        let sink = match &o.sink {
            Some(s) => s.clone(),
            None => default_sink()?,
        };
        if sink != announced {
            eprintln!("lugn-audio: output {sink} -> {addr}");
            announced = sink.clone();
        }
        if !playing(&sink).unwrap_or(false) {
            std::thread::sleep(Duration::from_secs(1));
            continue;
        }
        eprintln!("lugn-audio: something plays, recording");
        let mut child = record(&sink, o.latency_ms)?;
        let mut pipe = child.stdout.take().context("pw-record stdout")?;
        if !o.v1 {
            run_v2(o, stop, &sink, &sock, &mut out2, &mut pipe);
            let _ = child.kill();
            let _ = child.wait();
            continue;
        }
        let mut analyser = Analyser::new();
        let mut buf = vec![0u8; HOP * 2 * 4];
        let mut mono = vec![0f32; HOP];
        let mut last_check = Instant::now();
        let mut quiet_since: Option<Instant> = None;
        let (mut window, mut onsets, mut hops) = (Instant::now(), [0u32; 3], 0u32);
        let mut peak = [0f32; 3];
        let mut ms_acc = 0f64;
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            if pipe.read_exact(&mut buf).is_err() {
                eprintln!("lugn-audio: recording ended");
                break;
            }
            for (i, m) in mono.iter_mut().enumerate() {
                let l = f32::from_le_bytes(buf[i * 8..i * 8 + 4].try_into().expect("4 bytes"));
                let r = f32::from_le_bytes(buf[i * 8 + 4..i * 8 + 8].try_into().expect("4 bytes"));
                let x = 0.5 * (l + r);
                // One bad sample would poison the filters for good.
                *m = if x.is_finite() {
                    x.clamp(-4.0, 4.0)
                } else {
                    0.0
                };
                ms_acc += f64::from(*m * *m);
            }
            analyser.feed(&mono, |f| {
                out.hop(f);
                hops += 1;
                for k in 0..3 {
                    if f.onset[k] > 0.0 {
                        onsets[k] += 1;
                    }
                    peak[k] = peak[k].max(f.level[k]);
                }
                if o.verbose && f.onset[0] > 0.0 {
                    eprintln!(
                        "  bass onset {:.2} (level {:.2}, {:.1} dBFS)",
                        f.onset[0], f.level[0], f.loud_db
                    );
                }
                if f.silent {
                    quiet_since.get_or_insert_with(Instant::now);
                } else {
                    quiet_since = None;
                }
            });
            if o.verbose && window.elapsed() >= Duration::from_secs(2) {
                let rms = (ms_acc / (f64::from(hops.max(1)) * HOP as f64)).sqrt();
                eprintln!(
                    "  {hops} hops, rms {rms:.4}, onsets bass/mid/high {:?}, peak levels {:.2?}, {} sent",
                    onsets, peak, out.sent
                );
                (window, onsets, hops, peak, ms_acc) = (Instant::now(), [0; 3], 0, [0.0; 3], 0.0);
            }
            // Stop recording once nothing plays any more (checked once a second).
            if last_check.elapsed() >= Duration::from_secs(1) {
                last_check = Instant::now();
                let quiet = quiet_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(2));
                if quiet && !playing(&sink).unwrap_or(true) {
                    eprintln!("lugn-audio: nothing plays, recording stopped");
                    break;
                }
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

fn main() -> Result<()> {
    let o = parse()?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = Arc::clone(&stop);
        ctrlc::set_handler(move || stop.store(true, Ordering::Relaxed))?;
    }
    run(&o, &stop)
}
