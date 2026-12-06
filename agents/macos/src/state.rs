//! Wire types of the computer state v1 contract (agents/linux/protocol) and the
//! reducer that folds collector events into them. `null` is unknown, never false.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Application {
    /// Bundle identifier, e.g. `com.apple.Safari`.
    pub app_id: String,
    /// Executable name.
    pub resource_class: String,
    pub fullscreen: bool,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Audio {
    pub playing: bool,
    pub applications: Vec<String>,
    pub roles: Vec<String>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Media {
    pub player: String,
    pub identity: Option<String>,
    pub desktop_entry: Option<String>,
    pub playback_status: Option<String>,
    pub title: Option<String>,
    pub artists: Option<Vec<String>>,
    pub album: Option<String>,
    pub content_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_at_ms: Option<u64>,
}
/// `observations.device` (protocol/README.md, "Device facts").
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Device {
    pub platform: String,
    pub form: Option<String>,
    pub display_awake: Option<bool>,
    pub lid_closed: Option<bool>,
    pub external_displays: Option<u8>,
    pub power_source: Option<String>,
    pub battery_percent: Option<u8>,
    pub battery_charging: Option<bool>,
    /// Filled in when a snapshot is assembled; never part of change detection.
    pub input_idle_ms: Option<u64>,
    pub camera_in_use: Option<bool>,
    pub microphone_in_use: Option<bool>,
    pub at_home: Option<bool>,
}
impl Default for Device {
    fn default() -> Self {
        Self {
            platform: "macos".into(),
            form: None,
            display_awake: None,
            lid_closed: None,
            external_displays: None,
            power_source: None,
            battery_percent: None,
            battery_charging: None,
            input_idle_ms: None,
            camera_in_use: None,
            microphone_in_use: None,
            at_home: None,
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Observations {
    pub network_online: Option<bool>,
    pub locked: Option<bool>,
    pub idle: Option<bool>,
    pub active_application: Option<Application>,
    pub audio: Option<Audio>,
    pub media: Option<Vec<Media>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<Device>,
}
/// Power facts arrive together because the OS reports them together.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Power {
    pub source: Option<String>,
    pub battery_percent: Option<u8>,
    pub charging: Option<bool>,
}
#[derive(Clone, Debug)]
pub enum Event {
    Network(Option<bool>),
    Lock(Option<bool>),
    Idle(Option<bool>),
    Application(Option<Application>),
    Audio(Option<Audio>),
    Media(Option<Vec<Media>>),
    Form(Option<String>),
    DisplayAwake(Option<bool>),
    LidClosed(Option<bool>),
    ExternalDisplays(Option<u8>),
    Power(Power),
    Camera(Option<bool>),
    Microphone(Option<bool>),
    AtHome(Option<bool>),
}
/// Battery level is reported in 5 % steps: finer steps would make a stationary
/// laptop publish a "change" every few minutes for nothing.
pub fn quantize_battery(percent: u8) -> u8 {
    ((u16::from(percent.min(100)) + 2) / 5 * 5).min(100) as u8
}
impl Event {
    pub fn name(&self) -> &'static str {
        match self {
            Event::Network(_) => "network",
            Event::Lock(_) => "lock",
            Event::Idle(_) => "idle",
            Event::Application(_) => "application",
            Event::Audio(_) => "audio",
            Event::Media(_) => "media",
            Event::Form(_) => "form",
            Event::DisplayAwake(_) => "display_awake",
            Event::LidClosed(_) => "lid_closed",
            Event::ExternalDisplays(_) => "external_displays",
            Event::Power(_) => "power",
            Event::Camera(_) => "camera",
            Event::Microphone(_) => "microphone",
            Event::AtHome(_) => "at_home",
        }
    }
}
impl Observations {
    pub fn apply(&mut self, event: Event) -> bool {
        let previous = self.clone();
        let device = self.device.get_or_insert_with(Device::default);
        match event {
            Event::Network(v) => self.network_online = v,
            Event::Lock(v) => self.locked = v,
            Event::Idle(v) => self.idle = v,
            Event::Application(v) => self.active_application = v,
            Event::Audio(v) => self.audio = v,
            Event::Media(v) => self.media = v,
            Event::Form(v) => device.form = v,
            Event::DisplayAwake(v) => device.display_awake = v,
            Event::LidClosed(v) => device.lid_closed = v,
            Event::ExternalDisplays(v) => device.external_displays = v,
            Event::Power(p) => {
                device.power_source = p.source;
                device.battery_percent = p.battery_percent.map(quantize_battery);
                device.battery_charging = p.charging;
            }
            Event::Camera(v) => device.camera_in_use = v,
            Event::Microphone(v) => device.microphone_in_use = v,
            Event::AtHome(v) => device.at_home = v,
        }
        *self != previous
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Inference {
    pub activity: String,
    pub basis: String,
}
/// Conservative and advisory, like the Linux agent: locked or idle first, then
/// exact application rules, then what is playing. Fullscreen alone never says
/// video or gaming.
pub fn classify(
    s: &Observations,
    games: &[String],
    video: &[String],
    music: &[String],
) -> Inference {
    let result = if s.locked == Some(true) || s.idle == Some(true) {
        ("idle", "locked_or_idle")
    } else if let Some(app) = &s.active_application {
        if games.contains(&app.app_id) {
            ("gaming", "application_rule")
        } else if video.contains(&app.app_id) && playing(s) {
            ("video", "application_rule_and_playback")
        } else if music.contains(&app.app_id) && playing(s) {
            ("music", "application_rule_and_playback")
        } else {
            ("desktop", "active_application")
        }
    } else {
        ("unknown", "insufficient_evidence")
    };
    Inference {
        activity: result.0.into(),
        basis: result.1.into(),
    }
}
fn playing(s: &Observations) -> bool {
    s.audio.as_ref().is_some_and(|a| a.playing)
        || s.media.as_ref().is_some_and(|m| {
            m.iter()
                .any(|p| p.playback_status.as_deref() == Some("Playing"))
        })
}
#[derive(Serialize, Deserialize, Debug)]
pub struct Snapshot {
    pub schema_version: u8,
    pub device_id: String,
    pub session_id: String,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub reason: String,
    pub heartbeat_interval_ms: u64,
    pub observations: Observations,
    pub inference: Inference,
}
#[derive(Serialize, Deserialize, Debug)]
pub struct Availability {
    pub schema_version: u8,
    pub device_id: String,
    pub session_id: String,
    pub status: String,
}
#[derive(Serialize, Deserialize, Debug)]
pub struct ChangeNotification {
    pub schema_version: u8,
    pub device_id: String,
    pub session_id: String,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub r#type: String,
}
#[cfg(test)]
mod tests {
    use super::*;
    fn app(id: &str) -> Application {
        Application {
            app_id: id.into(),
            resource_class: id.into(),
            fullscreen: false,
        }
    }
    #[test]
    fn reducer_reports_only_real_changes() {
        let mut o = Observations::default();
        assert!(o.apply(Event::Lock(Some(false))));
        assert!(!o.apply(Event::Lock(Some(false))));
        assert!(o.apply(Event::Lock(None)));
    }
    #[test]
    fn battery_is_quantized_so_a_resting_laptop_stays_quiet() {
        assert_eq!(quantize_battery(80), 80);
        assert_eq!(quantize_battery(81), 80);
        assert_eq!(quantize_battery(83), 85);
        assert_eq!(quantize_battery(99), 100);
        assert_eq!(quantize_battery(0), 0);
        let mut o = Observations::default();
        let power = |p| Power {
            source: Some("battery".into()),
            battery_percent: Some(p),
            charging: Some(false),
        };
        assert!(o.apply(Event::Power(power(81))));
        assert!(!o.apply(Event::Power(power(82))));
        assert!(o.apply(Event::Power(power(83))));
    }
    #[test]
    fn classification_follows_the_linux_precedence() {
        let games = vec!["com.valve.game".to_string()];
        let video = vec!["com.colliderli.iina".to_string()];
        let music = vec!["com.spotify.client".to_string()];
        let mut o = Observations::default();
        assert_eq!(classify(&o, &games, &video, &music).activity, "unknown");
        o.active_application = Some(app("com.apple.Safari"));
        assert_eq!(classify(&o, &games, &video, &music).activity, "desktop");
        o.active_application = Some(app("com.valve.game"));
        assert_eq!(classify(&o, &games, &video, &music).activity, "gaming");
        o.active_application = Some(app("com.colliderli.iina"));
        // A video app that is not playing is just the desktop.
        assert_eq!(classify(&o, &games, &video, &music).activity, "desktop");
        o.audio = Some(Audio {
            playing: true,
            ..Audio::default()
        });
        assert_eq!(classify(&o, &games, &video, &music).activity, "video");
        o.active_application = Some(app("com.spotify.client"));
        assert_eq!(classify(&o, &games, &video, &music).activity, "music");
        o.idle = Some(true);
        let inference = classify(&o, &games, &video, &music);
        assert_eq!(inference.activity, "idle");
        assert_eq!(inference.basis, "locked_or_idle");
    }
}
