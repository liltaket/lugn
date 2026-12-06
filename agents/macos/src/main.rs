//! Lugn macOS agent: publishes computer state v1 (agents/linux/protocol) for a
//! Mac, event-driven, and goes passive when asleep or away from home.
#![cfg_attr(not(target_os = "macos"), allow(dead_code, unused))]
mod agent;
mod config;
#[cfg(test)]
mod conformance;
mod home;
mod idle;
#[cfg(target_os = "macos")]
mod mac;
mod mode;
mod mqtt;
mod platform;
mod state;

use anyhow::{Context, Result};
use std::sync::Arc;

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = match (args.next().as_deref(), args.next()) {
        (Some("--config"), Some(path)) => std::path::PathBuf::from(path),
        _ => {
            anyhow::bail!("usage: lugn-macos-agent --config /absolute/path/config.toml [--dry-run]")
        }
    };
    // Prints what would be published instead of connecting to the broker.
    let dry_run = match args.next().as_deref() {
        None => false,
        Some("--dry-run") => true,
        Some(_) => anyhow::bail!("unknown argument"),
    };
    let config = config::Config::load(&path)?;
    let rule = home::HomeRule::new(&config.home.subnets, &config.home.gateways)?;
    let (events_tx, events_rx) = tokio::sync::mpsc::unbounded_channel();
    let (signals_tx, signals_rx) = tokio::sync::mpsc::unbounded_channel();
    let idle_events = events_tx.clone();
    let channels = platform::Channels {
        events: events_tx,
        signals: signals_tx,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("tokio runtime")?;

    #[cfg(target_os = "macos")]
    {
        let platform = mac::Mac::new(&config, channels);
        let shutdown_platform = platform.clone();
        let handle = platform.clone();
        let spawn = if dry_run {
            dry_run_spawn()
        } else {
            publisher_spawn()
        };
        std::thread::Builder::new()
            .name("lugn-agent".into())
            .spawn(move || {
                runtime.block_on(agent::run(
                    config,
                    rule,
                    handle,
                    signals_rx,
                    events_rx,
                    idle_events,
                    spawn,
                    shutdown_signal(),
                ));
                shutdown_platform.stop_run_loop();
            })?;
        platform.run_main_loop();
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Not a supported target: the portable core builds and tests here, and
        // this keeps `cargo run` honest rather than pretending to observe.
        let _ = (
            rule,
            channels,
            signals_rx,
            events_rx,
            runtime,
            config,
            idle_events,
        );
        anyhow::bail!("lugn-macos-agent observes macOS and cannot run on this platform")
    }
}
#[allow(dead_code)]
async fn shutdown_signal() {
    let mut term =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");
    tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
}
#[allow(dead_code)]
fn publisher_spawn() -> agent::Spawn {
    Box::new(
        |config, states, sampler: Arc<dyn idle::Sampler>, session, stop| {
            tokio::spawn(async move {
                let _ = mqtt::run(config, states, sampler, session, async move {
                    let _ = stop.await;
                })
                .await;
            })
        },
    )
}
#[allow(dead_code)]
fn dry_run_spawn() -> agent::Spawn {
    Box::new(
        |config, mut states, sampler: Arc<dyn idle::Sampler>, session, stop| {
            tokio::spawn(async move {
                let mut sequence = 0;
                let mut stop = stop;
                loop {
                    let current = states.borrow_and_update().clone();
                    if let Ok(snap) = mqtt::snapshot(
                        &config,
                        &session,
                        &mut sequence,
                        "change",
                        current,
                        &*sampler,
                    ) {
                        println!("{}", serde_json::to_string(&snap).unwrap_or_default());
                    }
                    tokio::select! {
                        changed = states.changed() => { if changed.is_err() { return; } }
                        _ = &mut stop => return,
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(config.debounce_ms)).await;
                }
            })
        },
    )
}
