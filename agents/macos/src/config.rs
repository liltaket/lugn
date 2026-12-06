//! TOML configuration. Never Debug/Serialize: it holds broker credentials.
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::net::Ipv4Addr;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub device_id: String,
    pub mqtt_host: String,
    #[serde(default = "port")]
    pub mqtt_port: u16,
    pub mqtt_username: Option<String>,
    pub mqtt_password: Option<String>,
    #[serde(default = "prefix")]
    pub topic_prefix: String,
    /// Seconds between heartbeats while awake at home. A laptop on battery is
    /// happier with a longer one; set Lugn's `maxAgeMs` to at least three times it.
    #[serde(default = "heartbeat")]
    pub heartbeat_secs: u64,
    /// No keyboard or pointer input for this long means `idle`.
    #[serde(default = "idle")]
    pub idle_secs: u32,
    /// While idle (and unlocked, display on) the agent looks for returning input this often.
    #[serde(default = "idle_resume")]
    pub idle_resume_secs: u32,
    /// Quiet period that coalesces a burst of changes into one publication.
    #[serde(default = "debounce")]
    pub debounce_ms: u64,
    /// Bundle IDs, case-sensitive.
    #[serde(default)]
    pub gaming_app_ids: Vec<String>,
    #[serde(default)]
    pub video_app_ids: Vec<String>,
    #[serde(default)]
    pub music_app_ids: Vec<String>,
    /// Processes whose "keep the display on" assertion does not count as someone
    /// watching (a keep-awake utility, a build tool), case-insensitive.
    #[serde(default)]
    pub ignore_idle_blockers: Vec<String>,
    /// Publish whether a camera or microphone is in use (booleans only).
    #[serde(default = "yes")]
    pub report_camera_microphone: bool,
    #[serde(default)]
    pub home: Home,
}
/// Where "home" is. Without subnets the agent never goes passive on its own:
/// it stays active and relies on MQTT reconnect backoff.
#[derive(Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Home {
    /// IPv4 CIDR blocks of the home network, e.g. `192.168.10.0/24`.
    #[serde(default)]
    pub subnets: Vec<String>,
    /// When set, the default gateway must also be one of these.
    #[serde(default)]
    pub gateways: Vec<Ipv4Addr>,
    /// Leaving the home network must last this long before the agent goes passive.
    #[serde(default = "away_grace")]
    pub away_grace_secs: u64,
}
fn port() -> u16 {
    1883
}
fn prefix() -> String {
    "lugn/computers".into()
}
fn heartbeat() -> u64 {
    60
}
fn idle() -> u32 {
    300
}
fn idle_resume() -> u32 {
    5
}
fn debounce() -> u64 {
    300
}
fn yes() -> bool {
    true
}
fn away_grace() -> u64 {
    60
}
impl Config {
    pub fn load(path: &std::path::Path) -> Result<Self> {
        let mut c: Self = toml::from_str(
            &std::fs::read_to_string(path).context("read configuration")?,
        )
        .map_err(|_| anyhow::anyhow!("invalid configuration TOML (check field names and types)"))?;
        if let Ok(password) = std::env::var("LUGN_MQTT_PASSWORD") {
            c.mqtt_password = Some(password);
        }
        c.validate()?;
        Ok(c)
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.device_id
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && self.device_id.len() <= 64
                && self
                    .device_id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)),
            "device_id must be 1–64 ASCII letters/digits/_/-, starting with a letter or digit"
        );
        ensure!(
            !self.mqtt_host.is_empty() && self.mqtt_port > 0,
            "MQTT host and port required"
        );
        ensure!(
            !self.topic_prefix.is_empty()
                && !self.topic_prefix.starts_with('/')
                && !self.topic_prefix.ends_with('/')
                && !self.topic_prefix.contains(['+', '#', '\0']),
            "invalid MQTT topic prefix"
        );
        ensure!(
            (5..=300).contains(&self.heartbeat_secs),
            "heartbeat_secs must be 5–300"
        );
        ensure!(
            (1..=86400).contains(&self.idle_secs),
            "idle_secs must be 1–86400"
        );
        ensure!(
            (1..=60).contains(&self.idle_resume_secs),
            "idle_resume_secs must be 1–60"
        );
        ensure!(
            (50..=5000).contains(&self.debounce_ms),
            "debounce_ms must be 50–5000"
        );
        ensure!(
            self.home.away_grace_secs <= 3600,
            "away_grace_secs must be at most 3600"
        );
        for subnet in &self.home.subnets {
            crate::home::Cidr::parse(subnet)
                .with_context(|| format!("invalid home subnet {subnet:?}"))?;
        }
        ensure!(
            self.home.gateways.is_empty() || !self.home.subnets.is_empty(),
            "home.gateways needs home.subnets"
        );
        Ok(())
    }
    pub fn topic(&self, leaf: &str) -> String {
        format!("{}/{}/{leaf}", self.topic_prefix, self.device_id)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn parse(text: &str) -> Result<Config> {
        let c: Config = toml::from_str(text)?;
        c.validate()?;
        Ok(c)
    }
    #[test]
    fn minimal_configuration_gets_the_defaults() {
        let c = parse("device_id = \"macbook\"\nmqtt_host = \"10.0.0.2\"\n").unwrap();
        assert_eq!(c.heartbeat_secs, 60);
        assert_eq!(c.idle_secs, 300);
        assert!(c.home.subnets.is_empty());
        assert_eq!(c.topic("state"), "lugn/computers/macbook/state");
    }
    #[test]
    fn rejects_bad_values() {
        assert!(parse("device_id = \"-x\"\nmqtt_host = \"h\"\n").is_err());
        assert!(parse("device_id = \"a\"\nmqtt_host = \"h\"\nheartbeat_secs = 2\n").is_err());
        assert!(parse("device_id = \"a\"\nmqtt_host = \"h\"\ntopic_prefix = \"a/#\"\n").is_err());
        assert!(
            parse("device_id = \"a\"\nmqtt_host = \"h\"\n[home]\nsubnets = [\"nope\"]\n").is_err()
        );
        assert!(parse("device_id = \"a\"\nmqtt_host = \"h\"\nunknown = 1\n").is_err());
        assert!(
            parse("device_id = \"a\"\nmqtt_host = \"h\"\n[home]\ngateways = [\"10.0.0.1\"]\n")
                .is_err()
        );
    }
}
