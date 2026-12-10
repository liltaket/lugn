//! Loads only our bundled observation script into KWin. On agent restart an old
//! instance is unloaded, preventing duplicate callbacks. Nothing controls windows.
use crate::state::{Application, Event, VisibleApplication};
use anyhow::{Context, Result, ensure};
use futures_util::StreamExt;
use serde::Deserialize;
use std::{io::Write, time::Duration};
use tokio::sync::{mpsc::Sender, watch};
use zbus::{Connection, MatchRule, MessageStream, Proxy, message::Type};
const NAME: &str = "org.lugn.LinuxAgent";
const PLUGIN: &str = "lugn-linux-agent-observer";
/// The visible-window list is sent whole as one JSON string; bound it.
const MAX_WINDOWS_JSON: usize = 16 * 1024;
const MAX_VISIBLE: usize = 16;
/// Bursts of window changes (a drag) are published at most this often.
const WINDOW_COALESCE: Duration = Duration::from_millis(250);

type Windows = watch::Sender<Option<Vec<VisibleApplication>>>;

struct Bridge {
    tx: Sender<Event>,
    /// None while visible-window reporting is disabled in the configuration.
    windows: Option<Windows>,
}
fn bounded(s: &str) -> String {
    s.chars()
        .scan(0, |size, c| {
            *size += c.len_utf8();
            (*size <= 512).then_some(c)
        })
        .collect()
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireVisible {
    app_id: String,
    resource_class: String,
    fullscreen: bool,
    active: bool,
    share_pct: u8,
    /// Added later; a script without it still parses.
    #[serde(default)]
    output: Option<u8>,
}
/// Parses and bounds the list sent by the KWin script. Anything unexpected
/// rejects the whole message; entries below 5 % are dropped and the list is
/// cut to the top 16 windows.
fn parse_visible(json: &str) -> Option<Vec<VisibleApplication>> {
    if json.len() > MAX_WINDOWS_JSON {
        return None;
    }
    let wire: Vec<WireVisible> = serde_json::from_str(json).ok()?;
    let mut out = Vec::new();
    for window in wire {
        if window.share_pct > 100 {
            return None;
        }
        if window.share_pct >= 5 && out.len() < MAX_VISIBLE {
            out.push(VisibleApplication {
                app_id: bounded(&window.app_id),
                resource_class: bounded(&window.resource_class),
                fullscreen: window.fullscreen,
                active: window.active,
                share_pct: window.share_pct,
                output: window.output,
            });
        }
    }
    Some(out)
}
async fn ensure_kwin(
    header: &zbus::message::Header<'_>,
    connection: &Connection,
) -> zbus::fdo::Result<()> {
    let bus = zbus::fdo::DBusProxy::new(connection).await?;
    let owner = bus
        .get_name_owner("org.kde.KWin".try_into().map_err(zbus::Error::from)?)
        .await?;
    if header.sender().map(|s| s.as_str()) != Some(owner.as_str()) {
        return Err(zbus::fdo::Error::AccessDenied(
            "only KWin observations accepted".into(),
        ));
    }
    Ok(())
}
/// The script is the bundled file, with one line saying whether it may also
/// report visible windows.
fn script_source(visible: bool) -> Vec<u8> {
    let mut source = format!("var LUGN_VISIBLE_WINDOWS = {visible};\n").into_bytes();
    source.extend_from_slice(include_bytes!("../kwin/observe.js"));
    source
}
#[zbus::interface(name = "org.lugn.LinuxAgent")]
impl Bridge {
    async fn observe_windows(
        &self,
        windows: &str,
        #[zbus(header)] header: zbus::message::Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> zbus::fdo::Result<()> {
        ensure_kwin(&header, connection).await?;
        let Some(sink) = &self.windows else {
            return Ok(());
        };
        let list = parse_visible(windows)
            .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid window list".into()))?;
        sink.send_replace(Some(list));
        Ok(())
    }
    async fn observe_window(
        &self,
        present: bool,
        app_id: &str,
        resource_class: &str,
        fullscreen: bool,
        #[zbus(header)] header: zbus::message::Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> zbus::fdo::Result<()> {
        ensure_kwin(&header, connection).await?;
        let app = present.then(|| Application {
            app_id: bounded(app_id),
            resource_class: bounded(resource_class),
            fullscreen,
        });
        self.tx
            .send(Event::Application(app))
            .await
            .map_err(|_| zbus::fdo::Error::Failed("agent stopping".into()))
    }
}
async fn scripting(connection: &Connection) -> zbus::Result<Proxy<'_>> {
    Proxy::new(
        connection,
        "org.kde.KWin",
        "/Scripting",
        "org.kde.kwin.Scripting",
    )
    .await
}
async fn load(connection: &Connection, file: &str) -> Result<()> {
    let scripting = scripting(connection).await?;
    let _: bool = scripting.call("unloadScript", &(PLUGIN,)).await?;
    // unloadScript deletes asynchronously. If deferred deletion has not run yet,
    // loadScript returns -1 and the outer failure backoff retries.
    let id: i32 = scripting.call("loadScript", &(file, PLUGIN)).await?;
    ensure!(id >= 0, "KWin observer already loaded or refused");
    // KWin numbers scripts by list length, so after any removal in the middle
    // of its list `/Scripting/Script<id>` can belong to another script, and
    // tools that load, run and stop helper scripts (kdotool, OpenDeck) then
    // stop the wrong one. Scripting.start() runs every loaded script that is
    // not running yet, ours included, without going through that path.
    scripting.call::<_, _, ()>("start", &()).await?;
    Ok(())
}
/// How often the observer script is checked for having been unloaded.
const WATCHDOG: Duration = Duration::from_secs(2);

