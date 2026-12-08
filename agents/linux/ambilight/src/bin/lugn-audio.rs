//! `lugn-audio`: music features for Lugn's music-reactive lights.
//!
//! Records what the PC plays (the monitor of an output, through `pw-record`),
//! turns it into band levels and onsets (`lugn_ambilight::audio`) and sends a
//! 24-byte datagram per 10 ms (at once on an onset) to Lugn over UDP. Recording
//! runs only while some application plays to that output (an uncorked stream),
//! checked once a second, so the output is never kept awake by this program and
//! nothing is recorded while nothing plays. No audio is stored or sent.
//!
//! ```sh
//! lugn-audio --to 192.0.2.10:21330                 # the default output
//! lugn-audio --to lugn.local:21330 --sink alsa_output.optical-stereo
//! lugn-audio --to 127.0.0.1:21330 --verbose        # prints every onset
//! ```

use anyhow::{Context, Result, bail};
use lugn_ambilight::audio::{Analyser, Features, HOP, Packet};
use serde_json::Value;
use std::io::Read;
use std::net::{ToSocketAddrs, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const USAGE: &str = "usage: lugn-audio --to HOST:PORT [--sink NAME] [--latency-ms 5] [--verbose]
  --to          where Lugn listens (musicReactive.port in its config, default 21330)
  --sink        the output whose sound is analysed (default: the default output)
  --latency-ms  PipeWire buffer for the recording (default 5)
  --verbose     print onsets and a line of numbers every 2 s";

struct Options {
    to: String,
    sink: Option<String>,
    latency_ms: u32,
    verbose: bool,
}

fn parse() -> Result<Options> {
    let mut o = Options {
        to: String::new(),
        sink: None,
        latency_ms: 5,
        verbose: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = || args.next().with_context(|| format!("{a} needs a value"));
        match a.as_str() {
            "--to" => o.to = value()?,
            "--sink" => o.sink = Some(value()?),
            "--latency-ms" => o.latency_ms = value()?.parse()?,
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

fn run(o: &Options, stop: &AtomicBool) -> Result<()> {
    let addr =
        o.to.to_socket_addrs()
            .with_context(|| format!("resolving {}", o.to))?
            .next()
            .context("no address")?;
    let sock = UdpSocket::bind("0.0.0.0:0")?;
    sock.connect(addr)?;
    let mut out = Out {
        sock,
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
