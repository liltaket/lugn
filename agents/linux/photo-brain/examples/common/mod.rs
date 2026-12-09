//! Shared by the examples: argument parsing, peak RSS and the scene file.
#![allow(dead_code)]

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use photo_brain::cluster::scenes::{Kind, Vocabulary};
use photo_brain::infer::InferConfig;

pub struct Args {
    pub config: InferConfig,
    pub files: Vec<PathBuf>,
    pub dump: Option<PathBuf>,
    pub scenes: Option<PathBuf>,
}

/// `<models-dir> [--threads N] [--embed KEY] [--face KEY] [--long-edge PX]
/// [--min-score S] [--dump-embeddings FILE] [--scenes FILE] <file>…`
pub fn parse_args(usage: &str) -> Result<Args> {
    let mut args = std::env::args().skip(1);
    let Some(dir) = args.next() else {
        bail!("usage: {usage}")
    };
    let mut config = InferConfig::new(Path::new(&dir), 8);
    let mut files = Vec::new();
    let (mut dump, mut scenes) = (None, None);
    while let Some(arg) = args.next() {
        let mut value = || args.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--threads" => config.threads = value()?.parse()?,
            "--embed" => config.embed = Some(value()?),
            "--face" => config.face = Some(value()?),
            "--long-edge" => config.detector_long_edge = value()?.parse()?,
            "--min-score" => config.min_face_score = value()?.parse()?,
            "--dump-embeddings" => dump = Some(PathBuf::from(value()?)),
            "--scenes" => scenes = Some(PathBuf::from(value()?)),
            flag if flag.starts_with("--") => bail!("unknown option {flag}; usage: {usage}"),
            _ => files.push(PathBuf::from(arg)),
        }
    }
    Ok(Args {
        config,
        files,
        dump,
        scenes,
    })
}

/// Peak resident set size of this process, in MB (`VmHWM`).
pub fn peak_rss_mb() -> f64 {
    status_kb("VmHWM:") / 1024.0
}
pub fn rss_mb() -> f64 {
    status_kb("VmRSS:") / 1024.0
}
fn status_kb(key: &str) -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with(key))
                .and_then(|l| l.split_whitespace().nth(1)?.parse().ok())
        })
        .unwrap_or(0.0)
}

/// The scene file, read by the library's own parser.
pub struct Scenes(pub Vocabulary);

pub fn load_scenes(path: &Path) -> Result<Scenes> {
    Ok(Scenes(Vocabulary::parse(&std::fs::read_to_string(path)?)?))
}

impl Scenes {
    /// Best `n` scenes with their probabilities (no cosine floor).
    pub fn top(&self, embedding: &[f32], n: usize) -> Vec<(String, f32)> {
        let v = &self.0;
        let logits: Vec<f32> = v
            .cosines(embedding)
            .iter()
            .map(|c| v.logit_scale * c + v.bias)
            .collect();
        let probs: Vec<f32> = if v.kind == Kind::Sigmoid {
            logits.iter().map(|l| 1.0 / (1.0 + (-l).exp())).collect()
        } else {
            let top = logits.iter().cloned().fold(f32::MIN, f32::max);
            let e: Vec<f32> = logits.iter().map(|l| (l - top).exp()).collect();
            let sum: f32 = e.iter().sum();
            e.iter().map(|x| x / sum).collect()
        };
        let mut ranked: Vec<(String, f32)> = v.keys.iter().cloned().zip(probs).collect();
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
        ranked.truncate(n);
        ranked
    }
}
