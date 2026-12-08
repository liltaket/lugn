//! Ambilight for the Yeelight Monitor Light Bar Pro (`lamp15`).
//!
//! A capture thread grabs the whole screen through KWin about once a second to
//! find the picture (pillarbox and letterbox bars, also baked into the video; a
//! video window under browser chrome), and many times a second a band under the
//! picture's top edge, reduced to weighted colour bins in linear light. The output
//! loop runs at a fixed rate, independent of capture timing: one sample window per
//! LED at its physical position, time filter, grading, wall solver, calibration
//! profile, packet. No pixels are stored or sent anywhere; only with `--preview`
//! a small picture of what the ambilight sees is written to a local file.
//!
//! Targets: `--target wled` (the bar's native firmware, per-LED DRGB/DRGB16 on
//! UDP 21324) and `--target bar` (stock firmware, UDP session protocol 55444,
//! one colour or three zones; see the measured limits in the README).

use anyhow::{Context, Result, bail};
use lugn_ambilight::analyse::{Eye, Measurement, ProbeClock, Strip};
use lugn_ambilight::config::{Params, Profile, Proto};
use lugn_ambilight::deep::{Deep, Plan};
use lugn_ambilight::geometry::Mapping;
use lugn_ambilight::legacy::{Rgb, lamp_colour};
use lugn_ambilight::preview;
use lugn_ambilight::probe::{PicBox, Probe};
use lugn_ambilight::render::{Renderer, Sender};
use lugn_ambilight::under::{self, UnderLight};
use lugn_ambilight::{color, patterns, sim};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::net::{ToSocketAddrs, UdpSocket};
use std::os::fd::OwnedFd;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use zbus::blocking::Connection;
use zbus::zvariant::{Fd, OwnedValue, Value as ZValue};

const UDP_PORT: u16 = 55444;
const WLED_PORT: u16 = 21324;
/// The preview is rewritten this often while someone looks at it.
const PREVIEW_EVERY: Duration = Duration::from_millis(500);
/// `DIR/want` must be younger than this for the preview to be written.
const PREVIEW_WANT_S: u64 = 5;
/// The stock bar stays off at least this long once switched off.
const MIN_OFF: Duration = Duration::from_secs(1);
/// An unchanged stock-firmware command is still repeated this often.
const RESEND_AFTER: Duration = Duration::from_millis(400);

/// Set by SIGHUP: re-read the calibration profile.
static RELOAD: AtomicBool = AtomicBool::new(false);

extern "C" fn on_sighup(_: libc::c_int) {
    RELOAD.store(true, Ordering::Relaxed);
}

struct Session {
    sock: UdpSocket,
    ip: String,
    token: String,
    id: u64,
    last_ack: Instant,
    last_keepalive: Instant,
    /// The bar answered with an error (e.g. an expired token).
    rejected: bool,
}

impl Session {
    fn open(ip: &str) -> Result<Session> {
        let mut last = None;
        for _ in 0..3 {
            match Self::try_open(ip) {
                Ok(session) => return Ok(session),
                Err(error) => last = Some(error),
            }
        }
        Err(last.expect("at least one attempt"))
    }

    fn try_open(ip: &str) -> Result<Session> {
        let sock = UdpSocket::bind("0.0.0.0:0")?;
        sock.connect((ip, UDP_PORT))?;
        sock.set_read_timeout(Some(Duration::from_secs(1)))?;
        sock.send(b"{\"id\":1,\"method\":\"udp_sess_new\",\"params\":[]}\r\n")?;
        let mut buf = [0u8; 1024];
        let n = sock
            .recv(&mut buf)
            .context("the bar did not answer udp_sess_new")?;
        let reply: Value =
            serde_json::from_slice(&buf[..n]).context("unreadable udp_sess_new reply")?;
        let token = reply["params"]["token"]
            .as_str()
            .context("udp_sess_new reply has no token")?
            .to_owned();
        sock.set_nonblocking(true)?;
        let now = Instant::now();
        Ok(Session {
            sock,
            ip: ip.to_owned(),
            token,
            id: 1,
            last_ack: now,
            last_keepalive: now,
            rejected: false,
        })
    }

    fn call(&mut self, method: &str, params: Value) -> Result<()> {
        self.id += 1;
        let mut text =
            json!({"id": self.id, "method": method, "params": params, "token": self.token})
                .to_string();
        text.push_str("\r\n");
        self.sock.send(text.as_bytes())?;
        Ok(())
    }

    /// Like `call`, but a failure is only logged: the bar may be rebooting.
    fn send(&mut self, method: &str, params: Value) {
        if let Err(error) = self.call(method, params) {
            eprintln!("send {method} failed: {error:#}");
        }
    }

    /// Keeps the session alive and re-opens it when the bar stopped accepting it.
    fn maintain(&mut self) {
        let mut buf = [0u8; 2048];
        while let Ok(n) = self.sock.recv(&mut buf) {
            self.last_ack = Instant::now();
            if buf[..n].windows(7).any(|w| w == b"\"error\"") {
                self.rejected = true;
            }
        }
        if self.last_keepalive.elapsed() >= Duration::from_secs(8) {
            self.last_keepalive = Instant::now();
            self.send("udp_sess_keep_alive", json!(["keeplive_interval", "10"]));
        }
        if self.rejected || self.last_ack.elapsed() > Duration::from_secs(30) {
            eprintln!("the bar stopped answering this session, opening a new one");
            match Session::open(&self.ip) {
                Ok(fresh) => *self = fresh,
                Err(error) => {
                    self.last_ack = Instant::now();
                    self.rejected = false;
                    eprintln!("could not reopen the session: {error:#}");
                }
            }
        }
    }
}

/// Reads pixels through KWin's screenshot interface. The program must be
/// authorised by a desktop file with `X-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2`
/// whose `Exec` is this binary.
struct Screen {
    conn: Connection,
    width: u32,
    height: u32,
}

/// One captured strip, BGRX.
struct Grab {
    data: Vec<u8>,
    stride: usize,
    width: usize,
    height: usize,
}

impl Screen {
    fn connect(width: Option<u32>, height: Option<u32>) -> Result<Screen> {
        let conn = Connection::session().context("no D-Bus session bus")?;
        conn.call_method(
            Some("org.kde.KWin"),
            "/org/kde/KWin/ScreenShot2",
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &("org.kde.KWin.ScreenShot2", "Version"),
        )
        .context("KWin has no ScreenShot2 interface")?;
        let (width, height) = match (width, height) {
            (Some(w), Some(h)) => (w, h),
            (w, h) => {
                let (pw, ph) = primary_size(&conn).context(
                    "could not read the screen size; pass --screen-width and --screen-height",
                )?;
                (w.unwrap_or(pw), h.unwrap_or(ph))
            }
        };
        Ok(Screen {
            conn,
            width,
            height,
        })
    }

    /// `w` x `h` logical pixels from (`x`, `y`), into `buf` (reused: allocated once
    /// at the right size instead of growing while the pipe is read).
    fn grab(&self, x: u32, y: u32, w: u32, h: u32, buf: Vec<u8>) -> Result<Grab> {
        let (read, write) = std::io::pipe()?;
        {
            use std::os::fd::AsRawFd;
            // A 1 MiB pipe: fewer wake-ups per capture (best effort).
            // SAFETY: fcntl on a pipe fd we own; failure only leaves the default size.
            unsafe {
                libc::fcntl(read.as_raw_fd(), libc::F_SETPIPE_SZ, 1 << 20);
            }
        }
        let want = w as usize * h as usize * 4 + 4096;
        let reader = std::thread::spawn(move || {
            let mut data = buf;
            data.clear();
            data.reserve(want);
            let mut read = read;
            read.read_to_end(&mut data).map(|_| data)
        });
        let fd: OwnedFd = write.into();
        // Logical pixels (no "native-resolution"): the screen is scaled 1.4x, and the
        // analysis must see exactly the `w` columns it asked for.
        let options: HashMap<&str, ZValue> = HashMap::new();
        let body = self.conn.call_method(
            Some("org.kde.KWin"),
            "/org/kde/KWin/ScreenShot2",
            Some("org.kde.KWin.ScreenShot2"),
            "CaptureArea",
            &(x as i32, y as i32, w, h, options, Fd::from(&fd)),
        );
        drop(fd);
        let data = reader
            .join()
            .map_err(|_| anyhow::anyhow!("pipe reader panicked"))??;
        let body = body
            .context("CaptureArea refused (is the desktop file installed and KWin restarted?)")?;
        let result: HashMap<String, OwnedValue> = body.body().deserialize()?;
        let get = |key: &str| -> Result<u32> {
            u32::try_from(
                result
                    .get(key)
                    .with_context(|| format!("no {key} in the capture result"))?
                    .clone(),
            )
            .map_err(|e| anyhow::anyhow!("bad {key}: {e}"))
        };
        let (cw, ch, stride, format) = (
            get("width")? as usize,
            get("height")? as usize,
            get("stride")? as usize,
            get("format")?,
        );
        // QImage formats Format_RGB32, ARGB32, ARGB32_Premultiplied: BGRA in memory.
        if !(4..=6).contains(&format) {
            bail!("unsupported capture format {format}");
        }
        if data.len() < stride * ch || cw != w as usize || stride < cw * 4 {
            bail!("unexpected capture: {cw}x{ch}, {} bytes", data.len());
        }
        Ok(Grab {
            data,
            stride,
            width: cw,
            height: ch,
        })
    }
}