async fn script_lost(connection: &Connection) -> bool {
    let check = async {
        scripting(connection)
            .await?
            .call::<_, _, bool>("isScriptLoaded", &(PLUGIN,))
            .await
    };
    // An unanswered check is not proof of loss; only a clear "no" counts.
    matches!(
        tokio::time::timeout(Duration::from_secs(2), check).await,
        Ok(Ok(false))
    )
}

async fn monitor(tx: &Sender<Event>, visible: bool) -> Result<()> {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").context("XDG_RUNTIME_DIR missing")?;
    monitor_in(tx, std::path::Path::new(&runtime), visible).await
}

/// Forwards the latest visible-window list, at most four times a second.
struct Forwarder(tokio::task::JoinHandle<()>);
impl Drop for Forwarder {
    fn drop(&mut self) {
        self.0.abort();
    }
}
fn forward_windows(tx: Sender<Event>) -> (Windows, Forwarder) {
    let (sink, mut latest) = watch::channel(None);
    let task = tokio::spawn(async move {
        while latest.changed().await.is_ok() {
            let value = latest.borrow_and_update().clone();
            if tx.send(Event::VisibleApplications(value)).await.is_err() {
                return;
            }
            tokio::time::sleep(WINDOW_COALESCE).await;
        }
    });
    (sink, Forwarder(task))
}

async fn monitor_in(tx: &Sender<Event>, runtime: &std::path::Path, visible: bool) -> Result<()> {
    let mut file = tempfile::Builder::new()
        .prefix("lugn-kwin-")
        .suffix(".js")
        .tempfile_in(runtime)?;
    file.write_all(&script_source(visible))?;
    let file_path = file.path().to_str().context("runtime path is not UTF-8")?;
    let (windows, _forwarder) = if visible {
        let (sink, forwarder) = forward_windows(tx.clone());
        (Some(sink), Some(forwarder))
    } else {
        (None, None)
    };
    let connection = zbus::connection::Builder::session()?
        .method_timeout(Duration::from_secs(3))
        .name(NAME)?
        .serve_at(
            "/org/lugn/LinuxAgent",
            Bridge {
                tx: tx.clone(),
                windows: windows.clone(),
            },
        )?
        .build()
        .await?;
    let rule = MatchRule::builder()
        .msg_type(Type::Signal)
        .sender("org.freedesktop.DBus")?
        .interface("org.freedesktop.DBus")?
        .member("NameOwnerChanged")?
        .add_arg("org.kde.KWin")?
        .build();
    let mut owners = MessageStream::for_match_rule(rule, &connection, Some(16)).await?;
    load(&connection, file_path).await?;
    let mut watchdog = tokio::time::interval(WATCHDOG);
    watchdog.tick().await;
    loop {
        let reload = tokio::select! {
            message = owners.next() => {
                let Some(message) = message else { break };
                let (_, _, new): (String, String, String) = message?.body().deserialize()?;
                !new.is_empty()
            }
            _ = watchdog.tick() => {
                // Other tools can unload our script without telling us, which
                // would leave the last window (and its full-screen state)
                // stale for good. Forget it and load the script again.
                if !script_lost(&connection).await {
                    continue;
                }
                true
            }
        };
        tx.send(Event::Application(None)).await?;
        if let Some(windows) = &windows {
            windows.send_replace(None);
        }
        if reload {
            load(&connection, file_path).await?;
        }
    }
    anyhow::bail!("KWin bus disconnected")
}
pub async fn run(tx: Sender<Event>, visible: bool) {
    let mut retry = 1;
    loop {
        let start = tokio::time::Instant::now();
        if let Err(error) = monitor(&tx, visible).await {
            eprintln!("KWin observer unavailable: {error}");
        }
        if tx.send(Event::Application(None)).await.is_err() {
            return;
        }
        if visible && tx.send(Event::VisibleApplications(None)).await.is_err() {
            return;
        }
        if start.elapsed() > Duration::from_secs(60) {
            retry = 1;
        }
        tokio::time::sleep(Duration::from_secs(retry)).await;
        retry = (retry * 2).min(60);
    }
}

