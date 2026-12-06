use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub device_id: String,
    pub mqtt_host: String,
    #[serde(default = "port")]
    pub mqtt_port: u16,
    #[serde(default)]
    pub mqtt_tls: bool,
    pub mqtt_ca_file: Option<PathBuf>,
    pub mqtt_username: Option<String>,
    // Deliberately never Debug/Serialize configuration (contains credentials).
    pub mqtt_password: Option<String>,
    #[serde(default = "prefix")]
    pub topic_prefix: String,
    #[serde(default = "heartbeat")]
    pub heartbeat_secs: u64,
    #[serde(default = "idle")]
    pub idle_secs: u32,
    #[serde(default)]
    pub gaming_app_ids: Vec<String>,
    #[serde(default)]
    pub control_enabled: bool,
    #[serde(default)]
    pub collect_artwork: bool,
    #[serde(default)]
    pub display_control_enabled: bool,
    #[serde(default)]
    pub display_backend: crate::display::BackendSetting,
    #[serde(default = "display_input_idle")]
    pub display_input_idle_secs: u32,
    /// Describe the machine in the state (`observations.device`): for now the
    /// age of the last keyboard or pointer input, once there has been none for
    /// `device_input_idle_secs`. Off by default.
    #[serde(default)]
    pub device_enabled: bool,
    /// Quiet time after which the device block reports the input age. Separate
    /// from `display_input_idle_secs`, which guards the screen and waits longer.
    #[serde(default = "device_input_idle")]
    pub device_input_idle_secs: u32,
    #[serde(default = "yes")]
    pub optical_switch_enabled: bool,
    /// Unset: the agent looks for a WiiM on the LAN.
    pub wiim_host: Option<String>,
    pub optical_audio_sink: Option<String>,
    #[serde(default = "optical_min_audible")]
    pub optical_min_audible_ms: u32,
    #[serde(default = "optical_release")]
    pub optical_release_ms: u32,
    #[serde(default = "optical_level")]
    pub optical_level_db: i32,
    /// Accept optical settings and report optical state over MQTT. Takes effect
    /// only with MQTT credentials.
    #[serde(default = "yes")]
    pub optical_remote_settings: bool,
    #[serde(default)]
    pub video_app_ids: Vec<String>,
    #[serde(default)]
    pub music_app_ids: Vec<String>,
    /// Accept browser context from the Lugn browser extension through the
    /// native messaging host (protocol/BROWSER.md). Off by default; when off
    /// the agent creates no socket.
    #[serde(default)]
    pub browser_enabled: bool,
    /// Test override for the browser socket; absolute path.
    pub browser_socket: Option<PathBuf>,
    /// Publish which applications are visible (not covered) and how much of
    /// the screen each one occupies. Off by default.
    #[serde(default)]
    pub visible_windows_enabled: bool,
}
fn port() -> u16 {
    1883
}
fn prefix() -> String {
    "lugn/computers".into()
}
fn heartbeat() -> u64 {
    30
}
fn idle() -> u32 {
    300
}
fn display_input_idle() -> u32 {
    120
}
fn device_input_idle() -> u32 {
    5
}
fn yes() -> bool {
    true
}
fn optical_min_audible() -> u32 {
    400
}
fn optical_release() -> u32 {
    1500
}
fn optical_level() -> i32 {
    -55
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
    fn validate(&self) -> Result<()> {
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
            (10..=3600).contains(&self.display_input_idle_secs),
            "display_input_idle_secs must be 10–3600"
        );
        ensure!(
            (2..=3600).contains(&self.device_input_idle_secs),
            "device_input_idle_secs must be 2–3600"
        );
        ensure!(
            crate::optical::MIN_AUDIBLE_MS.contains(&self.optical_min_audible_ms),
            "optical_min_audible_ms must be 200–5000"
        );
        ensure!(
            crate::optical::RELEASE_MS.contains(&self.optical_release_ms),
            "optical_release_ms must be 500–10000"
        );
        ensure!(
            crate::optical::LEVEL_DB.contains(&self.optical_level_db),
            "optical_level_db must be -80 to -20"
        );
        if let Some(host) = &self.wiim_host {
            crate::wiim::validate_host(host)?;
        }
        if let Some(sink) = &self.optical_audio_sink {
            crate::optical::validate_sink(sink)?;
        }
        if let Some(socket) = &self.browser_socket {
            ensure!(
                socket.is_absolute() && socket.as_os_str().len() <= 100,
                "browser_socket must be an absolute path of at most 100 bytes"
            );
        }
        ensure!(
            self.mqtt_username.is_some() || self.mqtt_password.is_none(),
            "MQTT password requires username"
        );
        ensure!(
            self.mqtt_tls || self.mqtt_ca_file.is_none(),
            "mqtt_ca_file requires mqtt_tls"
        );
        ensure!(
            !self.control_enabled
                || (self.mqtt_username.as_deref().is_some_and(|v| !v.is_empty())
                    && self.mqtt_password.as_deref().is_some_and(|v| !v.is_empty())),
            "control_enabled requires configured MQTT username and password"
        );
        ensure!(
            !self.display_control_enabled
                || (self.mqtt_username.as_deref().is_some_and(|v| !v.is_empty())
                    && self.mqtt_password.as_deref().is_some_and(|v| !v.is_empty())),
            "display_control_enabled requires configured MQTT username and password"
        );
        Ok(())
    }
    pub fn topic(&self, leaf: &str) -> String {
        format!("{}/{}/{}", self.topic_prefix, self.device_id, leaf)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn control_is_opt_in_and_requires_credentials() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(!c.control_enabled);
        assert!(!c.collect_artwork);
        c.control_enabled = true;
        assert!(c.validate().is_err());
        c.mqtt_username = Some("synthetic-user".into());
        assert!(c.validate().is_err());
        c.mqtt_password = Some("synthetic-password".into());
        assert!(c.validate().is_ok());
    }
    #[test]
    fn the_device_block_is_opt_in_and_needs_no_credentials() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(!c.device_enabled);
        c.device_enabled = true;
        assert!(c.validate().is_ok());
        assert_eq!(c.device_input_idle_secs, 5);
        assert_eq!(c.display_input_idle_secs, 120);
        c.device_input_idle_secs = 1;
        assert!(c.validate().is_err());
    }
    #[test]
    fn display_control_is_opt_in_and_requires_credentials() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(!c.display_control_enabled);
        assert_eq!(c.display_backend, crate::display::BackendSetting::Auto);
        c.display_control_enabled = true;
        assert!(c.validate().is_err());
        c.mqtt_username = Some("synthetic-user".into());
        c.mqtt_password = Some("synthetic-password".into());
        assert!(c.validate().is_ok());
        let parsed: Config =
            toml::from_str("device_id='desktop'\nmqtt_host='localhost'\ndisplay_backend='xset'")
                .unwrap();
        assert_eq!(parsed.display_backend, crate::display::BackendSetting::Xset);
        assert!(
            toml::from_str::<Config>(
                "device_id='desktop'\nmqtt_host='localhost'\ndisplay_backend='rm -rf /'"
            )
            .is_err()
        );
    }
    #[test]
    fn optical_switching_is_on_by_default_and_validated() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(c.optical_switch_enabled);
        assert!(c.optical_remote_settings);
        assert!(c.wiim_host.is_none());
        assert_eq!(c.optical_min_audible_ms, 400);
        assert_eq!(c.optical_release_ms, 1500);
        assert_eq!(c.optical_level_db, -55);
        assert!(c.validate().is_ok());
        c.wiim_host = Some("http://wiim".into());
        assert!(c.validate().is_err());
        c.wiim_host = Some("192.168.1.50".into());
        assert!(c.validate().is_ok());
        c.optical_min_audible_ms = 50;
        assert!(c.validate().is_err());
        c.optical_min_audible_ms = 400;
        c.optical_release_ms = 50;
        assert!(c.validate().is_err());
        c.optical_release_ms = 1500;
        c.optical_level_db = -5;
        assert!(c.validate().is_err());
    }
    #[test]
    fn browser_and_window_context_are_opt_in() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(!c.browser_enabled);
        assert!(!c.visible_windows_enabled);
        assert!(c.browser_socket.is_none());
        c.browser_socket = Some("relative/browser.sock".into());
        assert!(c.validate().is_err());
        c.browser_socket = Some("/tmp/lugn-test/browser.sock".into());
        assert!(c.validate().is_ok());
        c.browser_socket = Some(format!("/{}", "x".repeat(120)).into());
        assert!(c.validate().is_err());
    }
    #[test]
    fn rejects_wildcards_and_invalid_intervals() {
        let mut c: Config = toml::from_str("device_id='desktop'\nmqtt_host='localhost'").unwrap();
        assert!(c.validate().is_ok());
        c.device_id = "+/cmd".into();
        assert!(c.validate().is_err());
        c.device_id = "desktop".into();
        c.heartbeat_secs = 0;
        assert!(c.validate().is_err());
    }
}