/// Logical size of the primary output: the coordinates `CaptureArea` takes.
///
/// RandR only names the output. Under Xwayland's native scaling it reports the
/// panel's pixels (5120 wide at a 1.4 scale instead of 3657), and asking for those
/// reads black beyond the screen's edge. So the size comes from KWin itself, by
/// capturing that output once.
fn primary_size(conn: &Connection) -> Result<(u32, u32)> {
    let out = std::process::Command::new("xrandr")
        .arg("--current")
        .output()?;
    let randr = String::from_utf8_lossy(&out.stdout);
    let (name, randr_size) =
        primary_output(&randr).context("no primary output in xrandr output")?;
    match output_capture_size(conn, name) {
        Ok(size) => Ok(size),
        Err(error) => {
            eprintln!("could not ask KWin for the size of {name} ({error}); using RandR's");
            Ok(randr_size)
        }
    }
}

/// Name and size from a `DP-1 connected primary 5120x1440+0+0 ...` line.
fn primary_output(randr: &str) -> Option<(&str, (u32, u32))> {
    let (name, rest) = randr
        .lines()
        .find_map(|l| l.split_once(" connected primary "))?;
    let geometry = rest.split_whitespace().next()?;
    let (w, rest) = geometry.split_once('x')?;
    let h = rest.split('+').next()?;
    Some((name, (w.parse().ok()?, h.parse().ok()?)))
}

fn output_capture_size(conn: &Connection, output: &str) -> Result<(u32, u32)> {
    let (mut read, write) = std::io::pipe()?;
    let drain = std::thread::spawn(move || std::io::copy(&mut read, &mut std::io::sink()));
    let fd: OwnedFd = write.into();
    let options: HashMap<&str, ZValue> = HashMap::new();
    let body = conn.call_method(
        Some("org.kde.KWin"),
        "/org/kde/KWin/ScreenShot2",
        Some("org.kde.KWin.ScreenShot2"),
        "CaptureScreen",
        &(output, options, Fd::from(&fd)),
    );
    drop(fd);
    drain
        .join()
        .map_err(|_| anyhow::anyhow!("pipe reader panicked"))??;
    let result: HashMap<String, OwnedValue> = body?.body().deserialize()?;
    let get = |key: &str| -> Result<u32> {
        let value = result
            .get(key)
            .with_context(|| format!("no {key}"))?
            .clone();
        u32::try_from(value).map_err(|e| anyhow::anyhow!("bad {key}: {e}"))
    };
    let size = (get("width")?, get("height")?);
    if size.0 == 0 || size.1 == 0 {
        bail!("empty capture");
    }
    Ok(size)
}

#[cfg(test)]
mod size_tests {
    use super::primary_output;

    #[test]
    fn primary_output_line() {
        let randr = "Screen 0: minimum 16 x 16\n\
            HDMI-1 connected 1920x1080+5120+0 (normal) 0mm x 0mm\n\
            DP-1 connected primary 5120x1440+0+0 (normal left) 1193mm x 336mm\n";
        assert_eq!(primary_output(randr), Some(("DP-1", (5120, 1440))));
        assert_eq!(primary_output("DP-1 disconnected\n"), None);
    }
}

/// Where the colours go.
#[derive(PartialEq, Clone, Copy)]
enum Target {
    /// The bar with its stock firmware (UDP 55444, at most three zones).
    Bar,
    /// The bar's native firmware: one colour per LED over WLED realtime UDP 21324.
    Wled,
}

/// Where the picture comes from.
#[derive(Clone, PartialEq)]
enum Source {
    Screen,
    /// A calibration pattern (`patterns::NAMES`), no capture.
    Pattern(String),
    /// A simulator scene (`sim::ALL`), looped, no capture.
    Sim(sim::Scene),
}

#[derive(Clone)]
struct Options {
    ip: String,
    target: Target,
    /// Stock firmware: one colour (`solid`) or three zones.
    bar_zones: bool,
    hz: f32,
    capture_hz: f32,
    secs: Option<f32>,
    flip: bool,
    fade_ms: u32,
    screen_width: Option<u32>,
    screen_height: Option<u32>,
    /// Write "what the ambilight sees" here while `DIR/want` is fresh.
    preview: Option<PathBuf>,
    test_zones: bool,
    leds: usize,
    restore: Option<(u32, u8)>,
    params: Params,
    profile_path: Option<PathBuf>,
    source: Source,
    /// HTTP POSTs to the bar at start (firmware hooks; off by default).
    fw_posts: Vec<String>,
    dump_config: bool,
    verbose: bool,
    /// Single-zone light under the desk (LB100 native firmware): its address.
    under_ip: Option<String>,
}

