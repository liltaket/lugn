//! Browser context from the Lugn extension (protocol/BROWSER.md).
//!
//! The extension talks to `lugn-browser-host` over native messaging; the host
//! forwards frames to a Unix socket that only this user can open. Everything
//! arriving here is untrusted: frames are length bounded, parsed against closed
//! sets, rate limited and re-based to the agent's clock before they become an
//! observation, so a compromised extension cannot push free text or future
//! timestamps through the agent. Nothing here reads a URL or a title.
use crate::{control::now_ms, state::Event};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::mpsc::{self, Sender},
    time::Instant,
};

/// Largest frame accepted from the host, as in BROWSER.md.
pub const MAX_FRAME: usize = 64 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_WINDOWS: usize = 8;
const MAX_BACKGROUND: usize = 6;
/// Silence after which the browser feed is unknown again.
const EXPIRY: Duration = Duration::from_secs(45);
/// A keepalive-only snapshot refreshes the published observation at most this often.
const REFRESH: Duration = Duration::from_secs(20);
/// Timestamps that moved less than this are not a change (receipt jitter).
const TIME_TOLERANCE_MS: u64 = 2_000;
/// Interaction times move constantly while the pointer does; coarser still.
const INTERACTION_TOLERANCE_MS: u64 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowState {
    Normal,
    Maximized,
    Fullscreen,
    Minimized,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Video,
    Music,
    Assistant,
    Mail,
    Learning,
    Docs,
    Code,
    Social,
    Search,
    News,
    Shopping,
    Other,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Page {
    Watch,
    Shorts,
    Home,
    Results,
    Channel,
    Playlist,
    Live,
    Other,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaState {
    Loading,
    Playing,
    Paused,
    Buffering,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserMedia {
    pub state: MediaState,
    pub state_ms: Option<u64>,
    pub changed_ms: Option<u64>,
    pub fullscreen: bool,
    pub ad: bool,
    pub live: bool,
    pub interaction_ms: Option<u64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserTab {
    pub category: Category,
    pub site: Option<String>,
    pub page: Option<Page>,
    pub page_ms: Option<u64>,
    pub activated_ms: Option<u64>,
    pub audible: bool,
    pub visible: bool,
    pub media: Option<BrowserMedia>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserWindow {
    pub focused: bool,
    pub focused_ms: Option<u64>,
    pub state: WindowState,
    pub tab: Option<BrowserTab>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackgroundTab {
    pub category: Category,
    pub site: Option<String>,
    pub state: Option<MediaState>,
    pub audible: bool,
}
/// What the state snapshot's `observations.browser` carries.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BrowserObservation {
    pub name: String,
    pub updated_ms: u64,
    pub focused: bool,
    pub windows: Vec<BrowserWindow>,
    pub background: Vec<BackgroundTab>,
}

// ---- wire (extension to agent) -------------------------------------------

#[derive(Deserialize)]
struct Head {
    r#type: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireHello {
    #[allow(dead_code)]
    r#type: String,
    protocol: u32,
    extension_version: String,
    browser: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireSnapshot {
    #[allow(dead_code)]
    r#type: String,
    protocol: u32,
    seq: u64,
    at_ms: u64,
    focused: bool,
    #[serde(default)]
    windows: Vec<WireWindow>,
    #[serde(default)]
    background: Vec<BackgroundTab>,
    browser: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireWindow {
    focused: bool,
    focused_at_ms: Option<u64>,
    state: WindowState,
    tab: Option<WireTab>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireTab {
    category: Category,
    site: Option<String>,
    page: Option<Page>,
    page_at_ms: Option<u64>,
    activated_at_ms: Option<u64>,
    audible: bool,
    visible: bool,
    media: Option<WireMedia>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireMedia {
    state: MediaState,
    state_at_ms: Option<u64>,
    changed_at_ms: Option<u64>,
    fullscreen: bool,
    ad: bool,
    live: bool,
    interaction_at_ms: Option<u64>,
}

/// Fixed error codes sent back to the extension before closing.
pub const ERR_MALFORMED: &str = "malformed";
pub const ERR_PROTOCOL: &str = "unsupported_protocol";
pub const ERR_TOO_LARGE: &str = "too_large";
pub const ERR_RATE: &str = "rate_limited";

fn valid_site(site: &str) -> bool {
    let bytes = site.as_bytes();
    (1..=24).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}
fn valid_name(name: &str) -> bool {
    (1..=24).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}
fn valid_version(version: &str) -> bool {
    (1..=32).contains(&version.len())
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-_".contains(&b))
}
fn site_ok(site: &Option<String>) -> bool {
    site.as_deref().is_none_or(valid_site)
}

/// Token bucket: 20 frames per second, bursts of 40.
pub struct RateLimiter {
    tokens: f64,
    last: Instant,
}
impl RateLimiter {
    const RATE: f64 = 20.0;
    const BURST: f64 = 40.0;
    pub fn new(now: Instant) -> Self {
        Self {
            tokens: Self::BURST,
            last: now,
        }
    }
    pub fn allow(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * Self::RATE).min(Self::BURST);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Handled {
    Welcome,
    Observation(Box<BrowserObservation>),
}

/// State of one native host connection.
pub struct Session {
    name: String,
    last_seq: Option<u64>,
    limiter: RateLimiter,
}
impl Session {
    pub fn new(now: Instant) -> Self {
        Self {
            name: "browser".into(),
            last_seq: None,
            limiter: RateLimiter::new(now),
        }
    }
    /// Validates one frame. The error is the fixed code to send before closing.
    pub fn handle(
        &mut self,
        frame: &[u8],
        receipt_ms: u64,
        now: Instant,
    ) -> Result<Handled, &'static str> {
        if !self.limiter.allow(now) {
            return Err(ERR_RATE);
        }
        let head: Head = serde_json::from_slice(frame).map_err(|_| ERR_MALFORMED)?;
        match head.r#type.as_str() {
            "hello" => {
                let hello: WireHello = serde_json::from_slice(frame).map_err(|_| ERR_MALFORMED)?;
                if hello.protocol != 1 {
                    return Err(ERR_PROTOCOL);
                }
                if !valid_version(&hello.extension_version)
                    || hello.browser.as_deref().is_some_and(|b| !valid_name(b))
                {
                    return Err(ERR_MALFORMED);
                }
                if let Some(name) = hello.browser {
                    self.name = name;
                }
                Ok(Handled::Welcome)
            }
            "snapshot" => {
                let wire: WireSnapshot =
                    serde_json::from_slice(frame).map_err(|_| ERR_MALFORMED)?;
                if wire.protocol != 1 {
                    return Err(ERR_PROTOCOL);
                }
                // Sequence numbers only have to rise within one connection; a
                // host that reconnects to a restarted agent replays its last frame.
                if self.last_seq.is_some_and(|last| wire.seq <= last)
                    || wire.seq > MAX_SAFE_INTEGER
                    || wire.at_ms > MAX_SAFE_INTEGER
                {
                    return Err(ERR_MALFORMED);
                }
                if let Some(name) = &wire.browser {
                    if !valid_name(name) {
                        return Err(ERR_MALFORMED);
                    }
                    self.name = name.clone();
                }
                let observation = observe(&self.name, wire, receipt_ms)?;
                self.last_seq = Some(observation.0);
                Ok(Handled::Observation(Box::new(observation.1)))
            }
            _ => Err(ERR_MALFORMED),
        }
    }
}

/// Re-bases `field` (extension clock) onto the agent's receipt time.
fn rebase(field: Option<u64>, at_ms: u64, receipt_ms: u64) -> Result<Option<u64>, &'static str> {
    match field {
        None => Ok(None),
        Some(value) if value > MAX_SAFE_INTEGER => Err(ERR_MALFORMED),
        // A time in the future of the snapshot is clamped to the snapshot itself.
        Some(value) => Ok(Some(receipt_ms.saturating_sub(at_ms.saturating_sub(value)))),
    }
}

fn observe(
    name: &str,
    wire: WireSnapshot,
    receipt_ms: u64,
) -> Result<(u64, BrowserObservation), &'static str> {
    if wire.windows.len() > MAX_WINDOWS || wire.background.len() > MAX_BACKGROUND {
        return Err(ERR_MALFORMED);
    }
    if wire.background.iter().any(|tab| !site_ok(&tab.site)) {
        return Err(ERR_MALFORMED);
    }
    let at = wire.at_ms;
    let mut windows = Vec::with_capacity(wire.windows.len());
    for window in wire.windows {
        let tab = match window.tab {
            None => None,
            Some(tab) => {
                if !site_ok(&tab.site) {
                    return Err(ERR_MALFORMED);
                }
                let media = match tab.media {
                    None => None,
                    Some(media) => Some(BrowserMedia {
                        state: media.state,
                        state_ms: rebase(media.state_at_ms, at, receipt_ms)?,
                        changed_ms: rebase(media.changed_at_ms, at, receipt_ms)?,
                        fullscreen: media.fullscreen,
                        ad: media.ad,
                        live: media.live,
                        interaction_ms: rebase(media.interaction_at_ms, at, receipt_ms)?,
                    }),
                };
                Some(BrowserTab {
                    category: tab.category,
                    site: tab.site,
                    page: tab.page,
                    page_ms: rebase(tab.page_at_ms, at, receipt_ms)?,
                    activated_ms: rebase(tab.activated_at_ms, at, receipt_ms)?,
                    audible: tab.audible,
                    visible: tab.visible,
                    media,
                })
            }
        };
        windows.push(BrowserWindow {
            focused: window.focused,
            focused_ms: rebase(window.focused_at_ms, at, receipt_ms)?,
            state: window.state,
            tab,
        });
    }
    Ok((
        wire.seq,
        BrowserObservation {
            name: name.into(),
            updated_ms: receipt_ms,
            focused: wire.focused,
            windows,
            background: wire.background,
        },
    ))
}

/// Both absent, or both present and `same`.
fn both<T>(a: &Option<T>, b: &Option<T>, same: impl Fn(&T, &T) -> bool) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => same(a, b),
        _ => false,
    }
}
fn near(a: Option<u64>, b: Option<u64>, tolerance: u64) -> bool {
    both(&a, &b, |a, b| a.abs_diff(*b) <= tolerance)
}
fn same_media(a: &BrowserMedia, b: &BrowserMedia) -> bool {
    a.state == b.state
        && a.fullscreen == b.fullscreen
        && a.ad == b.ad
        && a.live == b.live
        && near(a.state_ms, b.state_ms, TIME_TOLERANCE_MS)
        && near(a.changed_ms, b.changed_ms, TIME_TOLERANCE_MS)
        && near(a.interaction_ms, b.interaction_ms, INTERACTION_TOLERANCE_MS)
}
fn same_tab(a: &BrowserTab, b: &BrowserTab) -> bool {
    a.category == b.category
        && a.site == b.site
        && a.page == b.page
        && a.audible == b.audible
        && a.visible == b.visible
        && near(a.page_ms, b.page_ms, TIME_TOLERANCE_MS)
        && near(a.activated_ms, b.activated_ms, TIME_TOLERANCE_MS)
        && both(&a.media, &b.media, same_media)
}
/// True when the observations only differ by receipt jitter and `updated_ms`,
/// so a keepalive snapshot is not a state change.
pub fn same_observation(a: &BrowserObservation, b: &BrowserObservation) -> bool {
    a.name == b.name
        && a.focused == b.focused
        && a.background == b.background
        && a.windows.len() == b.windows.len()
        && a.windows.iter().zip(&b.windows).all(|(a, b)| {
            a.focused == b.focused
                && a.state == b.state
                && near(a.focused_ms, b.focused_ms, TIME_TOLERANCE_MS)
                && both(&a.tab, &b.tab, same_tab)
        })
}

// ---- framing ----------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub enum FrameError {
    TooLarge,
    Truncated,
    Io,
}
/// Reads native messaging frames (u32 native-endian length, then the payload).
/// `next` is cancel safe: partial frames stay in the buffer.
#[derive(Default)]
pub struct FrameReader {
    buffer: Vec<u8>,
}
impl FrameReader {
    pub async fn next<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> Result<Option<Vec<u8>>, FrameError> {
        loop {
            if self.buffer.len() >= 4 {
                let length = u32::from_ne_bytes(self.buffer[..4].try_into().unwrap()) as usize;
                if length > MAX_FRAME {
                    return Err(FrameError::TooLarge);
                }
                if self.buffer.len() >= 4 + length {
                    let frame = self.buffer[4..4 + length].to_vec();
                    self.buffer.drain(..4 + length);
                    return Ok(Some(frame));
                }
            }
            let read = reader
                .read_buf(&mut self.buffer)
                .await
                .map_err(|_| FrameError::Io)?;
            if read == 0 {
                return if self.buffer.is_empty() {
                    Ok(None)
                } else {
                    Err(FrameError::Truncated)
                };
            }
        }
    }
}
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
) -> std::io::Result<()> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
    frame.extend_from_slice(payload);
    writer.write_all(&frame).await?;
    writer.flush().await
}
fn error_frame(reason: &str) -> Vec<u8> {
    format!(r#"{{"type":"error","reason":"{reason}"}}"#).into_bytes()
}

// ---- server -----------------------------------------------------------------

#[derive(Clone)]
pub struct Settings {
    pub path: PathBuf,
    pub expiry: Duration,
    pub refresh: Duration,
}
impl Settings {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            expiry: EXPIRY,
            refresh: REFRESH,
        }
    }
}

