//! Native messaging host for the Lugn browser extension (protocol/BROWSER.md).
//!
//! The browser starts this program only for the extension named in the host
//! manifest and speaks length-prefixed JSON on stdin/stdout. The host copies
//! frames to the agent's private Unix socket and the agent's replies back. It
//! never interprets, stores or logs the contents, except that it remembers the
//! last `hello` and `snapshot` frames to replay to a restarted agent. Only
//! `std` is used and every wait is a blocking read or a sleep.
use std::{
    io::{self, Read, Write},
    os::unix::net::UnixStream,
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const MAX_FRAME: usize = 64 * 1024;
const FIRST_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(5);
/// A connection that ends sooner than this counts as a failure for backoff.
const HEALTHY: Duration = Duration::from_secs(5);

struct Shared {
    /// Write half towards the agent while connected.
    agent: Mutex<Option<UnixStream>>,
    hello: Mutex<Option<Vec<u8>>>,
    snapshot: Mutex<Option<Vec<u8>>>,
    browser: Mutex<io::Stdout>,
}

fn socket_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("LUGN_BROWSER_SOCKET") {
        return Some(PathBuf::from(path));
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")?;
    Some(
        PathBuf::from(runtime)
            .join("lugn-linux-agent")
            .join("browser.sock"),
    )
}

/// Reads one native messaging frame. `Ok(None)` is a clean end of input.
fn read_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut length = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match reader.read(&mut length[got..])? {
            0 if got == 0 => return Ok(None),
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => got += n,
        }
    }
    let length = u32::from_ne_bytes(length) as usize;
    if length > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_ne_bytes());
    frame.extend_from_slice(payload);
    writer.write_all(&frame)?;
    writer.flush()
}

/// The value of the top-level `"type"` of a frame, without a JSON parser: the
/// extension writes it with `JSON.stringify`, so there is no whitespace.
fn frame_type(frame: &[u8]) -> &[u8] {
    const KEY: &[u8] = br#""type":""#;
    let Some(start) = frame
        .windows(KEY.len())
        .position(|window| window == KEY)
        .map(|at| at + KEY.len())
    else {
        return b"";
    };
    let end = frame[start..]
        .iter()
        .position(|byte| *byte == b'"')
        .map_or(start, |at| start + at);
    &frame[start..end]
}

fn to_browser(shared: &Shared, payload: &[u8]) {
    let mut out = shared.browser.lock().unwrap();
    if write_frame(&mut *out, payload).is_err() {
        // The browser is gone; nothing left to do.
        std::process::exit(0);
    }
}

fn unavailable(shared: &Shared) {
    to_browser(shared, br#"{"type":"error","reason":"agent_unavailable"}"#);
}

/// Connects to the agent, replays what a restarted agent has missed, and
/// copies its frames to the browser until the connection ends.
fn agent_loop(shared: Arc<Shared>, path: PathBuf) {
    let mut backoff = FIRST_BACKOFF;
    let mut announced = false;
    loop {
        match UnixStream::connect(&path) {
            Ok(stream) => {
                announced = false;
                let started = Instant::now();
                if let Ok(writer) = stream.try_clone() {
                    let _ = writer.set_write_timeout(Some(Duration::from_secs(5)));
                    let mut slot = shared.agent.lock().unwrap();
                    let mut writer = writer;
                    let replayed = [&shared.hello, &shared.snapshot].iter().all(|cached| {
                        match cached.lock().unwrap().as_deref() {
                            Some(frame) => write_frame(&mut writer, frame).is_ok(),
                            None => true,
                        }
                    });
                    if replayed {
                        *slot = Some(writer);
                    }
                }
                let mut reader = stream;
                while let Ok(Some(frame)) = read_frame(&mut reader) {
                    // An error means the agent refused what it was last sent;
                    // do not replay that frame to the next connection.
                    if frame_type(&frame) == b"error" {
                        shared.snapshot.lock().unwrap().take();
                    }
                    to_browser(&shared, &frame);
                }
                *shared.agent.lock().unwrap() = None;
                if started.elapsed() >= HEALTHY {
                    backoff = FIRST_BACKOFF;
                } else {
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
            Err(_) => {
                if !announced {
                    announced = true;
                    unavailable(&shared);
                }
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        }
        thread::sleep(backoff);
    }
}

fn main() {
    let Some(path) = socket_path() else {
        eprintln!("lugn-browser-host: neither LUGN_BROWSER_SOCKET nor XDG_RUNTIME_DIR is set");
        std::process::exit(1);
    };
    let shared = Arc::new(Shared {
        agent: Mutex::new(None),
        hello: Mutex::new(None),
        snapshot: Mutex::new(None),
        browser: Mutex::new(io::stdout()),
    });
    {
        let shared = shared.clone();
        thread::spawn(move || agent_loop(shared, path));
    }
    let mut stdin = io::stdin().lock();
    loop {
        match read_frame(&mut stdin) {
            // The browser closed the port (or exited): leave quietly.
            Ok(None) => std::process::exit(0),
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                to_browser(&shared, br#"{"type":"error","reason":"too_large"}"#);
                std::process::exit(1);
            }
            Err(_) => std::process::exit(1),
            Ok(Some(frame)) => {
                // Caching and forwarding happen under one lock, as does the
                // replay on connect, so a frame is delivered exactly once.
                let mut slot = shared.agent.lock().unwrap();
                match frame_type(&frame) {
                    b"hello" => *shared.hello.lock().unwrap() = Some(frame.clone()),
                    b"snapshot" => *shared.snapshot.lock().unwrap() = Some(frame.clone()),
                    _ => {}
                }
                if let Some(agent) = slot.as_mut() {
                    if write_frame(agent, &frame).is_err() {
                        // The reader thread notices the broken socket and reconnects.
                        *slot = None;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_type_reads_the_top_level_type_only() {
        assert_eq!(frame_type(br#"{"type":"hello","protocol":1}"#), b"hello");
        assert_eq!(
            frame_type(br#"{"protocol":1,"type":"snapshot","seq":2}"#),
            b"snapshot"
        );
        assert_eq!(frame_type(b"{}"), b"");
        assert_eq!(frame_type(br#"{"type":"#), b"");
    }

    #[test]
    fn frames_round_trip_and_oversize_is_refused() {
        let mut wire = Vec::new();
        write_frame(&mut wire, b"abc").unwrap();
        assert_eq!(
            read_frame(&mut wire.as_slice()).unwrap(),
            Some(b"abc".to_vec())
        );
        assert_eq!(read_frame(&mut &b""[..]).unwrap(), None);
        assert!(read_frame(&mut &[1u8, 0][..]).is_err());
        let too_big = ((MAX_FRAME + 1) as u32).to_ne_bytes();
        assert_eq!(
            read_frame(&mut &too_big[..]).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