const USAGE: &str = "usage: lugn-ambilight --ip <bar ip> [--target bar|wled] [--leds 40] [--hz 30] [--secs N]
  style:   [--preset cinema|gaming|subtle] [--config FILE.json] [--set key=value ...]
           [--sat 1.2] [--contrast 0.2] [--attack-ms 90] [--release-ms 300]
           [--max-bright 100] [--off-after 1.5] [--spread 1] [--mode solid|zones]
  output:  [--proto drgb8|drgb16] [--quality fast|full] [--flip (reverses the profile's flip)]
  profile: [--profile FILE] [--no-profile]   (default ~/.config/lugn-ambilight/profile.json; SIGHUP re-reads)
  capture: [--box auto|full] [--depth 0.82] [--max-rows 192] [--probe-hz 1] [--probe-slow-s 8]
           [--lower-weight 1] [--deep-slices 3] [--slice-rows 48] [--deep-hz 10] [--capture-hz HZ]
           [--screen-width PX --screen-height PX] [--source screen|pattern:NAME|sim:SCENE]
           [--preview DIR|auto]  (writes DIR/preview.png + preview.json while DIR/want is fresh)
  under the desk: [--under-ip IP] [--under bottom|average|weighted|top]  (one-zone strip, DRGB16)
  firmware hooks (off by default): [--fw-profile perf|quality] [--fw-post '/path?query']
  stock firmware: [--fade-ms 0] [--test-zones] [--restore-ct K --restore-bright N]
  other:   [--dump-config] [--verbose]";

fn parse_args() -> Result<Options> {
    let mut o = Options {
        ip: String::new(),
        target: Target::Bar,
        bar_zones: false,
        hz: 30.0,
        capture_hz: 0.0,
        secs: None,
        flip: false,
        fade_ms: 0,
        screen_width: None,
        screen_height: None,
        preview: None,
        test_zones: false,
        leds: 40,
        restore: None,
        params: Params::default(),
        profile_path: Some(Profile::default_path()),
        source: Source::Screen,
        fw_posts: Vec::new(),
        dump_config: false,
        verbose: false,
        under_ip: None,
    };
    let mut restore_ct = None;
    let mut restore_bright = None;
    let mut solid_mode = None;
    // Style settings in order: preset, then config file, then single flags.
    let mut preset = None;
    let mut config = None;
    let mut sets: Vec<(String, Value)> = Vec::new();
    let mut spread_given = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut value = |name: &str| args.next().with_context(|| format!("{name} needs a value"));
        let mut set = |key: &str, v: String| sets.push((key.to_owned(), Value::String(v)));
        match a.as_str() {
            "--ip" => o.ip = value("--ip")?,
            "--under-ip" => o.under_ip = Some(value("--under-ip")?),
            "--under" => set("under", value("--under")?),
            "--mode" => {
                solid_mode = Some(match value("--mode")?.as_str() {
                    "solid" => true,
                    "zones" => false,
                    other => bail!("unknown mode {other} (solid or zones)"),
                })
            }
            "--hz" => o.hz = value("--hz")?.parse()?,
            "--capture-hz" => o.capture_hz = value("--capture-hz")?.parse()?,
            "--secs" => o.secs = Some(value("--secs")?.parse()?),
            "--sat" => set("sat", value("--sat")?),
            "--contrast" => set("contrast", value("--contrast")?),
            "--zones" => set("zones", value("--zones")?),
            "--depth" => set("depth", value("--depth")?),
            "--max-rows" => set("max_rows", value("--max-rows")?),
            // Old name: rows captured. Now the most rows of the band.
            "--strip" => set("max_rows", value("--strip")?),
            "--probe-hz" => set("probe_hz", value("--probe-hz")?),
            "--probe-slow-s" => set("probe_slow_s", value("--probe-slow-s")?),
            "--lower-weight" => set("lower_weight", value("--lower-weight")?),
            "--deep-slices" => set("deep_slices", value("--deep-slices")?),
            "--slice-rows" => set("slice_rows", value("--slice-rows")?),
            "--deep-hz" => set("deep_hz", value("--deep-hz")?),
            "--box" => set("box", value("--box")?),
            "--preview" => {
                let v = value("--preview")?;
                o.preview = Some(if v == "auto" {
                    preview::default_dir().context("--preview auto needs XDG_RUNTIME_DIR")?
                } else {
                    PathBuf::from(v)
                });
            }
            "--spread" => {
                spread_given = true;
                set("spread", value("--spread")?)
            }
            "--max-bright" => set("max_bright", value("--max-bright")?),
            "--attack-ms" => set("attack_ms", value("--attack-ms")?),
            "--release-ms" => set("release_ms", value("--release-ms")?),
            "--off-after" => set("off_after_s", value("--off-after")?),
            "--proto" => set("proto", value("--proto")?),
            "--quality" => set("quality", value("--quality")?),
            "--set" => {
                let kv = value("--set")?;
                let (k, v) = kv.split_once('=').context("--set needs key=value")?;
                let v = serde_json::from_str(v).unwrap_or_else(|_| Value::String(v.to_owned()));
                sets.push((k.to_owned(), v));
            }
            "--preset" => preset = Some(value("--preset")?),
            "--config" => config = Some(PathBuf::from(value("--config")?)),
            "--profile" => o.profile_path = Some(PathBuf::from(value("--profile")?)),
            "--no-profile" => o.profile_path = None,
            "--fade-ms" => o.fade_ms = value("--fade-ms")?.parse()?,
            "--screen-width" => o.screen_width = Some(value("--screen-width")?.parse()?),
            "--screen-height" => o.screen_height = Some(value("--screen-height")?.parse()?),
            "--target" => {
                o.target = match value("--target")?.as_str() {
                    "bar" => Target::Bar,
                    "wled" => Target::Wled,
                    other => bail!("unknown target {other} (bar or wled)"),
                }
            }
            "--source" => {
                let v = value("--source")?;
                o.source = if v == "screen" {
                    Source::Screen
                } else if let Some(name) = v.strip_prefix("pattern:") {
                    if patterns::colour(name, 0.0, 0.0).is_none() {
                        bail!("unknown pattern {name} ({})", patterns::NAMES.join(", "));
                    }
                    Source::Pattern(name.to_owned())
                } else if let Some(name) = v.strip_prefix("sim:") {
                    Source::Sim(sim::Scene::by_name(name).with_context(|| {
                        format!(
                            "unknown scene {name} ({})",
                            sim::ALL.map(sim::Scene::name).join(", ")
                        )
                    })?)
                } else {
                    bail!("--source screen, pattern:NAME or sim:SCENE");
                }
            }
            "--fw-profile" => {
                let name = value("--fw-profile")?;
                if !matches!(name.as_str(), "perf" | "quality") {
                    bail!("--fw-profile perf or quality");
                }
                o.fw_posts.push(format!("/profile?name={name}"));
            }
            "--fw-post" => {
                let path = value("--fw-post")?;
                if !path.starts_with('/') || path.chars().any(|c| c.is_whitespace()) {
                    bail!("--fw-post takes a path like /profile?name=quality");
                }
                o.fw_posts.push(path);
            }
            "--leds" => o.leds = value("--leds")?.parse()?,
            "--flip" => o.flip = true,
            "--test-zones" => o.test_zones = true,
            "--dump-config" => o.dump_config = true,
            "--verbose" => o.verbose = true,
            "--restore-ct" => restore_ct = Some(value("--restore-ct")?.parse::<u32>()?),
            "--restore-bright" => restore_bright = Some(value("--restore-bright")?.parse::<u8>()?),
            _ => bail!("unknown argument {a}\n{USAGE}"),
        }
    }
    if let Some(p) = preset {
        o.params.apply_preset(&p)?;
    }
    if let Some(path) = config {
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("cannot read {}", path.display()))?;
        let v: Value = serde_json::from_str(&text)
            .with_context(|| format!("{} is not valid JSON", path.display()))?;
        o.params.merge_json(&v)?;
    }
    for (k, v) in &sets {
        o.params.set(k, v).with_context(|| format!("--{k}"))?;
    }
    match (o.target, solid_mode) {
        // The native firmware is per-LED unless `--mode solid` asks for one colour.
        (Target::Wled, Some(solid)) => o.params.solid = solid,
        (Target::Wled, None) => {}
        // The stock firmware: one colour (default) or three zones.
        (Target::Bar, mode) => {
            o.bar_zones = mode == Some(false);
            if o.bar_zones && !spread_given {
                o.params.spread = 0.7;
            }
        }
    }
    if o.ip.is_empty() && !o.dump_config {
        bail!("--ip is required\n{USAGE}");
    }
    if o.capture_hz == 0.0 {
        o.capture_hz = o.hz;
    }
    if !(1.0..=120.0).contains(&o.hz)
        || !(1.0..=120.0).contains(&o.capture_hz)
        || !(3..=480).contains(&o.leds)
    {
        bail!("--hz 1-120, --capture-hz 1-120, --leds 3-480");
    }
    if o.target == Target::Wled && o.params.proto == Proto::Drgb16 && o.leds > 40 {
        bail!("DRGB16 carries at most 40 LEDs");
    }
    if let (Some(ct), Some(b)) = (restore_ct, restore_bright) {
        o.restore = Some((ct, b));
    }
    Ok(o)
}

fn load_profile(path: Option<&PathBuf>) -> (Profile, Option<SystemTime>) {
    let Some(path) = path else {
        return (Profile::default(), None);
    };
    let mtime = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    if mtime.is_none() {
        return (Profile::default(), None);
    }
    match Profile::load(path) {
        Ok(p) => (p, mtime),
        Err(error) => {
            eprintln!("profile not used: {error:#}");
            (Profile::default(), mtime)
        }
    }
}

/// What the capture and probe threads hand over.
#[derive(Default)]
struct Shared {
    latest: Mutex<Option<Measurement>>,
    seq: AtomicU64,
    /// The profile (crop, top rows) as the output loop last loaded it.
    profile: Mutex<Profile>,
    /// Totals for the stats line: captures, grab ns, analyse ns, the slowest grab,
    /// and grabs (count, ns) that ran while a probe was being captured.
    captures: AtomicU64,
    grab_ns: AtomicU64,
    analyse_ns: AtomicU64,
    grab_max_ns: AtomicU64,
    overlap_grabs: AtomicU64,
    overlap_ns: AtomicU64,
    /// Probe totals: probes, grab ns (all lines), analyse ns, failures.
    probes: AtomicU64,
    probe_grab_ns: AtomicU64,
    probe_ns: AtomicU64,
    probe_failures: AtomicU64,
    /// The probe's picture box and a counter of updates.
    pic: Mutex<Option<PicBox>>,
    pic_seq: AtomicU64,
    /// The band saw signs of a changed picture: probe soon.
    evidence: AtomicBool,
    /// A probe capture is running now.
    probing: AtomicBool,
    /// Deep slices: the cells read so far, the plan the band thread wants, a
    /// request for a round at once (after a sharp change), whether a deep grab is
    /// running now, and totals (rounds, grab ns, analyse ns, failures, band grabs
    /// and their ns while a deep grab ran).
    deep: Mutex<Deep>,
    deep_plan: Mutex<Option<Plan>>,
    deep_now: AtomicBool,
    deep_grabbing: AtomicBool,
    deep_rounds: AtomicU64,
    deep_grab_ns: AtomicU64,
    deep_ns: AtomicU64,
    deep_failures: AtomicU64,
    overlap_deep_grabs: AtomicU64,
    overlap_deep_ns: AtomicU64,
    /// What the probe saw (sRGB cells), its size and why the box is what it is.
    view: Mutex<View>,
    want_view: AtomicBool,
    /// The single-zone light's colour from the latest capture, and a counter.
    under: Mutex<Option<(f64, [f32; 3])>>,
    under_seq: AtomicU64,
}