/// `$XDG_RUNTIME_DIR/lugn-linux-agent/browser.sock` unless configured.
pub fn socket_path(configured: Option<&Path>) -> Result<PathBuf> {
    if let Some(path) = configured {
        return Ok(path.to_owned());
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").context("XDG_RUNTIME_DIR missing")?;
    Ok(Path::new(&runtime)
        .join("lugn-linux-agent")
        .join("browser.sock"))
}

fn own_uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn bind(path: &Path) -> Result<UnixListener> {
    let directory = path.parent().context("socket path has no directory")?;
    match std::fs::symlink_metadata(directory) {
        Ok(metadata) => {
            ensure!(
                metadata.is_dir() && metadata.uid() == own_uid(),
                "socket directory must be a directory owned by this user"
            );
            std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))?;
        }
        Err(_) => {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(directory)?;
        }
    }
    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        ensure!(
            metadata.file_type().is_socket(),
            "browser socket path exists and is not a socket"
        );
        // A live socket means another agent serves it; a dead one is stale.
        if std::os::unix::net::UnixStream::connect(path).is_ok() {
            bail!("another agent already serves the browser socket");
        }
        std::fs::remove_file(path)?;
    }
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

pub fn cleanup(path: &Path) {
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_socket()) {
        let _ = std::fs::remove_file(path);
    }
}

