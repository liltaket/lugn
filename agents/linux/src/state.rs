use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Application {
    pub app_id: String,
    pub resource_class: String,
    pub fullscreen: bool,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Audio {
    pub playing: bool,
    pub applications: Vec<String>,
    pub roles: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "provider", rename_all = "lowercase", deny_unknown_fields)]
pub enum Artwork {
    Spotify { id: String },
    Inline { data: String },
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
    pub artwork: Option<Artwork>,
    /// MPRIS Position in microseconds, sampled at `position_at_ms` (Unix ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_us: Option<u64>,
    /// MPRIS `mpris:length` in microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length_us: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_at_ms: Option<u64>,
}
/// One window that is on the current desktop, not minimized, and shows at
/// least 5 % of its output. `share_pct` is the visible part, rounded to 5.
/// `output` numbers the screen the share refers to; it is only meaningful
/// within one list and absent when the script did not say.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct VisibleApplication {
    pub app_id: String,
    pub resource_class: String,
    pub fullscreen: bool,
    pub active: bool,
    pub share_pct: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<u8>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Observations {
    pub network_online: Option<bool>,
    pub locked: Option<bool>,
    pub idle: Option<bool>,
    pub active_application: Option<Application>,
    pub audio: Option<Audio>,
    pub media: Option<Vec<Media>>,
    /// Optional additive fields (BROWSER.md); omitted while unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser: Option<crate::browser::BrowserObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_applications: Option<Vec<VisibleApplication>>,
}
#[derive(Clone, Debug)]
pub enum Event {
    Network(Option<bool>),
    Lock(Option<bool>),
    Idle(Option<bool>),
    Application(Option<Application>),
    Audio(Option<Audio>),
    Media(Option<Vec<Media>>),
    Browser(Option<crate::browser::BrowserObservation>),
    VisibleApplications(Option<Vec<VisibleApplication>>),
}
impl Observations {
    pub fn apply(&mut self, event: Event) -> bool {
        let previous = self.clone();
        match event {
            Event::Network(v) => self.network_online = v,
            Event::Lock(v) => self.locked = v,
            Event::Idle(v) => self.idle = v,
            Event::Application(v) => self.active_application = v,
            Event::Audio(v) => self.audio = v,
            Event::Media(v) => self.media = v,
            Event::Browser(v) => self.browser = v,
            Event::VisibleApplications(v) => self.visible_applications = v,
        }
        *self != previous
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Inference {
    pub activity: String,
    pub basis: String,
}
// Deliberately conservative: fullscreen alone never identifies video or gaming.
pub fn classify(
    s: &Observations,
    games: &[String],
    video: &[String],
    music: &[String],
) -> Inference {
    let result = if s.locked == Some(true) || s.idle == Some(true) {
        ("idle", "locked_or_idle")
    } else if let Some(app) = &s.active_application {
        if games.contains(&app.app_id) || is_game_class(&app.resource_class) {
            ("gaming", "application_rule")
        } else if video.contains(&app.app_id) && playing(s) {
            ("video", "application_rule_and_playback")
        } else if music.contains(&app.app_id) && playing(s) {
            ("music", "application_rule_and_playback")
        } else {
            media_class(s).unwrap_or(("desktop", "active_application"))
        }
    } else {
        media_class(s).unwrap_or(("unknown", "insufficient_evidence"))
    };
    Inference {
        activity: result.0.into(),
        basis: result.1.into(),
    }
}
/// Window classes that belong to games: Steam (`steam_app_<id>`, also set by
/// Heroic and umu), native Unity/Unreal builds (`velocidrone.x86_64`), Wine and
/// Proton executables (`gta5_enhanced.exe`) and gamescope. Lugn applies the same
/// rules to the visible window list.
pub fn is_game_class(resource_class: &str) -> bool {
    let name = resource_class.trim().to_ascii_lowercase();
    if name == "gamescope" {
        return true;
    }
    if let Some(rest) = name.strip_prefix("steam_app_") {
        return !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
    }
    let stem = name
        .strip_suffix(".x86_64")
        .or_else(|| name.strip_suffix(".exe"));
    stem.is_some_and(|stem| {
        !stem.is_empty()
            && stem.as_bytes()[0].is_ascii_alphanumeric()
            && stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })
}
fn playing(s: &Observations) -> bool {
    s.audio.as_ref().is_some_and(|a| a.playing)
        || s.media.as_ref().is_some_and(|m| {
            m.iter()
                .any(|p| p.playback_status.as_deref() == Some("Playing"))
        })
}
fn media_class(s: &Observations) -> Option<(&'static str, &'static str)> {
    // Only explicit MPRIS content type, never titles or browser identity guesses.
    let players = s.media.as_ref()?;
    [("video/", "video"), ("audio/", "music")]
        .into_iter()
        .find(|(prefix, _)| {
            players.iter().any(|p| {
                p.playback_status.as_deref() == Some("Playing")
                    && p.content_type
                        .as_deref()
                        .is_some_and(|t| t.starts_with(prefix))
            })
        })
        .map(|(_, activity)| (activity, "mpris_content_type"))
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
    #[test]
    fn accepted_contract_fixtures_match_wire_types() {
        for bytes in [
            include_str!("../protocol/state.example.json"),
            include_str!("../protocol/state-unknown.example.json"),
            include_str!("../protocol/state-browser.example.json"),
        ] {
            let expected: serde_json::Value = serde_json::from_str(bytes).unwrap();
            let state: Snapshot = serde_json::from_str(bytes).unwrap();
            assert_eq!(serde_json::to_value(state).unwrap(), expected);
        }
        let unknown: Snapshot =
            serde_json::from_str(include_str!("../protocol/state-unknown.example.json")).unwrap();
        assert_eq!(unknown.observations, Observations::default());
        for bytes in [
            include_str!("../protocol/availability-online.example.json"),
            include_str!("../protocol/availability-offline.example.json"),
        ] {
            let a: Availability = serde_json::from_str(bytes).unwrap();
            assert_eq!(
                serde_json::to_value(a).unwrap(),
                serde_json::from_str::<serde_json::Value>(bytes).unwrap()
            );
        }
        let bytes = include_str!("../protocol/events.example.json");
        let a: ChangeNotification = serde_json::from_str(bytes).unwrap();
        assert_eq!(
            serde_json::to_value(a).unwrap(),
            serde_json::from_str::<serde_json::Value>(bytes).unwrap()
        );
    }
    #[test]
    fn game_window_classes_are_recognised_beyond_steam_ids() {
        for class in [
            "steam_app_123",
            "steam_app_umu-3240220",
            "velocidrone.x86_64",
            "GTA5_Enhanced.exe",
            "gamescope",
        ] {
            assert!(is_game_class(class), "{class}");
            let s = Observations {
                active_application: Some(Application {
                    resource_class: class.into(),
                    ..Default::default()
                }),
                ..Default::default()
            };
            assert_eq!(classify(&s, &[], &[], &[]).activity, "gaming", "{class}");
        }
        for class in [
            "zen",
            "heroic",
            "com.t3tools.T3Code",
            ".exe",
            "steam_app_",
            "x86_64",
            "",
        ] {
            assert!(!is_game_class(class), "{class}");
        }
    }
    #[test]
    fn explicit_media_types_and_app_rules_require_playback() {
        let mut s = Observations {
            active_application: Some(Application {
                app_id: "video-player".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let videos = vec!["video-player".into()];
        assert_eq!(classify(&s, &[], &videos, &[]).activity, "desktop");
        s.audio = Some(Audio {
            playing: true,
            ..Default::default()
        });
        assert_eq!(classify(&s, &[], &videos, &[]).activity, "video");
        s.active_application = None;
        s.media = Some(vec![Media {
            playback_status: Some("Playing".into()),
            content_type: Some("audio/flac".into()),
            ..Default::default()
        }]);
        assert_eq!(classify(&s, &[], &[], &[]).activity, "music");
        s.media.as_mut().unwrap()[0].playback_status = Some("Paused".into());
        assert_eq!(classify(&s, &[], &[], &[]).activity, "unknown");
    }
    #[test]
    fn unknown_and_fullscreen_do_not_invent_activity() {
        let mut s = Observations::default();
        assert_eq!(classify(&s, &[], &[], &[]).activity, "unknown");
        s.active_application = Some(Application {
            app_id: "firefox".into(),
            fullscreen: true,
            ..Default::default()
        });
        assert_eq!(classify(&s, &[], &[], &[]).activity, "desktop");
        s.active_application.as_mut().unwrap().resource_class = "steam_app_123".into();
        assert_eq!(classify(&s, &[], &[], &[]).activity, "gaming");
        s.locked = Some(true);
        assert_eq!(classify(&s, &[], &[], &[]).activity, "idle");
    }
    #[test]
    fn deduplicates_and_clears_observations() {
        let mut s = Observations::default();
        assert!(s.apply(Event::Lock(Some(false))));
        assert!(!s.apply(Event::Lock(Some(false))));
        assert!(s.apply(Event::Lock(None)));
    }
}