#[derive(Default, Clone)]
struct View {
    grid: Vec<[u8; 3]>,
    gw: usize,
    gh: usize,
    reason: &'static str,
}

/// A synthetic source's pixels for screen area `(x, y, w, h)`.
fn synth_area(
    source: &Source,
    area: (u32, u32, u32, u32),
    screen: (u32, u32),
    t: f64,
    frame: u64,
    buf: &mut Vec<u8>,
) -> Grab {
    let (x, y, w, h) = (
        area.0 as usize,
        area.1 as usize,
        area.2 as usize,
        area.3 as usize,
    );
    let (sw, sh) = (screen.0 as usize, screen.1 as usize);
    match source {
        Source::Pattern(name) => {
            // Patterns run across the whole width and do not change down the screen.
            let mut full = Vec::new();
            patterns::render(name, sw, h, t as f32, &mut full);
            buf.clear();
            for row in full.chunks_exact(sw * 4) {
                buf.extend_from_slice(&row[x * 4..(x + w) * 4]);
            }
        }
        Source::Sim(scene) => {
            scene.render_area((x, y, w, h), sw, sh, t % scene.duration(), frame, buf);
        }
        Source::Screen => buf.clear(),
    }
    Grab {
        data: std::mem::take(buf),
        stride: w * 4,
        width: w,
        height: h,
    }
}

fn grab_area(
    o: &Options,
    screen: Option<&Screen>,
    size: (u32, u32),
    area: (u32, u32, u32, u32),
    t: f64,
    frame: u64,
    buf: &mut Vec<u8>,
) -> Result<Grab> {
    match (&o.source, screen) {
        (Source::Screen, Some(screen)) => {
            screen.grab(area.0, area.1, area.2, area.3, std::mem::take(buf))
        }
        (Source::Screen, None) => bail!("no screen connection"),
        (source, _) => Ok(synth_area(source, area, size, t, frame, buf)),
    }
}