pub async fn cleanup() {
    let operation = async {
        let connection = zbus::connection::Builder::session()?
            .method_timeout(Duration::from_secs(2))
            .build()
            .await?;
        scripting(&connection)
            .await?
            .call::<_, _, bool>("unloadScript", &(PLUGIN,))
            .await
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), operation).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::sync::Notify;

    #[derive(Default)]
    struct ScriptCalls {
        loaded: Mutex<Vec<String>>,
        unloaded: Mutex<Vec<String>>,
        runs: AtomicUsize,
        ready: Notify,
    }

    struct FakeScripting(Arc<ScriptCalls>);

    #[zbus::interface(name = "org.kde.kwin.Scripting")]
    impl FakeScripting {
        #[zbus(name = "loadScript")]
        fn load_script(&self, file: &str, plugin: &str) -> zbus::fdo::Result<i32> {
            if plugin != PLUGIN {
                return Err(zbus::fdo::Error::InvalidArgs("unexpected plugin".into()));
            }
            let source =
                std::fs::read(file).map_err(|error| zbus::fdo::Error::Failed(error.to_string()))?;
            if source != script_source(false) && source != script_source(true) {
                return Err(zbus::fdo::Error::Failed("unexpected script source".into()));
            }
            self.0.loaded.lock().unwrap().push(file.into());
            Ok(0)
        }

        #[zbus(name = "start")]
        fn start(&self) {
            self.0.runs.fetch_add(1, Ordering::SeqCst);
            self.0.ready.notify_one();
        }

        #[zbus(name = "isScriptLoaded")]
        fn is_script_loaded(&self, plugin: &str) -> bool {
            plugin == PLUGIN
        }

        #[zbus(name = "unloadScript")]
        fn unload_script(&self, plugin: &str) -> bool {
            self.0.unloaded.lock().unwrap().push(plugin.into());
            plugin == PLUGIN
        }
    }

    struct FakeScript(Arc<ScriptCalls>);

    #[zbus::interface(name = "org.kde.kwin.Script")]
    impl FakeScript {
        #[zbus(name = "run")]
        fn run(&self) {
            self.0.runs.fetch_add(1, Ordering::SeqCst);
            self.0.ready.notify_one();
        }
    }

    #[test]
    fn visible_window_lists_are_bounded_and_strict() {
        let one = r#"{"app_id":"zen","resource_class":"zen","fullscreen":false,"active":true,"share_pct":45}"#;
        let list = parse_visible(&format!("[{one}]")).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].share_pct, list[0].active), (45, true));
        assert_eq!(list[0].output, None);
        assert_eq!(parse_visible("[]"), Some(vec![]));
        // The output number is optional and passed through; it must fit a byte.
        let on_output = |n: &str| {
            one.replace(
                "\"share_pct\":45",
                &format!("\"share_pct\":45,\"output\":{n}"),
            )
        };
        assert_eq!(
            parse_visible(&format!("[{}]", on_output("1"))).unwrap()[0].output,
            Some(1)
        );
        assert_eq!(
            parse_visible(&format!("[{}]", on_output("255"))).unwrap()[0].output,
            Some(255)
        );
        for bad in ["256", "-1", "1.5", "\"a\""] {
            assert!(parse_visible(&format!("[{}]", on_output(bad))).is_none());
        }
        // Below 5 % is dropped, not an error.
        let tiny = one.replace("45", "0");
        assert_eq!(parse_visible(&format!("[{tiny}]")), Some(vec![]));
        // Unknown fields (a caption, say), share above 100 and bad JSON reject everything.
        assert!(
            parse_visible(&one.replace("\"active\"", "\"caption\":\"x\",\"active\"")).is_none()
        );
        assert!(parse_visible(&format!("[{}]", one.replace("45", "101"))).is_none());
        assert!(parse_visible("{").is_none());
        assert!(parse_visible(&format!("[{}]", one.replace("45", "-1"))).is_none());
        // Cut to the top 16 windows, strings bounded to 512 bytes.
        let many = vec![one; 40].join(",");
        assert_eq!(
            parse_visible(&format!("[{many}]")).unwrap().len(),
            MAX_VISIBLE
        );
        let long = one.replace(
            "\"zen\",\"resource",
            &format!("\"{}\",\"resource", "z".repeat(900)),
        );
        assert_eq!(
            parse_visible(&format!("[{long}]")).unwrap()[0].app_id.len(),
            512
        );
        assert!(parse_visible(&" ".repeat(MAX_WINDOWS_JSON + 1)).is_none());
    }

    async fn next_windows(
        rx: &mut tokio::sync::mpsc::Receiver<Event>,
    ) -> Option<Vec<VisibleApplication>> {
        loop {
            let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .expect("window observation timed out")
                .expect("window observation channel closed");
            match event {
                Event::VisibleApplications(list) => return list,
                Event::Application(_) => continue,
                _ => panic!("unexpected observation"),
            }
        }
    }

    /// Same fake KWin and private bus: the visible-window list is accepted only
    /// from KWin, bounded, coalesced to the latest value and cleared on loss.
    #[tokio::test(flavor = "current_thread")]
    #[ignore = "requires isolated dbus-run-session and LUGN_TEST_DBUS=1"]
    async fn dbus_visible_windows_kwin() {
        assert_eq!(std::env::var("LUGN_TEST_DBUS").as_deref(), Ok("1"));
        let calls = Arc::new(ScriptCalls::default());
        let kwin = zbus::connection::Builder::session()
            .unwrap()
            .name("org.kde.KWin")
            .unwrap()
            .serve_at("/Scripting", FakeScripting(calls.clone()))
            .unwrap()
            .serve_at("/Scripting/Script0", FakeScript(calls.clone()))
            .unwrap()
            .build()
            .await
            .unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let runtime_path = runtime.path().to_owned();
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        let monitor_task = tokio::spawn(async move { monitor_in(&tx, &runtime_path, true).await });
        tokio::time::timeout(Duration::from_secs(3), calls.ready.notified())
            .await
            .expect("KWin script did not run");
        let script_path = calls.loaded.lock().unwrap()[0].clone();
        assert_eq!(std::fs::read(&script_path).unwrap(), script_source(true));

        let bridge = Proxy::new(&kwin, NAME, "/org/lugn/LinuxAgent", NAME)
            .await
            .unwrap();
        let entry = |share: u8| {
            format!(
                r#"[{{"app_id":"zen","resource_class":"zen","fullscreen":false,"active":true,"share_pct":{share}}}]"#
            )
        };
        bridge
            .call::<_, _, ()>("ObserveWindows", &(entry(45),))
            .await
            .unwrap();
        let first = next_windows(&mut rx).await.unwrap();
        assert_eq!((first[0].app_id.as_str(), first[0].share_pct), ("zen", 45));
        // A burst keeps only the latest value, delivered after the coalescing delay.
        for share in [50, 55, 60] {
            bridge
                .call::<_, _, ()>("ObserveWindows", &(entry(share),))
                .await
                .unwrap();
        }
        assert_eq!(next_windows(&mut rx).await.unwrap()[0].share_pct, 60);
        // A malformed list is refused whole.
        assert!(
            bridge
                .call::<_, _, ()>("ObserveWindows", &("[{\"caption\":\"x\"}]",))
                .await
                .is_err()
        );
        let unrelated = Connection::session().await.unwrap();
        let untrusted = Proxy::new(&unrelated, NAME, "/org/lugn/LinuxAgent", NAME)
            .await
            .unwrap();
        assert!(
            untrusted
                .call::<_, _, ()>("ObserveWindows", &(entry(100),))
                .await
                .is_err()
        );
        // Losing KWin makes the list unknown.
        kwin.release_name("org.kde.KWin").await.unwrap();
        assert_eq!(next_windows(&mut rx).await, None);
        monitor_task.abort();
        let _ = monitor_task.await;
    }

    async fn next_application(rx: &mut tokio::sync::mpsc::Receiver<Event>) -> Option<Application> {
        let event = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("KWin observation timed out")
            .expect("KWin observation channel closed");
        match event {
            Event::Application(application) => application,
            _ => panic!("unexpected non-window observation"),
        }
    }

    /// This checks our D-Bus bridge and loader against a fake KWin on a private
    /// bus. It does not execute JavaScript or claim real KWin compatibility.
    #[tokio::test(flavor = "current_thread")]
    #[ignore = "requires isolated dbus-run-session and LUGN_TEST_DBUS=1"]
    async fn dbus_lifecycle_kwin() {
        assert_eq!(std::env::var("LUGN_TEST_DBUS").as_deref(), Ok("1"));
        assert_eq!(
            std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap(),
            std::env::var("DBUS_SYSTEM_BUS_ADDRESS").unwrap()
        );
        let calls = Arc::new(ScriptCalls::default());
        let kwin = zbus::connection::Builder::session()
            .unwrap()
            .name("org.kde.KWin")
            .unwrap()
            .serve_at("/Scripting", FakeScripting(calls.clone()))
            .unwrap()
            .serve_at("/Scripting/Script0", FakeScript(calls.clone()))
            .unwrap()
            .build()
            .await
            .unwrap();
        let runtime = tempfile::tempdir().unwrap();
        let runtime_path = runtime.path().to_owned();
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        let monitor_task = tokio::spawn(async move { monitor_in(&tx, &runtime_path, false).await });
        tokio::time::timeout(Duration::from_secs(3), calls.ready.notified())
            .await
            .expect("KWin script did not run");
        assert_eq!(calls.runs.load(Ordering::SeqCst), 1);
        let script_path = calls.loaded.lock().unwrap()[0].clone();
        assert!(std::path::Path::new(&script_path).starts_with(runtime.path()));
        assert_eq!(std::fs::read(&script_path).unwrap(), script_source(false));
        assert!(script_source(true).starts_with(b"var LUGN_VISIBLE_WINDOWS = true;\n"));

        let bridge = Proxy::new(&kwin, NAME, "/org/lugn/LinuxAgent", NAME)
            .await
            .unwrap();
        bridge
            .call::<_, _, ()>(
                "ObserveWindow",
                &(true, "fixture.desktop", "fixture-class", true),
            )
            .await
            .unwrap();
        assert_eq!(
            next_application(&mut rx).await,
            Some(Application {
                app_id: "fixture.desktop".into(),
                resource_class: "fixture-class".into(),
                fullscreen: true,
            })
        );
        bridge
            .call::<_, _, ()>("ObserveWindow", &(false, "ignored", "ignored", true))
            .await
            .unwrap();
        assert_eq!(next_application(&mut rx).await, None);

        let unrelated = Connection::session().await.unwrap();
        let untrusted = Proxy::new(&unrelated, NAME, "/org/lugn/LinuxAgent", NAME)
            .await
            .unwrap();
        let error = untrusted
            .call::<_, _, ()>("ObserveWindow", &(true, "spoofed", "spoofed", false))
            .await
            .expect_err("unrelated D-Bus caller was accepted");
        assert!(matches!(error, zbus::Error::MethodError(ref name, _, _)
            if name.as_str() == "org.freedesktop.DBus.Error.AccessDenied"));
        assert!(
            rx.try_recv().is_err(),
            "rejected caller published an observation"
        );

        bridge
            .call::<_, _, ()>("ObserveWindow", &(true, "before-loss", "class", false))
            .await
            .unwrap();
        assert_eq!(
            next_application(&mut rx).await.unwrap().app_id,
            "before-loss"
        );
        kwin.release_name("org.kde.KWin").await.unwrap();
        assert_eq!(next_application(&mut rx).await, None);
        kwin.request_name("org.kde.KWin").await.unwrap();
        assert_eq!(next_application(&mut rx).await, None);
        tokio::time::timeout(Duration::from_secs(3), calls.ready.notified())
            .await
            .expect("KWin script did not reload after owner return");
        assert_eq!(calls.runs.load(Ordering::SeqCst), 2);
        assert_eq!(
            *calls.loaded.lock().unwrap(),
            vec![script_path.clone(), script_path.clone()]
        );
        bridge
            .call::<_, _, ()>("ObserveWindow", &(true, "after-return", "new-class", false))
            .await
            .unwrap();
        assert_eq!(
            next_application(&mut rx).await,
            Some(Application {
                app_id: "after-return".into(),
                resource_class: "new-class".into(),
                fullscreen: false,
            })
        );

        // Startup, owner return, and explicit shutdown each unload only our own
        // plugin. cleanup() must actually reach KWin despite swallowing errors.
        assert_eq!(calls.unloaded.lock().unwrap().len(), 2);
        cleanup().await;
        assert_eq!(
            *calls.unloaded.lock().unwrap(),
            vec![PLUGIN, PLUGIN, PLUGIN]
        );
        monitor_task.abort();
        let _ = monitor_task.await;
        assert!(
            !std::path::Path::new(&script_path).exists(),
            "runtime script leaked"
        );
    }
}
