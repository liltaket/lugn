//! The native messaging host against a stand-in agent on a temporary Unix
//! socket, over the same pipes a browser would use.
use std::{
    io::{Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    time::{Duration, Instant},
};

fn frame(payload: &str) -> Vec<u8> {
    let mut out = (payload.len() as u32).to_ne_bytes().to_vec();
    out.extend_from_slice(payload.as_bytes());
    out
}
fn read_frame(reader: &mut impl Read) -> Option<String> {
    let mut length = [0u8; 4];
    reader.read_exact(&mut length).ok()?;
    let mut payload = vec![0u8; u32::from_ne_bytes(length) as usize];
    reader.read_exact(&mut payload).ok()?;
    Some(String::from_utf8(payload).unwrap())
}

struct Host {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
}
impl Host {
    fn start(socket: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_lugn-browser-host"))
            .env("LUGN_BROWSER_SOCKET", socket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        Self {
            child,
            stdin,
            stdout,
        }
    }
    fn send(&mut self, payload: &str) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(&frame(payload)).unwrap();
        stdin.flush().unwrap();
    }
    fn receive(&mut self) -> Option<String> {
        read_frame(&mut self.stdout)
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn accept(listener: &UnixListener) -> UnixStream {
    let (stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
}

const HELLO: &str = r#"{"type":"hello","protocol":1,"extension_version":"0.1.0","browser":"zen"}"#;
const SNAPSHOT_1: &str = r#"{"type":"snapshot","protocol":1,"seq":1,"at_ms":1,"focused":true,"windows":[],"background":[]}"#;
const SNAPSHOT_2: &str = r#"{"type":"snapshot","protocol":1,"seq":2,"at_ms":2,"focused":false,"windows":[],"background":[]}"#;

#[test]
fn frames_flow_both_ways_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("browser.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let mut host = Host::start(&socket);
    let mut agent = accept(&listener);

    host.send(HELLO);
    assert_eq!(read_frame(&mut agent).as_deref(), Some(HELLO));
    agent
        .write_all(&frame(r#"{"type":"welcome","protocol":1}"#))
        .unwrap();
    assert_eq!(
        host.receive().as_deref(),
        Some(r#"{"type":"welcome","protocol":1}"#)
    );
    host.send(SNAPSHOT_1);
    assert_eq!(read_frame(&mut agent).as_deref(), Some(SNAPSHOT_1));
}

#[test]
fn a_missing_agent_is_announced_once_and_the_last_frames_are_replayed_when_it_appears() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("browser.sock");
    let mut host = Host::start(&socket);
    assert_eq!(
        host.receive().as_deref(),
        Some(r#"{"type":"error","reason":"agent_unavailable"}"#)
    );
    // Frames sent while the agent is away are kept (the latest of each kind).
    host.send(HELLO);
    host.send(SNAPSHOT_1);
    host.send(SNAPSHOT_2);
    let listener = UnixListener::bind(&socket).unwrap();
    let mut agent = accept(&listener);
    assert_eq!(read_frame(&mut agent).as_deref(), Some(HELLO));
    assert_eq!(read_frame(&mut agent).as_deref(), Some(SNAPSHOT_2));
    // Live frames continue on the same connection.
    host.send(SNAPSHOT_1.replace("\"seq\":1", "\"seq\":3").as_str());
    assert!(read_frame(&mut agent).unwrap().contains("\"seq\":3"));

    // The agent restarts: the host reconnects by itself and replays hello and the latest snapshot.
    drop(agent);
    let mut agent = accept(&listener);
    assert_eq!(read_frame(&mut agent).as_deref(), Some(HELLO));
    assert!(read_frame(&mut agent).unwrap().contains("\"seq\":3"));
}

#[test]
fn the_host_exits_quietly_when_the_browser_closes_stdin() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("browser.sock");
    let mut host = Host::start(&socket);
    drop(host.stdin.take());
    let started = Instant::now();
    loop {
        if let Some(status) = host.child.try_wait().unwrap() {
            assert!(status.success());
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "host did not exit"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn an_oversize_frame_is_refused_with_a_fixed_error() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("browser.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let mut host = Host::start(&socket);
    let _agent = accept(&listener);
    let stdin = host.stdin.as_mut().unwrap();
    stdin.write_all(&(70_000u32).to_ne_bytes()).unwrap();
    stdin.flush().unwrap();
    assert_eq!(
        host.receive().as_deref(),
        Some(r#"{"type":"error","reason":"too_large"}"#)
    );
    assert_eq!(host.child.wait().unwrap().code(), Some(1));
}