/// Finds the picture box from thin lines (`probe::Probe`), in its own thread with its
/// own D-Bus connection so it never holds up the band. Fast (`probe_hz`) while a box
/// is being decided or the band saw signs of change, else every `probe_slow_s`.
fn probe_loop(
    o: &Options,
    screen: Option<Screen>,
    size: (u32, u32),
    shared: &Shared,
    stop: &AtomicBool,
    started: Instant,
) {
    let p = &o.params;
    let mut probe = Probe::new(size.0, size.1);
    let mut clock = ProbeClock::default();
    let mut bufs: Vec<Vec<u8>> = Vec::new();
    let mut frame = 0u64;
    while !stop.load(Ordering::Relaxed) {
        let t = started.elapsed().as_secs_f64();
        let evidence = shared.evidence.load(Ordering::Relaxed);
        if !clock.due(t, p, probe.pending(), evidence) {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        let profile = shared.profile.lock().expect("profile lock").clone();
        let allowed = Eye::new(size.0, size.1).allowed(&profile);
        let areas = probe.areas();
        bufs.resize(areas.len(), Vec::new());
        shared.probing.store(true, Ordering::Relaxed);
        let t0 = Instant::now();
        let mut grabs = Vec::with_capacity(areas.len());
        let mut failed = None;
        for (a, b) in areas.iter().zip(bufs.iter_mut()) {
            match grab_area(o, screen.as_ref(), size, *a, t, frame, b) {
                Ok(g) => grabs.push(g),
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        shared.probing.store(false, Ordering::Relaxed);
        frame += 1;
        let t_grab = t0.elapsed();
        clock.done(t);
        if let Some(error) = failed {
            // Fallback: the box stays as it was (the whole screen at start).
            let n = shared.probe_failures.fetch_add(1, Ordering::Relaxed) + 1;
            if n <= 3 || n.is_power_of_two() {
                eprintln!("probe failed ({n}): {error:#}");
            }
            for (g, b) in grabs.into_iter().zip(bufs.iter_mut()) {
                *b = g.data;
            }
            continue;
        }
        let strips: Vec<Strip> = grabs
            .iter()
            .zip(&areas)
            .map(|(g, a)| Strip {
                data: &g.data,
                stride: g.stride,
                width: g.width,
                height: g.height,
                x0: a.0 as usize,
                screen_width: size.0 as usize,
            })
            .collect();
        let t1 = Instant::now();
        let pic = probe.update(
            &strips,
            t,
            p.bar_threshold,
            p.static_s,
            p.area_shrink_s,
            allowed,
        );
        let t_an = t1.elapsed();
        drop(strips);
        for (g, b) in grabs.into_iter().zip(bufs.iter_mut()) {
            *b = g.data;
        }
        shared.evidence.store(false, Ordering::Relaxed);
        *shared.pic.lock().expect("pic lock") = Some(pic);
        shared.pic_seq.fetch_add(1, Ordering::Release);
        shared.probes.fetch_add(1, Ordering::Relaxed);
        shared
            .probe_grab_ns
            .fetch_add(t_grab.as_nanos() as u64, Ordering::Relaxed);
        shared
            .probe_ns
            .fetch_add(t_an.as_nanos() as u64, Ordering::Relaxed);
        let mut view = shared.view.lock().expect("view lock");
        view.reason = probe.reason;
        if shared.want_view.load(Ordering::Relaxed) {
            (view.grid, view.gw, view.gh) = probe.view();
        }
    }
}

/// Reads the deep slices (`deep::Deep`) in its own thread with its own D-Bus
/// connection at `deep_hz`, for the plan the band thread published; a sharp
/// change in the band asks for a round at once (at most 20 rounds/s).
fn deep_loop(
    o: &Options,
    screen: Option<Screen>,
    size: (u32, u32),
    shared: &Shared,
    stop: &AtomicBool,
    started: Instant,
) {
    let p = &o.params;
    let period = 1.0 / f64::from(p.deep_hz.max(0.1));
    let (mut next, mut last) = (0.0f64, f64::NEG_INFINITY);
    let mut bufs: Vec<Vec<u8>> = Vec::new();
    let mut frame = 0u64;
    while !stop.load(Ordering::Relaxed) {
        let t = started.elapsed().as_secs_f64();
        let plan = *shared.deep_plan.lock().expect("deep plan lock");
        let Some(plan) = plan else {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        };
        let now = shared.deep_now.load(Ordering::Relaxed) && t - last >= 0.05;
        if t < next && !now {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        }
        shared.deep_now.store(false, Ordering::Relaxed);
        let areas = shared.deep.lock().expect("deep lock").next_areas(plan);
        bufs.resize(areas.len(), Vec::new());
        shared.deep_grabbing.store(true, Ordering::Relaxed);
        let t0 = Instant::now();
        let mut grabs = Vec::with_capacity(areas.len());
        let mut failed = None;
        for (a, b) in areas.iter().zip(bufs.iter_mut()) {
            match grab_area(o, screen.as_ref(), size, *a, t, frame, b) {
                Ok(g) => grabs.push(g),
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        shared.deep_grabbing.store(false, Ordering::Relaxed);
        let t_grab = t0.elapsed();
        frame += 1;
        last = t;
        next = (next + period).max(t + 0.5 * period);
        if let Some(error) = failed {
            let n = shared.deep_failures.fetch_add(1, Ordering::Relaxed) + 1;
            if n <= 3 || n.is_power_of_two() {
                eprintln!("deep grab failed ({n}): {error:#}");
            }
            for (g, b) in grabs.into_iter().zip(bufs.iter_mut()) {
                *b = g.data;
            }
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        let strips: Vec<Strip> = grabs
            .iter()
            .zip(&areas)
            .map(|(g, a)| Strip {
                data: &g.data,
                stride: g.stride,
                width: g.width,
                height: g.height,
                x0: a.0 as usize,
                screen_width: size.0 as usize,
            })
            .collect();
        let us = {
            let mut deep = shared.deep.lock().expect("deep lock");
            // The band thread may have moved on to another plan meanwhile: then
            // these grabs belong to no cells and are dropped.
            if deep.plan == Some(plan) {
                deep.update(&strips, t, p);
            }
            deep.us
        };
        drop(strips);
        for (g, b) in grabs.into_iter().zip(bufs.iter_mut()) {
            *b = g.data;
        }
        shared.deep_rounds.fetch_add(1, Ordering::Relaxed);
        shared
            .deep_grab_ns
            .fetch_add(t_grab.as_nanos() as u64, Ordering::Relaxed);
        shared
            .deep_ns
            .fetch_add((us * 1e3) as u64, Ordering::Relaxed);
    }
}

fn capture_loop(
    o: &Options,
    screen: Option<Screen>,
    size: (u32, u32),
    shared: &Shared,
    stop: &AtomicBool,
    started: Instant,
) -> Result<()> {
    let period = Duration::from_secs_f32(1.0 / o.capture_hz);
    let mut eye = Eye::new(size.0, size.1);
    let mut failures = 0u32;
    let mut next = Instant::now();
    let mut buf = Vec::new();
    let mut frame = 0u64;
    let mut pic_seen = 0u64;
    let p = &o.params;
    while !stop.load(Ordering::Relaxed) {
        let profile = shared.profile.lock().expect("profile lock").clone();
        let t = started.elapsed().as_secs_f64();
        let seq = shared.pic_seq.load(Ordering::Acquire);
        if seq != pic_seen {
            pic_seen = seq;
            if let Some(pic) = *shared.pic.lock().expect("pic lock") {
                eye.set_picture(pic);
            }
        }
        let (band, area) = eye.band(p, &profile);
        let plan = eye.deep_plan(p, &profile);
        // Live: this capture also takes the deep rows, and the slice thread idles.
        let live = plan.filter(|_| p.deep_live);
        *shared.deep_plan.lock().expect("deep plan lock") = plan.filter(|_| !p.deep_live);
        let mut wanted = match live {
            Some(plan) => (
                area.0,
                area.1,
                area.2,
                plan.y1.saturating_sub(area.1).max(area.3),
            ),
            None => area,
        };
        // The light under the desk reads rows down to the picture's bottom edge.
        let pic = eye.picture(p, &profile);
        let under_rows = (o.under_ip.is_some() && p.under.needs_rows())
            .then(|| under::rows(p.under, pic, p.under_band));
        if under_rows.is_some() {
            wanted.3 = wanted.3.max(pic.y1.saturating_sub(wanted.1));
        }
        let probing = shared.probing.load(Ordering::Relaxed);
        let deeping = shared.deep_grabbing.load(Ordering::Relaxed);
        let t0 = Instant::now();
        let g = match grab_area(o, screen.as_ref(), size, wanted, t, frame, &mut buf) {
            Ok(g) => {
                failures = 0;
                g
            }
            Err(error) => {
                failures += 1;
                eprintln!("capture failed ({failures}): {error:#}");
                if failures >= 20 {
                    stop.store(true, Ordering::Relaxed);
                    return Err(error);
                }
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
        };
        frame += 1;
        let t_grab = t0.elapsed();
        let probing = probing || shared.probing.load(Ordering::Relaxed);
        let deeping = deeping || shared.deep_grabbing.load(Ordering::Relaxed);
        let strip = Strip {
            data: &g.data,
            stride: g.stride,
            width: g.width,
            height: g.height.min(area.3 as usize),
            x0: area.0 as usize,
            screen_width: size.0 as usize,
        };
        let m = {
            let mut deep = shared.deep.lock().expect("deep lock");
            if let Some(plan) = live {
                let cells: Vec<Strip> = deep
                    .all_areas(plan)
                    .into_iter()
                    .map(|(x, y, w, h)| Strip {
                        data: &g.data
                            [(y - wanted.1) as usize * g.stride + (x - wanted.0) as usize * 4..],
                        stride: g.stride,
                        width: w as usize,
                        height: h as usize,
                        x0: x as usize,
                        screen_width: size.0 as usize,
                    })
                    .collect();
                deep.update(&cells, t, p);
            }
            eye.measure(&strip, area, band, t, p, &profile, Some(&deep))
                .clone()
        };
        if o.under_ip.is_some() {
            let c = match &under_rows {
                Some(rows) => {
                    let s = Strip {
                        data: &g.data,
                        stride: g.stride,
                        width: g.width,
                        height: g.height,
                        x0: wanted.0 as usize,
                        screen_width: size.0 as usize,
                    };
                    under::sample(&s, wanted.1, pic, rows, p.chroma_weight, p.bright_weight)
                }
                None => under::from_measurement(&m),
            };
            if let Some(c) = c {
                *shared.under.lock().expect("under lock") = Some((t, c));
                shared.under_seq.fetch_add(1, Ordering::Release);
            }
        }
        if eye.take_deep_wanted() {
            shared.deep_now.store(true, Ordering::Relaxed);
        }
        if eye.take_evidence() {
            shared.evidence.store(true, Ordering::Relaxed);
        }
        let t_analyse = t0.elapsed() - t_grab;
        buf = g.data;
        *shared.latest.lock().expect("latest lock") = Some(m);
        shared.seq.fetch_add(1, Ordering::Release);
        shared.captures.fetch_add(1, Ordering::Relaxed);
        let ns = t_grab.as_nanos() as u64;
        shared.grab_ns.fetch_add(ns, Ordering::Relaxed);
        shared.grab_max_ns.fetch_max(ns, Ordering::Relaxed);
        if probing {
            shared.overlap_grabs.fetch_add(1, Ordering::Relaxed);
            shared.overlap_ns.fetch_add(ns, Ordering::Relaxed);
        }
        if deeping {
            shared.overlap_deep_grabs.fetch_add(1, Ordering::Relaxed);
            shared.overlap_deep_ns.fetch_add(ns, Ordering::Relaxed);
        }
        shared
            .analyse_ns
            .fetch_add(t_analyse.as_nanos() as u64, Ordering::Relaxed);
        next += period;
        match next.checked_duration_since(Instant::now()) {
            Some(wait) => std::thread::sleep(wait),
            None => next = Instant::now(),
        }
    }
    Ok(())
}

/// Numbers for the preview's text and the stats line.
#[derive(Default, Clone, Copy)]
struct Rates {
    out_fps: f64,
    captures_s: f64,
    grab_ms: f64,
    grab_max_ms: f64,
    /// Mean band grab while a probe was capturing (compare with `grab_ms`: higher
    /// means KWin serialises the two connections).
    overlap_grab_ms: f64,
    /// The same while a deep grab ran.
    overlap_deep_ms: f64,
    analyse_us: f64,
    deep_grab_ms: f64,
    deep_us: f64,
    deep_s: f64,
    probe_grab_ms: f64,
    probe_us: f64,
    probes_s: f64,
    cpu: f64,
}

/// Writes preview.png and preview.json if `DIR/want` was touched recently.
fn write_preview(
    dir: &std::path::Path,
    shared: &Shared,
    r: &Renderer,
    m: Option<&Measurement>,
    rates: Rates,
) {
    let fresh = std::fs::metadata(dir.join("want"))
        .and_then(|md| md.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age.as_secs() < PREVIEW_WANT_S);
    shared.want_view.store(fresh, Ordering::Relaxed);
    if !fresh {
        return;
    }
    let Some(m) = m else { return };
    let view = shared.view.lock().expect("view lock").clone();
    let pic = m.pic.unwrap_or(PicBox::full(m.screen.0, m.screen.1));
    let layout = lugn_ambilight::geometry::layout_for(&r.profile, r.leds);
    let (deep_range, slices) = {
        let d = shared.deep.lock().expect("deep lock");
        match (d.plan, *shared.deep_plan.lock().expect("deep plan lock")) {
            (Some(a), Some(b)) if a == b => (Some(a.range()), d.last.clone()),
            _ => (None, Vec::new()),
        }
    };
    let snap = preview::Snapshot {
        grid: &view.grid,
        gw: view.gw,
        gh: view.gh,
        screen: m.screen,
        screen_mm: r.profile.screen_mm,
        pic,
        band: m.band,
        deep: deep_range,
        slices: &slices,
        leds_mm: &layout.x_mm,
        pitch_mm: layout.pitch,
        windows_mm: &r.sampler.windows_mm,
        colours: &r.out,
    };
    let (w, h, img) = preview::render(&snap);
    let hex: Vec<String> = r
        .out
        .iter()
        .map(|c| {
            let s = c.map(|v| (color::linear_to_srgb(v.clamp(0.0, 1.0)) * 255.0).round() as u8);
            format!("#{:02x}{:02x}{:02x}", s[0], s[1], s[2])
        })
        .collect();
    let info = json!({
        "t": m.t,
        "screen": [m.screen.0, m.screen.1],
        "box": {"x": pic.x0, "y": pic.y0, "w": pic.width(), "h": pic.height(),
                "aspect": (f64::from(pic.width()) / f64::from(pic.height().max(1)) * 100.0).round() / 100.0},
        "box_reason": view.reason,
        "band": {"x": m.band.0, "y": m.band.1, "w": m.band.2, "h": m.band.3},
        "deep": deep_range.map(|d| json!({"x": d.0, "y": d.1, "w": d.2, "h": d.3, "slices": slices.len()})),
        "mapping": match r.sampler.used { Some(Mapping::Physical) => "physical", Some(Mapping::Fit) => "fit", _ => "auto" },
        "flipped": r.flipped(),
        "dark": if r.dark.off { "off" } else if r.dark.env < 1.0 { "dimming" } else { "lit" },
        "leds": hex,
        "rates": {
            "out_fps": (rates.out_fps * 10.0).round() / 10.0,
            "captures_s": (rates.captures_s * 10.0).round() / 10.0,
            "grab_ms": (rates.grab_ms * 100.0).round() / 100.0,
            "grab_max_ms": (rates.grab_max_ms * 10.0).round() / 10.0,
            "grab_during_probe_ms": (rates.overlap_grab_ms * 10.0).round() / 10.0,
            "grab_during_deep_ms": (rates.overlap_deep_ms * 10.0).round() / 10.0,
            "deep_grab_ms": (rates.deep_grab_ms * 10.0).round() / 10.0,
            "deep_us": rates.deep_us.round(),
            "deep_s": (rates.deep_s * 10.0).round() / 10.0,
            "analyse_us": rates.analyse_us.round(),
            "probe_grab_ms": (rates.probe_grab_ms * 10.0).round() / 10.0,
            "probe_us": rates.probe_us.round(),
            "probes_s": (rates.probes_s * 100.0).round() / 100.0,
            "cpu_percent": (rates.cpu * 10.0).round() / 10.0,
        },
    });
    let ok = preview::ensure_dir(dir)
        .and_then(|()| preview::write_atomic(&dir.join("preview.png"), &preview::png(w, h, &img)))
        .and_then(|()| {
            preview::write_atomic(&dir.join("preview.json"), info.to_string().as_bytes())
        });
    if let Err(error) = ok {
        eprintln!("preview not written: {error}");
    }
}

fn remove_preview(dir: &std::path::Path) {
    for name in ["preview.png", "preview.json", "preview.tmp"] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

/// CPU time of this process so far, seconds.
fn cpu_seconds() -> f64 {
    let Ok(stat) = std::fs::read_to_string("/proc/self/stat") else {
        return 0.0;
    };
    // Fields after the command name (which may contain spaces) start after ')'.
    let rest = stat.rsplit_once(')').map_or("", |r| r.1);
    let f: Vec<&str> = rest.split_whitespace().collect();
    let ticks: f64 = [11, 12]
        .iter()
        .filter_map(|&i| f.get(i).and_then(|v| v.parse::<f64>().ok()))
        .sum();
    // SAFETY: sysconf has no preconditions.
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
    ticks / hz.max(1.0)
}

/// Plain HTTP POST to the bar (firmware hooks). Best effort, logged.
fn http_post(ip: &str, path: &str) {
    use std::io::Write;
    let result = (|| -> Result<String> {
        let addr = (ip, 80u16)
            .to_socket_addrs()?
            .next()
            .context("no address")?;
        let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        write!(
            s,
            "POST {path} HTTP/1.0\r\nHost: {ip}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )?;
        let mut reply = String::new();
        s.read_to_string(&mut reply)?;
        Ok(reply.lines().next().unwrap_or("").to_owned())
    })();
    match result {
        Ok(status) => eprintln!("POST {path}: {status}"),
        Err(error) => eprintln!("POST {path} failed: {error:#}"),
    }
}

fn run(o: &Options, stop: &Arc<AtomicBool>) -> Result<()> {
    let wled = o.target == Target::Wled;
    let mut session = if wled {
        None
    } else {
        Some(Session::open(&o.ip)?)
    };
    let wled_sock = if wled {
        let sock = UdpSocket::bind("0.0.0.0:0")?;
        sock.connect((o.ip.as_str(), WLED_PORT))?;
        Some(sock)
    } else {
        None
    };
    if o.test_zones {
        let Some(session) = session.as_mut() else {
            bail!("--test-zones is for the stock bar (--target bar)");
        };
        // Red, green, blue in value order: shows which end of the bar is zone 0.
        session.call("set_segment_rgb", json!([0xFF0000, 0x00FF00, 0x0000FF]))?;
        let until = Instant::now() + Duration::from_secs_f32(o.secs.unwrap_or(10.0));
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            session.maintain();
            std::thread::sleep(Duration::from_millis(100));
        }
        return Ok(());
    }
    if wled {
        for path in &o.fw_posts {
            http_post(&o.ip, path);
        }
    }
    let probing = o.params.box_auto && o.params.probe_hz > 0.0;
    let deeping = o.params.lower_weight > 0.0 && o.params.deep_slices > 0 && o.params.deep_hz > 0.0;
    let (screen, probe_screen, deep_screen, size) = if o.source == Source::Screen {
        let s = Screen::connect(o.screen_width, o.screen_height)?;
        let size = (s.width, s.height);
        // The probe gets its own D-Bus connection so its calls never queue behind
        // (or in front of) the band's on the same connection.
        let ps = if probing {
            Some(Screen::connect(Some(size.0), Some(size.1))?)
        } else {
            None
        };
        let ds = if deeping {
            Some(Screen::connect(Some(size.0), Some(size.1))?)
        } else {
            None
        };
        (Some(s), ps, ds, size)
    } else {
        (
            None,
            None,
            None,
            (
                o.screen_width.unwrap_or(5120),
                o.screen_height.unwrap_or(1440),
            ),
        )
    };
    let (mut profile, mut profile_mtime) = load_profile(o.profile_path.as_ref());
    let shared = Arc::new(Shared::default());
    *shared.profile.lock().expect("profile lock") = profile.clone();
    eprintln!(
        "{}x{} screen ({}), box {}, reads {} of the picture height (top band at most {} rows, below it {} x lower weight in {} slices at {} Hz), probe {} Hz; streaming {} LEDs to {} at {} Hz, preset {}, {:?}, {:?}, profile {}",
        size.0,
        size.1,
        match &o.source {
            Source::Screen => "KWin".to_owned(),
            Source::Pattern(n) => format!("pattern {n}"),
            Source::Sim(s) => format!("simulated {}", s.name()),
        },
        if o.params.box_auto {
            "auto"
        } else {
            "full screen"
        },
        o.params.depth,
        o.params.max_rows,
        o.params.lower_weight,
        o.params.deep_slices,
        o.params.deep_hz,
        o.params.probe_hz,
        if wled { o.leds } else { 3 },
        o.ip,
        o.hz,
        o.params.preset,
        o.params.proto,
        o.params.quality,
        match (&o.profile_path, profile_mtime) {
            (Some(p), Some(_)) => p.display().to_string(),
            (Some(p), None) => format!("defaults ({} not found)", p.display()),
            (None, _) => "defaults".to_owned(),
        }
    );
    let started = Instant::now();
    let capture = {
        let shared = Arc::clone(&shared);
        let stop = Arc::clone(stop);
        let o2 = o.clone();
        std::thread::Builder::new()
            .name("capture".into())
            .spawn(move || {
                let r = capture_loop(&o2, screen, size, &shared, &stop, started);
                if r.is_err() {
                    stop.store(true, Ordering::Relaxed);
                }
                r
            })?
    };
    let prober = if probing {
        let shared = Arc::clone(&shared);
        let stop = Arc::clone(stop);
        let o2 = o.clone();
        Some(
            std::thread::Builder::new()
                .name("probe".into())
                .spawn(move || probe_loop(&o2, probe_screen, size, &shared, &stop, started))?,
        )
    } else {
        None
    };
    let deeper = if deeping {
        let shared = Arc::clone(&shared);
        let stop = Arc::clone(stop);
        let o2 = o.clone();
        Some(
            std::thread::Builder::new()
                .name("deep".into())
                .spawn(move || deep_loop(&o2, deep_screen, size, &shared, &stop, started))?,
        )
    } else {
        None
    };
    let leds = if wled { o.leds } else { 3 };
    let mut renderer = Renderer::new(o.params.clone(), profile.clone(), leds, o.flip);
    let mut sender = Sender::default();
    let under_sock = match &o.under_ip {
        Some(ip) => {
            let sock = UdpSocket::bind("0.0.0.0:0")?;
            sock.connect((ip.as_str(), WLED_PORT))?;
            eprintln!(
                "under the desk: one zone to {ip} ({}, band {}, level {}, guard {})",
                o.params.under.name(),
                o.params.under_band,
                o.params.under_level,
                o.params.under_step
            );
            Some(sock)
        }
        None => None,
    };
    let mut under_light = UnderLight::default();
    let mut under_sender = Sender::default();
    let mut under_seen = 0u64;
    let period = Duration::from_secs_f32(1.0 / o.hz);
    let mut next = Instant::now();
    let mut last_t = 0.0f64;
    let mut seen = 0u64;
    let mut last_profile_check = Instant::now();
    // Stock firmware state.
    let mut last_sent: HashMap<&'static str, (String, Instant)> = HashMap::new();
    let mut bar_off = false;
    let mut bar_off_at = Instant::now();
    // Stats.
    let mut window = Instant::now();
    let mut cpu0 = cpu_seconds();
    let (mut frames, mut sent, mut render_us, mut stage) = (0u32, 0u32, 0f64, [0f64; 4]);
    let mut caps0 = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut probes0 = (0u64, 0u64, 0u64);
    let mut deep0 = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut rates = Rates::default();
    let mut last_preview = Instant::now() - PREVIEW_EVERY;
    if let Some(dir) = &o.preview {
        eprintln!(
            "preview: {}/preview.png while {}/want is touched",
            dir.display(),
            dir.display()
        );
    }
    while !stop.load(Ordering::Relaxed)
        && o.secs.is_none_or(|s| started.elapsed().as_secs_f32() < s)
    {
        let t = started.elapsed().as_secs_f64();
        let dt = (t - last_t) as f32;
        last_t = t;
        // Profile: on SIGHUP or when the file changed (the web UI saves it).
        if RELOAD.swap(false, Ordering::Relaxed)
            || last_profile_check.elapsed() >= Duration::from_millis(500)
        {
            last_profile_check = Instant::now();
            if let Some(path) = &o.profile_path {
                let mtime = std::fs::metadata(path).and_then(|m| m.modified()).ok();
                if mtime != profile_mtime {
                    profile_mtime = mtime;
                    let fresh = if mtime.is_some() {
                        Profile::load(path)
                    } else {
                        Ok(Profile::default())
                    };
                    match fresh {
                        Ok(p) => {
                            if p != profile {
                                eprintln!("profile reloaded");
                            }
                            profile = p;
                            renderer.profile = profile.clone();
                            *shared.profile.lock().expect("profile lock") = profile.clone();
                        }
                        Err(error) => eprintln!("profile not reloaded: {error:#}"),
                    }
                }
            }
        }
        let seq = shared.seq.load(Ordering::Acquire);
        if seq != seen {
            seen = seq;
            if let Some(m) = shared.latest.lock().expect("latest lock").as_ref() {
                renderer.observe_measurement(m);
            }
        }
        if let Some(sock) = &under_sock {
            let seq = shared.under_seq.load(Ordering::Acquire);
            if seq != under_seen {
                under_seen = seq;
                if let Some((tc, c)) = *shared.under.lock().expect("under lock") {
                    under_light.observe(tc, c, &o.params);
                }
            }
            under_light.render(t, dt, &o.params, 2);
            if under_sender.due(t, &under_light.packet) {
                if let Err(error) = sock.send(&under_light.packet) {
                    eprintln!("under: send failed: {error:#}");
                }
            }
        }
        let t0 = Instant::now();
        renderer.render(t, dt);
        render_us += t0.elapsed().as_secs_f64() * 1e6;
        let st = renderer.times;
        for (acc, v) in stage
            .iter_mut()
            .zip([st.temporal, st.grade, st.solve, st.encode])
        {
            *acc += f64::from(v);
        }
        if let Some(sock) = &wled_sock {
            if sender.due(t, &renderer.packet) {
                sent += 1;
                if let Err(error) = sock.send(&renderer.packet) {
                    eprintln!("send failed: {error:#}");
                }
            }
        } else if let Some(s) = session.as_mut() {
            drive_bar(
                o,
                s,
                &renderer,
                &mut bar_off,
                &mut bar_off_at,
                &mut last_sent,
            );
            s.maintain();
        }
        frames += 1;
        if let Some(dir) = &o.preview {
            if last_preview.elapsed() >= PREVIEW_EVERY {
                last_preview = Instant::now();
                let latest = shared.latest.lock().expect("latest lock").clone();
                write_preview(dir, &shared, &renderer, latest.as_ref(), rates);
            }
        }
        if window.elapsed() >= Duration::from_secs(2) {
            let secs = window.elapsed().as_secs_f64();
            let n = f64::from(frames.max(1));
            let caps = (
                shared.captures.load(Ordering::Relaxed),
                shared.grab_ns.load(Ordering::Relaxed),
                shared.analyse_ns.load(Ordering::Relaxed),
                shared.overlap_grabs.load(Ordering::Relaxed),
                shared.overlap_ns.load(Ordering::Relaxed),
            );
            let nc = (caps.0 - caps0.0).max(1) as f64;
            let no = (caps.3 - caps0.3) as f64;
            let grab_max_ms = shared.grab_max_ns.swap(0, Ordering::Relaxed) as f64 / 1e6;
            let probes = (
                shared.probes.load(Ordering::Relaxed),
                shared.probe_grab_ns.load(Ordering::Relaxed),
                shared.probe_ns.load(Ordering::Relaxed),
            );
            let np = (probes.0 - probes0.0) as f64;
            let deep = (
                shared.deep_rounds.load(Ordering::Relaxed),
                shared.deep_grab_ns.load(Ordering::Relaxed),
                shared.deep_ns.load(Ordering::Relaxed),
                shared.overlap_deep_grabs.load(Ordering::Relaxed),
                shared.overlap_deep_ns.load(Ordering::Relaxed),
            );
            let nd = (deep.0 - deep0.0) as f64;
            let nod = (deep.3 - deep0.3) as f64;
            let cpu = cpu_seconds();
            rates = Rates {
                out_fps: f64::from(frames) / secs,
                captures_s: (caps.0 - caps0.0) as f64 / secs,
                grab_ms: (caps.1 - caps0.1) as f64 / nc / 1e6,
                grab_max_ms,
                overlap_grab_ms: if no > 0.0 {
                    (caps.4 - caps0.4) as f64 / no / 1e6
                } else {
                    rates.overlap_grab_ms
                },
                analyse_us: (caps.2 - caps0.2) as f64 / nc / 1e3,
                probe_grab_ms: if np > 0.0 {
                    (probes.1 - probes0.1) as f64 / np / 1e6
                } else {
                    rates.probe_grab_ms
                },
                probe_us: if np > 0.0 {
                    (probes.2 - probes0.2) as f64 / np / 1e3
                } else {
                    rates.probe_us
                },
                probes_s: np / secs,
                overlap_deep_ms: if nod > 0.0 {
                    (deep.4 - deep0.4) as f64 / nod / 1e6
                } else {
                    rates.overlap_deep_ms
                },
                deep_grab_ms: if nd > 0.0 {
                    (deep.1 - deep0.1) as f64 / nd / 1e6
                } else {
                    rates.deep_grab_ms
                },
                deep_us: if nd > 0.0 {
                    (deep.2 - deep0.2) as f64 / nd / 1e3
                } else {
                    rates.deep_us
                },
                deep_s: nd / secs,
                cpu: (cpu - cpu0) / secs * 100.0,
            };
            let band = shared
                .latest
                .lock()
                .expect("latest lock")
                .as_ref()
                .map_or((0, 0, 0, 0), |m| m.band);
            let reason = shared.view.lock().expect("view lock").reason;
            let out = &renderer.out;
            let show = |c: Option<&color::C3>| c.map(|c| c.map(|v| (v * 255.0).round() as u8));
            eprintln!(
                "{:.1} fps out, {:.1} captures/s | grab {:.2} ms, max {:.1}, during probe {:.1}, during deep {:.1} (band {}x{}+{}+{}) | analyse {:.0} us | deep {:.1} ms + {:.0} us, {:.1}/s | probe {:.1} ms + {:.0} us, {:.2}/s ({}, {:?}) | render {:.0} us (filter {:.0}, grade {:.0}, solve {:.0}, encode {:.0}) | CPU {:.1} % | {} sent, {} unchanged skipped | {}LED0 {:?} mid {:?} last {:?}",
                rates.out_fps,
                rates.captures_s,
                rates.grab_ms,
                rates.grab_max_ms,
                rates.overlap_grab_ms,
                rates.overlap_deep_ms,
                band.2,
                band.3,
                band.0,
                band.1,
                rates.analyse_us,
                rates.deep_grab_ms,
                rates.deep_us,
                rates.deep_s,
                rates.probe_grab_ms,
                rates.probe_us,
                rates.probes_s,
                reason,
                renderer.sampler.used,
                render_us / n,
                stage[0] / n,
                stage[1] / n,
                stage[2] / n,
                stage[3] / n,
                rates.cpu,
                sent,
                sender.skipped,
                if renderer.dark.off {
                    "OFF "
                } else if renderer.dark.env < 1.0 {
                    "dimming "
                } else {
                    ""
                },
                show(out.first()),
                show(out.get(out.len() / 2)),
                show(out.last()),
            );
            if under_sock.is_some() {
                let u = under_light.out;
                eprintln!(
                    "  under ({}): out {:.3} {:.3} {:.3} (sum {:.3}, supply {})",
                    o.params.under.name(),
                    u[0],
                    u[1],
                    u[2],
                    u[0] + u[1] + u[2],
                    if under_light.guard.high {
                        "high"
                    } else {
                        "low"
                    }
                );
            }
            if o.verbose {
                eprintln!(
                    "  LEDs L {:?} | cuts {}",
                    renderer
                        .temporal
                        .y2
                        .iter()
                        .map(|c| (c[0] * 100.0).round() as i32)
                        .collect::<Vec<_>>(),
                    renderer.temporal.cuts
                );
            }
            (frames, sent, render_us, stage, window) = (0, 0, 0.0, [0.0; 4], Instant::now());
            sender.skipped = 0;
            caps0 = caps;
            probes0 = probes;
            deep0 = deep;
            cpu0 = cpu;
        }
        next += period;
        match next.checked_duration_since(Instant::now()) {
            Some(wait) => std::thread::sleep(wait),
            None => next = Instant::now(),
        }
    }
    stop.store(true, Ordering::Relaxed);
    if let Some(dir) = &o.preview {
        remove_preview(dir);
    }
    if let Some(d) = deeper {
        d.join()
            .map_err(|_| anyhow::anyhow!("deep thread panicked"))?;
    }
    if let Some(p) = prober {
        p.join()
            .map_err(|_| anyhow::anyhow!("probe thread panicked"))?;
    }
    capture
        .join()
        .map_err(|_| anyhow::anyhow!("capture thread panicked"))??;
    Ok(())
}

/// Stock firmware: one colour plus brightness, or three hue zones; power off in the dark.
fn drive_bar(
    o: &Options,
    session: &mut Session,
    r: &Renderer,
    off: &mut bool,
    off_at: &mut Instant,
    last_sent: &mut HashMap<&'static str, (String, Instant)>,
) {
    if r.dark.off && !*off {
        session.send("bg_set_power", json!(["off", "smooth", 600]));
        *off = true;
        *off_at = Instant::now();
    } else if !r.dark.off && *off && off_at.elapsed() >= MIN_OFF {
        session.send("bg_set_power", json!(["on", "sudden", 0]));
        *off = false;
    }
    if *off {
        return;
    }
    let to_rgb = |c: color::C3| {
        let s = c.map(|v| color::linear_to_srgb(v) * 255.0);
        Rgb {
            r: s[0],
            g: s[1],
            b: s[2],
        }
    };
    let commands: Vec<(&'static str, Value)> = if o.bar_zones {
        // The bar ignores value and would show a dark zone as full-brightness
        // white, so a dark zone is sent as 0 (a faint glow at most).
        // Three LEDs = three zones; `--spread` was applied by the renderer.
        let values: Vec<u32> = r
            .out
            .iter()
            .map(|c| to_rgb(*c))
            .map(|c| {
                if c.max() < 12.0 {
                    0
                } else {
                    lamp_colour(c, 1.0, 100).0
                }
            })
            .collect();
        vec![("set_segment_rgb", json!(values))]
    } else {
        let s = r.mean_srgb();
        let (rgb, bright) = lamp_colour(
            Rgb {
                r: s[0],
                g: s[1],
                b: s[2],
            },
            1.0,
            100,
        );
        let fade = if o.fade_ms == 0 {
            json!(["sudden", 0])
        } else {
            json!(["smooth", o.fade_ms])
        };
        vec![
            ("bg_set_rgb", json!([rgb, fade[0], fade[1]])),
            ("bg_set_bright", json!([bright, fade[0], fade[1]])),
        ]
    };
    // UDP can lose datagrams: repeat an unchanged command now and then, not every frame.
    for (method, params) in commands {
        let key = params.to_string();
        let stale = last_sent
            .get(method)
            .is_none_or(|(k, at)| *k != key || at.elapsed() > RESEND_AFTER);
        if stale {
            session.send(method, params);
            last_sent.insert(method, (key, Instant::now()));
        }
    }
}

/// What the bar was doing before we took over.
#[derive(Clone, Copy, Debug)]
struct Prior {
    power: bool,
    /// 1 = colour, 2 = colour temperature.
    mode: u8,
    ct: u32,
    rgb: u32,
    bright: u8,
}

/// Reads the rear light's state over the bar's TCP port. Best effort: the bar
/// closes that port on anyone who sent it too many commands recently.
fn read_prior(ip: &str) -> Option<Prior> {
    use std::io::{BufRead, BufReader, Write};
    let addr = (ip, 55443u16).to_socket_addrs().ok()?.next()?;
    let mut sock = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)).ok()?;
    sock.set_read_timeout(Some(Duration::from_millis(800)))
        .ok()?;
    sock.write_all(b"{\"id\":1,\"method\":\"get_prop\",\"params\":[\"bg_power\",\"bg_lmode\",\"bg_ct\",\"bg_rgb\",\"bg_bright\"]}\r\n").ok()?;
    let mut line = String::new();
    BufReader::new(sock).read_line(&mut line).ok()?;
    let reply: Value = serde_json::from_str(&line).ok()?;
    let v = reply["result"].as_array()?;
    let num = |i: usize| v.get(i)?.as_str()?.parse::<u32>().ok();
    Some(Prior {
        power: v.first()?.as_str()? == "on",
        mode: num(1)? as u8,
        ct: num(2)?,
        rgb: num(3).unwrap_or(0),
        bright: num(4)?.clamp(1, 100) as u8,
    })
}

fn restore(ip: &str, prior: Prior) {
    let Ok(mut session) = Session::open(ip) else {
        eprintln!("could not reach the bar to restore it");
        return;
    };
    // UDP can lose datagrams, so say it three times.
    for _ in 0..3 {
        if !prior.power {
            session.send("bg_set_power", json!(["off", "smooth", 300]));
        } else if prior.mode == 1 {
            session.send("bg_set_scene", json!(["color", prior.rgb, prior.bright]));
        } else {
            session.send("bg_set_power", json!(["on", "sudden", 0]));
            session.send("bg_set_ct_abx", json!([prior.ct, "smooth", 300]));
            session.send("bg_set_bright", json!([prior.bright, "smooth", 300]));
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

fn main() -> Result<()> {
    let options = parse_args()?;
    if options.dump_config {
        let (profile, _) = load_profile(options.profile_path.as_ref());
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "params": options.params.to_json(),
                "profile": profile.to_json(),
                "profile_path": options.profile_path.as_ref().map(|p| p.display().to_string()),
                "patterns": patterns::NAMES,
                "presets": lugn_ambilight::config::PRESETS,
            }))?
        );
        return Ok(());
    }
    let prior = if options.target == Target::Bar {
        let prior = read_prior(&options.ip).or(options.restore.map(|(ct, bright)| Prior {
            power: true,
            mode: 2,
            ct,
            rgb: 0,
            bright,
        }));
        match prior {
            Some(p) => eprintln!("will restore the bar afterwards: {p:?}"),
            None => eprintln!(
                "could not read the bar's state; it stays as the stream leaves it (pass --restore-ct and --restore-bright)"
            ),
        }
        prior
    } else {
        // The firmware returns to its solid colour by itself after the stream timeout.
        None
    };
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    ctrlc::set_handler(move || flag.store(true, Ordering::Relaxed))?;
    // SIGHUP re-reads the profile instead of stopping (ctrlc's `termination`
    // feature would treat it like SIGTERM).
    // SAFETY: the handler only stores to an atomic, which is async-signal-safe.
    unsafe {
        libc::signal(libc::SIGHUP, on_sighup as *const () as libc::sighandler_t);
    }
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&options, &stop)))
        .unwrap_or_else(|_| Err(anyhow::anyhow!("internal error (panic)")));
    if let Some(prior) = prior {
        restore(&options.ip, prior);
    }
    result
}