pub async fn run(settings: Settings, tx: Sender<Event>) {
    let mut retry = 1;
    loop {
        let start = Instant::now();
        if let Err(error) = serve(&settings, &tx).await {
            eprintln!("Browser socket unavailable: {error}");
        }
        if tx.send(Event::Browser(None)).await.is_err() {
            return;
        }
        if start.elapsed() > Duration::from_secs(60) {
            retry = 1;
        }
        tokio::time::sleep(Duration::from_secs(retry)).await;
        retry = (retry * 2).min(60);
    }
}

/// Most simultaneous native hosts; the oldest goes when another arrives.
const MAX_CONNECTIONS: usize = 8;

/// What a connection task tells `serve`, which alone decides what is published.
enum Note {
    /// The host named its browser.
    Hello(u64, String),
    /// A snapshot worth publishing arrived.
    Update(u64, String, Box<BrowserObservation>),
    /// The feed went silent past its expiry.
    Silent(u64),
    /// The connection ended.
    Closed(u64),
}

struct Peer {
    name: Option<String>,
    observation: Option<BrowserObservation>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Peer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The browser to publish: one that has focus, else the most recently updated.
fn pick(peers: &HashMap<u64, Peer>) -> Option<(u64, &BrowserObservation)> {
    peers
        .iter()
        .filter_map(|(id, peer)| Some((*id, peer.observation.as_ref()?)))
        .max_by_key(|(id, o)| (o.focused, o.updated_ms, *id))
}

async fn serve(settings: &Settings, tx: &Sender<Event>) -> Result<()> {
    let listener = bind(&settings.path)?;
    // One connection per browser, so two browsers never evict each other.
    let mut peers: HashMap<u64, Peer> = HashMap::new();
    let mut published: Option<String> = None;
    let mut next_id = 0u64;
    let (notes_tx, mut notes) = mpsc::channel::<Note>(32);
    loop {
        let (id, updated) = tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                // SO_PEERCRED: the 0700 directory already keeps other users out; this
                // also refuses a process that somehow got the descriptor.
                if stream.peer_cred().map(|c| c.uid()).ok() != Some(own_uid()) {
                    continue;
                }
                next_id += 1;
                if peers.len() >= MAX_CONNECTIONS {
                    if let Some(oldest) = peers.keys().min().copied() {
                        peers.remove(&oldest);
                    }
                }
                let task = tokio::spawn(connection(
                    next_id,
                    stream,
                    settings.clone(),
                    notes_tx.clone(),
                ));
                peers.insert(next_id, Peer { name: None, observation: None, task });
                (next_id, false)
            }
            note = notes.recv() => {
                let Some(note) = note else { return Ok(()) };
                match note {
                    Note::Hello(id, name) => {
                        claim(&mut peers, id, name);
                        (id, false)
                    }
                    Note::Update(id, name, observation) => {
                        claim(&mut peers, id, name);
                        if let Some(peer) = peers.get_mut(&id) {
                            peer.observation = Some(*observation);
                        }
                        (id, true)
                    }
                    Note::Silent(id) => {
                        if let Some(peer) = peers.get_mut(&id) {
                            peer.observation = None;
                        }
                        (id, false)
                    }
                    Note::Closed(id) => {
                        peers.remove(&id);
                        (id, false)
                    }
                }
            }
        };
        // Publish when the chosen browser changed, or when it sent news.
        let chosen = pick(&peers).map(|(chosen, o)| (chosen, o.clone()));
        let event = match chosen {
            None if published.take().is_some() => Some(None),
            Some((chosen, o))
                if published.as_deref() != Some(o.name.as_str()) || (updated && chosen == id) =>
            {
                published = Some(o.name.clone());
                Some(Some(o))
            }
            _ => None,
        };
        if let Some(event) = event {
            if tx.send(Event::Browser(event)).await.is_err() {
                return Ok(());
            }
        }
    }
}

