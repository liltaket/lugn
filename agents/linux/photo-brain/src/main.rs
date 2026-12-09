//! lugn-photo-brain: Kuffe's photo brain (see docs/PHOTO-BRAIN.md).

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use anyhow::{Context, Result, bail};
use photo_brain::client::DownloadRules;
use photo_brain::config::{self, Config, Token};
use photo_brain::infer;
use photo_brain::service::{AnalyzerFactory, Brain, Published};

const USAGE: &str = "usage: lugn-photo-brain [--config <path>] <command>

commands:
  run                  list, download, analyse, cluster and publish until SIGTERM
  once                 one full pass (everything pending), then exit
  status               counts, free space, last publish
  export-bundle <file> write the bundle the store would publish (no network)
  calibrate            how well the face model separates the pinned people
                       (decisions from Lugn when the token is set, else the cache)

The bearer token comes from LUGN_PHOTO_BRAIN_TOKEN.";

fn main() -> ExitCode {
    match real_main() {
        Ok(code) => code,
        Err(e) => {
            eprintln!("lugn-photo-brain: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn real_main() -> Result<ExitCode> {
    let mut args = std::env::args().skip(1);
    let mut config_path = config::default_path();
    let mut command: Option<String> = None;
    let mut rest = Vec::new();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => {
                config_path = PathBuf::from(args.next().context("--config needs a path")?)
            }
            "-h" | "--help" => {
                println!("{USAGE}");
                return Ok(ExitCode::SUCCESS);
            }
            "--version" => {
                println!("lugn-photo-brain {}", env!("CARGO_PKG_VERSION"));
                return Ok(ExitCode::SUCCESS);
            }
            _ if command.is_none() => command = Some(arg),
            _ => rest.push(arg),
        }
    }
    let Some(command) = command else {
        eprintln!("{USAGE}");
        return Ok(ExitCode::from(2));
    };
    let config = Config::load(&config_path)?;
    let stop = Arc::new(AtomicBool::new(false));
    for signal in [signal_hook::consts::SIGTERM, signal_hook::consts::SIGINT] {
        signal_hook::flag::register(signal, stop.clone()).context("install signal handler")?;
    }
    // Only `run` and `once` need Lugn's token and the models; the others use
    // the token when it is set.
    let (token, online) = match command.as_str() {
        "run" | "once" => (Token::from_env()?, true),
        "status" | "calibrate" | "export-bundle" => match Token::from_env() {
            Ok(token) if command != "export-bundle" => (token, true),
            _ => {
                if command == "status" {
                    eprintln!("{} is not set; Lugn's side is not shown", config::TOKEN_ENV);
                }
                (Token::new("unset".into())?, false)
            }
        },
        other => {
            eprintln!("unknown command {other:?}\n\n{USAGE}");
            return Ok(ExitCode::from(2));
        }
    };
    let (models_dir, threads) = (config.models_dir.clone(), config.threads);
    let factory: AnalyzerFactory = if matches!(command.as_str(), "run" | "once") {
        Box::new(move || infer::open(&models_dir, threads))
    } else {
        Box::new(|| bail!("not opened for this command"))
    };
    let mut brain = Brain::new(config, token, DownloadRules::apple(), factory, stop)?;

    match command.as_str() {
        "run" => {
            eprintln!("lugn-photo-brain {} running", env!("CARGO_PKG_VERSION"));
            brain.run();
        }
        "once" => {
            let report = brain.cycle(None)?;
            let published = match report.published {
                Published::Nothing => "nothing to publish".to_string(),
                Published::Unchanged => "bundle unchanged".to_string(),
                Published::Sent { photos, .. } => format!("published {photos} pictures"),
            };
            println!(
                "{} listed, {} downloaded, {} analysed, {published}",
                report.listed, report.downloaded, report.analysed
            );
            if let Some(trouble) = report.trouble {
                bail!("{trouble}");
            }
        }
        "status" => print!("{}", brain.status(online)?),
        "calibrate" => print!("{}", brain.calibration(online)?),
        _ => {
            let [file] = rest.as_slice() else {
                bail!("export-bundle needs exactly one file argument");
            };
            let photos = brain.export(&PathBuf::from(file))?;
            println!("wrote {photos} pictures to {file}");
        }
    }
    Ok(ExitCode::SUCCESS)
}
