mod artwork;
mod audio;
mod blockers;
mod browser;
mod config;
mod control;
mod control_mpris;
mod dbus;
mod display;
mod idle;
mod kwin;
mod mqtt;
mod optical;
mod state;
mod wiim;
use anyhow::Result;
use tokio::sync::{mpsc, watch};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--config"), Some(path), None) => path,
        _ => anyhow::bail!("usage: lugn-linux-agent --config /path/to/config.toml"),
    };
    let config = config::Config::load(std::path::Path::new(&path))?;
    let (tx, mut rx) = mpsc::channel(64);
    let (latest, states) = watch::channel(state::Observations::default());
    let (input_idle_tx, input_idle) = watch::channel(idle::InputIdle::default());
    let (blockers_tx, blockers) = watch::channel(None);
    if config.display_control_enabled {
        blockers::spawn(blockers_tx);
    }
    let (device_idle_tx, mut input_events) = watch::channel(idle::InputIdle::default());
    let mut input_channels = Vec::new();
    if config.display_control_enabled {
        input_channels.push((input_idle_tx, config.display_input_idle_secs));
    }
    if config.device_enabled {
        input_channels.push((device_idle_tx, config.device_input_idle_secs));
    }
    idle::spawn(tx.clone(), config.idle_secs, input_channels);
    if config.device_enabled {
        // A change of the input-only idle verdict is itself a state change.
        let events = tx.clone();
        tokio::spawn(async move {
            while input_events.changed().await.is_ok() {
                let input = *input_events.borrow_and_update();
                if events.send(state::Event::InputIdle(input)).await.is_err() {
                    break;
                }
            }
        });
    }
    let optical = optical::spawn(optical::Settings {
        enabled: config.optical_switch_enabled,
        host: config.wiim_host.clone(),
        sink: config.optical_audio_sink.clone(),
        min_audible_ms: config.optical_min_audible_ms,
        release_ms: config.optical_release_ms,
        level_db: config.optical_level_db,
    });
    tokio::spawn(audio::run(tx.clone()));
    tokio::spawn(dbus::session(tx.clone(), config.collect_artwork));
    tokio::spawn(dbus::network(tx.clone()));
    let browser_socket = if config.browser_enabled {
        let path = browser::socket_path(config.browser_socket.as_deref())?;
        tokio::spawn(browser::run(
            browser::Settings::new(path.clone()),
            tx.clone(),
        ));
        Some(path)
    } else {
        None
    };
    tokio::spawn(kwin::run(tx, config.visible_windows_enabled));
    tokio::spawn(async move {
        let mut state = state::Observations::default();
        while let Some(event) = rx.recv().await {
            if state.apply(event) {
                latest.send_replace(state.clone());
            }
        }
    });
    let result = mqtt::run_with(
        config,
        states,
        display::Feeds {
            input_idle,
            blockers,
        },
        Some(optical),
    )
    .await;
    kwin::cleanup().await;
    if let Some(path) = browser_socket {
        browser::cleanup(&path);
    }
    result
}