/// Registers `name` for connection `id` and drops any other connection of the
/// same browser, which is a stale one: its host reconnected.
fn claim(peers: &mut HashMap<u64, Peer>, id: u64, name: String) {
    let stale: Vec<u64> = peers
        .iter()
        .filter(|(other, peer)| **other != id && peer.name.as_deref() == Some(name.as_str()))
        .map(|(other, _)| *other)
        .collect();
    for other in stale {
        peers.remove(&other);
    }
    if let Some(peer) = peers.get_mut(&id) {
        peer.name = Some(name);
    }
}

async fn connection(id: u64, mut stream: UnixStream, settings: Settings, notes: Sender<Note>) {
    let mut reader = FrameReader::default();
    let mut session = Session::new(Instant::now());
    let mut published: Option<(BrowserObservation, Instant)> = None;
    let mut deadline: Option<Instant> = None;
    loop {
        let read = reader.next(&mut stream);
        let frame = match deadline {
            Some(at) => {
                tokio::select! {
                    result = read => result,
                    _ = tokio::time::sleep_until(at) => {
                        deadline = None;
                        published = None;
                        if notes.send(Note::Silent(id)).await.is_err() { return; }
                        continue;
                    }
                }
            }
            None => read.await,
        };
        let frame = match frame {
            Ok(Some(frame)) => frame,
            Ok(None) | Err(FrameError::Truncated | FrameError::Io) => break,
            Err(FrameError::TooLarge) => {
                let _ = write_frame(&mut stream, &error_frame(ERR_TOO_LARGE)).await;
                break;
            }
        };
        match session.handle(&frame, now_ms(), Instant::now()) {
            Ok(Handled::Welcome) => {
                if write_frame(&mut stream, br#"{"type":"welcome","protocol":1}"#)
                    .await
                    .is_err()
                {
                    break;
                }
                if notes
                    .send(Note::Hello(id, session.name.clone()))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Ok(Handled::Observation(observation)) => {
                let now = Instant::now();
                deadline = Some(now + settings.expiry);
                let emit = match &published {
                    None => true,
                    Some((previous, at)) => {
                        !same_observation(previous, &observation)
                            || now.duration_since(*at) >= settings.refresh
                    }
                };
                if emit {
                    let note = Note::Update(id, session.name.clone(), observation.clone());
                    if notes.send(note).await.is_err() {
                        return;
                    }
                    published = Some((*observation, now));
                }
            }
            Err(reason) => {
                let _ = write_frame(&mut stream, &error_frame(reason)).await;
                break;
            }
        }
    }
    let _ = notes.send(Note::Closed(id)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    const AT: u64 = 1_792_152_000_000;
    const RECEIPT: u64 = 5_000_000_000_000;

    fn snapshot(seq: u64) -> String {
        format!(
            r#"{{"type":"snapshot","protocol":1,"seq":{seq},"at_ms":{AT},"focused":true,
"windows":[{{"focused":true,"focused_at_ms":{f},"state":"fullscreen","tab":{{
"category":"video","site":"youtube","page":"watch","page_at_ms":{p},"activated_at_ms":{a},
"audible":true,"visible":true,"media":{{"state":"playing","state_at_ms":{s},"changed_at_ms":{p},
"fullscreen":true,"ad":false,"live":false,"interaction_at_ms":{i}}}}}}}],
"background":[{{"category":"music","site":"youtube_music","state":"playing","audible":true}}]}}"#,
            f = AT - 10_000,
            p = AT - 100_000,
            a = AT - 200_000,
            s = AT - 50_000,
            i = AT - 1_000,
        )
    }
    fn handle(session: &mut Session, frame: &str) -> Result<Handled, &'static str> {
        session.handle(frame.as_bytes(), RECEIPT, Instant::now())
    }

    #[test]
    fn valid_snapshot_is_rebased_onto_the_agent_clock() {
        let mut session = Session::new(Instant::now());
        let hello = r#"{"type":"hello","protocol":1,"extension_version":"0.1.0","browser":"zen"}"#;
        assert_eq!(handle(&mut session, hello), Ok(Handled::Welcome));
        let Ok(Handled::Observation(obs)) = handle(&mut session, &snapshot(1)) else {
            panic!("snapshot rejected");
        };
        assert_eq!(obs.name, "zen");
        assert_eq!(obs.updated_ms, RECEIPT);
        let window = &obs.windows[0];
        assert_eq!(window.focused_ms, Some(RECEIPT - 10_000));
        assert_eq!(window.state, WindowState::Fullscreen);
        let tab = window.tab.as_ref().unwrap();
        assert_eq!(tab.page_ms, Some(RECEIPT - 100_000));
        assert_eq!(tab.activated_ms, Some(RECEIPT - 200_000));
        let media = tab.media.as_ref().unwrap();
        assert_eq!(media.state_ms, Some(RECEIPT - 50_000));
        assert_eq!(media.interaction_ms, Some(RECEIPT - 1_000));
        assert_eq!(obs.background[0].site.as_deref(), Some("youtube_music"));
    }

    #[test]
    fn a_skewed_extension_clock_cannot_shift_or_invent_times() {
        let mut session = Session::new(Instant::now());
        // A time after the snapshot is clamped to the receipt time.
        let future = snapshot(1).replace(&(AT - 1_000).to_string(), &(AT + 99_999).to_string());
        let Ok(Handled::Observation(obs)) = handle(&mut session, &future) else {
            panic!("rejected");
        };
        let media = obs.windows[0].tab.as_ref().unwrap().media.as_ref().unwrap();
        assert_eq!(media.interaction_ms, Some(RECEIPT));
        // An absurdly old time cannot underflow.
        let old = snapshot(2).replace(&(AT - 1_000).to_string(), "0");
        let Ok(Handled::Observation(obs)) = handle(&mut session, &old) else {
            panic!("rejected");
        };
        let media = obs.windows[0].tab.as_ref().unwrap().media.as_ref().unwrap();
        assert_eq!(media.interaction_ms, Some(RECEIPT.saturating_sub(AT)));
        // Beyond the JSON safe integer is malformed.
        let huge = snapshot(3).replace(&(AT - 1_000).to_string(), "9007199254740993");
        assert_eq!(handle(&mut session, &huge), Err(ERR_MALFORMED));
    }

    #[test]
    fn closed_sets_bounds_and_unknown_fields_are_enforced() {
        let reject = |frame: String| {
            let mut session = Session::new(Instant::now());
            assert_eq!(handle(&mut session, &frame), Err(ERR_MALFORMED), "{frame}");
        };
        reject(snapshot(1).replace("\"video\"", "\"adult\""));
        reject(snapshot(1).replace("\"watch\"", "\"/watch?v=secret\""));
        reject(snapshot(1).replace("\"youtube\"", "\"You Tube.com\""));
        reject(snapshot(1).replace("\"youtube\"", "\"a_very_long_site_key_over_the_limit\""));
        reject(snapshot(1).replace("\"fullscreen\",\"tab\"", "\"windowed\",\"tab\""));
        reject(snapshot(1).replace("\"playing\",\"state_at_ms\"", "\"seeking\",\"state_at_ms\""));
        reject(snapshot(1).replace("\"seq\":1", "\"seq\":1,\"title\":\"A private title\""));
        reject(snapshot(1).replace(
            "\"audible\":true,\"visible\"",
            "\"url\":\"https://x\",\"audible\":true,\"visible\"",
        ));
        reject(r#"{"type":"snapshot","protocol":1,"seq":1}"#.into());
        reject(r#"{"type":"surprise"}"#.into());
        reject("not json".into());
        reject(
            r#"{"type":"hello","protocol":1,"extension_version":"0.1.0 beta","browser":"zen"}"#
                .into(),
        );
        reject(
            r#"{"type":"hello","protocol":1,"extension_version":"0.1.0","browser":"Zen Browser"}"#
                .into(),
        );
        let window = r#"{"focused":false,"state":"normal","tab":null}"#;
        let many = format!(
            r#"{{"type":"snapshot","protocol":1,"seq":1,"at_ms":{AT},"focused":false,"windows":[{}],"background":[]}}"#,
            [window; 9].join(",")
        );
        reject(many);
        let ok_eight = format!(
            r#"{{"type":"snapshot","protocol":1,"seq":1,"at_ms":{AT},"focused":false,"windows":[{}],"background":[]}}"#,
            [window; 8].join(",")
        );
        assert!(matches!(
            handle(&mut Session::new(Instant::now()), &ok_eight),
            Ok(Handled::Observation(_))
        ));
        let tab = r#"{"category":"other","site":null,"audible":false}"#;
        let many_background = format!(
            r#"{{"type":"snapshot","protocol":1,"seq":1,"at_ms":{AT},"focused":false,"windows":[],"background":[{}]}}"#,
            vec![tab.replace("}", ",\"state\":null}"); 7].join(",")
        );
        reject(many_background);
    }

    #[test]
    fn protocol_version_and_sequence_are_checked() {
        let mut session = Session::new(Instant::now());
        assert_eq!(
            handle(
                &mut session,
                r#"{"type":"hello","protocol":2,"extension_version":"1"}"#
            ),
            Err(ERR_PROTOCOL)
        );
        assert_eq!(
            handle(
                &mut session,
                &snapshot(1).replace("\"protocol\":1", "\"protocol\":2")
            ),
            Err(ERR_PROTOCOL)
        );
        assert!(handle(&mut session, &snapshot(5)).is_ok());
        assert_eq!(handle(&mut session, &snapshot(5)), Err(ERR_MALFORMED));
        assert_eq!(handle(&mut session, &snapshot(4)), Err(ERR_MALFORMED));
        assert!(handle(&mut session, &snapshot(6)).is_ok());
        // A new connection (host reconnected after an agent restart) accepts a replayed number.
        let mut fresh = Session::new(Instant::now());
        assert!(handle(&mut fresh, &snapshot(6)).is_ok());
    }

    #[test]
    fn rate_limit_is_twenty_per_second_with_bursts_of_forty() {
        let start = Instant::now();
        let mut limiter = RateLimiter::new(start);
        assert!((0..40).all(|_| limiter.allow(start)));
        assert!(!limiter.allow(start));
        // 100 ms refills two tokens.
        let later = start + Duration::from_millis(100);
        assert!(limiter.allow(later) && limiter.allow(later) && !limiter.allow(later));
        // A long pause refills only up to the burst.
        let much_later = later + Duration::from_secs(60);
        assert!((0..40).all(|_| limiter.allow(much_later)));
        assert!(!limiter.allow(much_later));
        let mut session = Session::new(start);
        let ping = r#"{"type":"hello","protocol":1,"extension_version":"1"}"#;
        for _ in 0..40 {
            assert_eq!(
                session.handle(ping.as_bytes(), RECEIPT, start),
                Ok(Handled::Welcome)
            );
        }
        assert_eq!(
            session.handle(ping.as_bytes(), RECEIPT, start),
            Err(ERR_RATE)
        );
    }

    #[test]
    fn keepalives_are_not_changes_but_state_and_time_jumps_are() {
        let mut session = Session::new(Instant::now());
        let first = match handle(&mut session, &snapshot(1)) {
            Ok(Handled::Observation(o)) => *o,
            _ => panic!(),
        };
        // Same snapshot received 20 ms later: only receipt jitter differs.
        let Ok(Handled::Observation(again)) =
            session.handle(snapshot(2).as_bytes(), RECEIPT + 20, Instant::now())
        else {
            panic!()
        };
        assert!(same_observation(&first, &again));
        assert_ne!(first.updated_ms, again.updated_ms);
        let paused =
            snapshot(3).replace("\"playing\",\"state_at_ms\"", "\"paused\",\"state_at_ms\"");
        let Ok(Handled::Observation(paused)) = handle(&mut session, &paused) else {
            panic!()
        };
        assert!(!same_observation(&first, &paused));
        // Mouse movement on the video page moves interaction by seconds, not a change.
        let moved = snapshot(4).replace(&(AT - 1_000).to_string(), &(AT - 400).to_string());
        let Ok(Handled::Observation(moved)) = handle(&mut session, &moved) else {
            panic!()
        };
        assert!(same_observation(&first, &moved));
        let later = snapshot(5).replace(&(AT - 1_000).to_string(), &(AT + 20_000).to_string());
        let Ok(Handled::Observation(later)) = handle(&mut session, &later) else {
            panic!()
        };
        // Clamped to the receipt time: 1 s ahead of the first, still within tolerance.
        assert!(same_observation(&first, &later));
    }

    #[tokio::test]
    async fn frames_are_length_prefixed_bounded_and_cancel_safe() {
        let (mut client, mut server) = tokio::io::duplex(64);
        let mut reader = FrameReader::default();
        write_frame(&mut client, b"hello").await.unwrap();
        assert_eq!(reader.next(&mut server).await, Ok(Some(b"hello".to_vec())));
        // Two frames in one write, then a frame split across writes and a cancelled read.
        let mut both = Vec::new();
        for payload in [b"a".as_slice(), b"bc".as_slice()] {
            both.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
            both.extend_from_slice(payload);
        }
        client.write_all(&both).await.unwrap();
        assert_eq!(reader.next(&mut server).await, Ok(Some(b"a".to_vec())));
        assert_eq!(reader.next(&mut server).await, Ok(Some(b"bc".to_vec())));
        client.write_all(&5u32.to_ne_bytes()).await.unwrap();
        client.write_all(b"12").await.unwrap();
        let cancelled =
            tokio::time::timeout(Duration::from_millis(30), reader.next(&mut server)).await;
        assert!(cancelled.is_err(), "half a frame must not complete");
        client.write_all(b"345").await.unwrap();
        assert_eq!(reader.next(&mut server).await, Ok(Some(b"12345".to_vec())));
        // Clean EOF between frames is None; EOF inside a frame is truncation.
        client.write_all(&9u32.to_ne_bytes()).await.unwrap();
        client.write_all(b"xx").await.unwrap();
        drop(client);
        assert_eq!(reader.next(&mut server).await, Err(FrameError::Truncated));
        let (client, mut server) = tokio::io::duplex(64);
        drop(client);
        assert_eq!(FrameReader::default().next(&mut server).await, Ok(None));
    }

    #[tokio::test]
    async fn oversize_frames_are_refused_before_buffering_them() {
        let (mut client, mut server) = tokio::io::duplex(64);
        client
            .write_all(&((MAX_FRAME as u32) + 1).to_ne_bytes())
            .await
            .unwrap();
        assert_eq!(
            FrameReader::default().next(&mut server).await,
            Err(FrameError::TooLarge)
        );
        let (mut client, mut server) = tokio::io::duplex(MAX_FRAME + 8);
        write_frame(&mut client, &vec![b' '; MAX_FRAME])
            .await
            .unwrap();
        assert_eq!(
            FrameReader::default()
                .next(&mut server)
                .await
                .unwrap()
                .unwrap()
                .len(),
            MAX_FRAME
        );
    }

    struct Harness {
        _dir: tempfile::TempDir,
        path: PathBuf,
        rx: mpsc::Receiver<Event>,
        task: tokio::task::JoinHandle<()>,
    }
    async fn start(expiry_ms: u64, refresh_ms: u64) -> Harness {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent").join("browser.sock");
        let (tx, rx) = mpsc::channel(32);
        let mut settings = Settings::new(path.clone());
        settings.expiry = Duration::from_millis(expiry_ms);
        settings.refresh = Duration::from_millis(refresh_ms);
        let task = tokio::spawn(run(settings, tx));
        for _ in 0..100 {
            if path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Harness {
            _dir: dir,
            path,
            rx,
            task,
        }
    }
    async fn next_browser(rx: &mut mpsc::Receiver<Event>) -> Option<BrowserObservation> {
        match tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("no browser event")
            .expect("channel closed")
        {
            Event::Browser(value) => value,
            _ => panic!("unexpected event"),
        }
    }
    const HELLO_ZEN: &str =
        r#"{"type":"hello","protocol":1,"extension_version":"1","browser":"zen"}"#;
    const HELLO_FIREFOX: &str =
        r#"{"type":"hello","protocol":1,"extension_version":"1","browser":"firefox"}"#;
    /// A snapshot of a browser that has (or has not) the focus.
    fn focused_snapshot(seq: u64, focused: bool) -> String {
        snapshot(seq).replacen(r#""focused":true,"#, &format!(r#""focused":{focused},"#), 1)
    }
    async fn send(stream: &mut UnixStream, frame: &str) {
        write_frame(stream, frame.as_bytes()).await.unwrap();
    }
    async fn reply(stream: &mut UnixStream, reader: &mut FrameReader) -> serde_json::Value {
        let frame = tokio::time::timeout(Duration::from_secs(3), reader.next(stream))
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_slice(&frame).unwrap()
    }

    #[tokio::test]
    async fn socket_is_private_replaces_old_connections_and_expires() {
        let mut harness = start(400, 60_000).await;
        let metadata = std::fs::metadata(&harness.path).unwrap();
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        let directory = std::fs::metadata(harness.path.parent().unwrap()).unwrap();
        assert_eq!(directory.permissions().mode() & 0o777, 0o700);

        let mut first = UnixStream::connect(&harness.path).await.unwrap();
        let mut first_reader = FrameReader::default();
        send(
            &mut first,
            r#"{"type":"hello","protocol":1,"extension_version":"1","browser":"zen"}"#,
        )
        .await;
        assert_eq!(
            reply(&mut first, &mut first_reader).await["type"],
            "welcome"
        );
        send(&mut first, &snapshot(1)).await;
        let observation = next_browser(&mut harness.rx).await.unwrap();
        assert_eq!(observation.name, "zen");
        // Keepalive-only repeats publish nothing (refresh is far away).
        send(&mut first, &snapshot(2)).await;
        send(&mut first, &snapshot(3)).await;
        // No new observation until the feed expires after 400 ms of silence.
        assert!(
            next_browser(&mut harness.rx).await.is_none(),
            "expiry must clear"
        );

        // A changed snapshot publishes again and a new connection replaces the old one.
        send(
            &mut first,
            &snapshot(4).replace("\"playing\",\"state_at_ms\"", "\"paused\",\"state_at_ms\""),
        )
        .await;
        let paused = next_browser(&mut harness.rx).await.unwrap();
        assert_eq!(
            paused.windows[0]
                .tab
                .as_ref()
                .unwrap()
                .media
                .as_ref()
                .unwrap()
                .state,
            MediaState::Paused
        );
        let mut second = UnixStream::connect(&harness.path).await.unwrap();
        let mut second_reader = FrameReader::default();
        send(&mut second, HELLO_ZEN).await;
        assert_eq!(
            reply(&mut second, &mut second_reader).await["type"],
            "welcome"
        );
        assert!(
            next_browser(&mut harness.rx).await.is_none(),
            "replacement clears old data"
        );
        let mut closed = [0u8; 1];
        assert_eq!(
            first.read(&mut closed).await.unwrap_or(0),
            0,
            "old connection must be closed"
        );
        send(&mut second, &snapshot(1)).await;
        assert!(next_browser(&mut harness.rx).await.is_some());
        // Closing the connection makes the browser unknown immediately.
        drop(second);
        assert!(next_browser(&mut harness.rx).await.is_none());
        harness.task.abort();
    }

    /// The native host the browser would start, next to the test executable.
    fn spawn_host(socket: &Path, hello: &str, snapshot: &str) -> std::process::Child {
        use std::io::Write;
        let exe = std::env::current_exe().unwrap();
        let host = exe
            .ancestors()
            .map(|dir| dir.join("lugn-browser-host"))
            .find(|candidate| candidate.is_file())
            .expect("build the binaries first: cargo build --bins");
        let mut child = std::process::Command::new(host)
            .env("LUGN_BROWSER_SOCKET", socket)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.as_mut().unwrap();
        for frame in [hello, snapshot] {
            stdin
                .write_all(&(frame.len() as u32).to_ne_bytes())
                .unwrap();
            stdin.write_all(frame.as_bytes()).unwrap();
        }
        stdin.flush().unwrap();
        child
    }
    fn drain(rx: &mut mpsc::Receiver<Event>) -> Vec<Option<String>> {
        let mut events = Vec::new();
        while let Ok(Event::Browser(value)) = rx.try_recv() {
            events.push(value.map(|o| o.name));
        }
        events
    }

    #[tokio::test]
    async fn two_browsers_hosts_keep_their_connections_and_do_not_flap() {
        let mut harness = start(60_000, 60_000).await;
        let mut zen = spawn_host(&harness.path, HELLO_ZEN, &focused_snapshot(1, false));
        let mut firefox = spawn_host(&harness.path, HELLO_FIREFOX, &focused_snapshot(1, true));
        // Before the fix each host evicted the other every 250 ms and more.
        tokio::time::sleep(Duration::from_secs(4)).await;
        let events = drain(&mut harness.rx);
        assert!(
            events.len() <= 2 && events.iter().all(Option::is_some),
            "no flapping and no unknown in between: {events:?}"
        );
        assert_eq!(events.last(), Some(&Some("firefox".to_string())));
        assert!(zen.try_wait().unwrap().is_none() && firefox.try_wait().unwrap().is_none());
        let _ = (zen.kill(), firefox.kill(), zen.wait(), firefox.wait());
        harness.task.abort();
    }

    #[tokio::test]
    async fn the_focused_browser_is_published_else_the_latest_and_a_reconnect_replaces_only_itself()
    {
        let mut harness = start(60_000, 60_000).await;
        let mut zen = UnixStream::connect(&harness.path).await.unwrap();
        let mut zen_reader = FrameReader::default();
        send(&mut zen, HELLO_ZEN).await;
        assert_eq!(reply(&mut zen, &mut zen_reader).await["type"], "welcome");
        send(&mut zen, &focused_snapshot(1, true)).await;
        assert_eq!(next_browser(&mut harness.rx).await.unwrap().name, "zen");
        let mut firefox = UnixStream::connect(&harness.path).await.unwrap();
        let mut firefox_reader = FrameReader::default();
        send(&mut firefox, HELLO_FIREFOX).await;
        assert_eq!(
            reply(&mut firefox, &mut firefox_reader).await["type"],
            "welcome"
        );
        send(&mut firefox, &focused_snapshot(1, false)).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            drain(&mut harness.rx).is_empty(),
            "an unfocused browser must not take over from the focused one"
        );

        // Focus moves: firefox is published, zen is not forgotten.
        send(
            &mut zen,
            &focused_snapshot(2, false).replace("playing", "paused"),
        )
        .await;
        send(&mut firefox, &focused_snapshot(2, true)).await;
        let mut seen = Vec::new();
        while seen.last() != Some(&"firefox".to_string()) {
            seen.push(next_browser(&mut harness.rx).await.unwrap().name);
        }

        // zen's host reconnects: only its own old connection goes away.
        let mut again = UnixStream::connect(&harness.path).await.unwrap();
        let mut again_reader = FrameReader::default();
        send(&mut again, HELLO_ZEN).await;
        assert_eq!(
            reply(&mut again, &mut again_reader).await["type"],
            "welcome"
        );
        let mut closed = [0u8; 1];
        assert_eq!(zen.read(&mut closed).await.unwrap_or(0), 0);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), firefox.read(&mut closed))
                .await
                .is_err(),
            "firefox's connection must stay open"
        );
        assert!(drain(&mut harness.rx).is_empty(), "firefox stays published");
        send(&mut again, &focused_snapshot(1, false)).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(drain(&mut harness.rx).is_empty());

        // Closing the published browser hands over to the other one.
        drop(firefox);
        let events = loop {
            let events = drain(&mut harness.rx);
            if !events.is_empty() {
                break events;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert_eq!(events, vec![Some("zen".to_string())]);
        drop(again);
        assert!(next_browser(&mut harness.rx).await.is_none());
        harness.task.abort();
    }

    #[tokio::test]
    async fn malformed_frames_get_a_fixed_error_and_a_closed_connection() {
        let mut harness = start(60_000, 60_000).await;
        let mut stream = UnixStream::connect(&harness.path).await.unwrap();
        let mut reader = FrameReader::default();
        send(
            &mut stream,
            r#"{"type":"snapshot","protocol":1,"seq":1,"at_ms":1,"focused":true,"title":"x"}"#,
        )
        .await;
        assert_eq!(
            reply(&mut stream, &mut reader).await,
            serde_json::json!({"type":"error","reason":"malformed"})
        );
        assert_eq!(reader.next(&mut stream).await, Ok(None));
        // It never published anything, so closing it changes nothing.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(drain(&mut harness.rx).is_empty());

        let mut stream = UnixStream::connect(&harness.path).await.unwrap();
        let mut reader = FrameReader::default();
        stream
            .write_all(&((MAX_FRAME as u32) + 1).to_ne_bytes())
            .await
            .unwrap();
        assert_eq!(reply(&mut stream, &mut reader).await["reason"], "too_large");
        harness.task.abort();
    }

    #[tokio::test]
    async fn keepalives_refresh_the_observation_at_most_once_per_refresh_interval() {
        let mut harness = start(60_000, 250).await;
        let mut stream = UnixStream::connect(&harness.path).await.unwrap();
        send(&mut stream, &snapshot(1)).await;
        let first = next_browser(&mut harness.rx).await.unwrap();
        send(&mut stream, &snapshot(2)).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        send(&mut stream, &snapshot(3)).await;
        let refreshed = next_browser(&mut harness.rx).await.unwrap();
        assert!(refreshed.updated_ms > first.updated_ms);
        assert!(
            harness.rx.try_recv().is_err(),
            "the in-between keepalive must not publish"
        );
        harness.task.abort();
    }

    #[tokio::test]
    async fn stale_socket_is_replaced_and_foreign_files_are_never_removed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("browser.sock");
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        assert!(path.exists(), "dropped listener leaves a stale socket file");
        let listener = bind(&path).unwrap();
        // A live listener is never stolen.
        assert!(bind(&path).is_err());
        drop(listener);
        cleanup(&path);
        assert!(!path.exists());
        std::fs::write(&path, b"precious").unwrap();
        assert!(bind(&path).is_err());
        cleanup(&path);
        assert_eq!(std::fs::read(&path).unwrap(), b"precious");
    }
}
