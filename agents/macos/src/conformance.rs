//! The agent's output must satisfy the shared contract in agents/linux/protocol.
use crate::{
    config::Config,
    idle::Sampler,
    mqtt::snapshot,
    state::{Application, Audio, Event, Observations, Power, Snapshot},
};
use serde_json::Value;

struct Fixed;
impl Sampler for Fixed {
    fn input_idle_ms(&self) -> Option<u64> {
        Some(4200)
    }
    fn blocks_idle(&self) -> bool {
        false
    }
}
fn schema(name: &str) -> jsonschema::Validator {
    let text = std::fs::read_to_string(format!(
        "{}/../linux/protocol/{name}.schema.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    jsonschema::validator_for(&serde_json::from_str::<Value>(&text).unwrap()).unwrap()
}
fn config() -> Config {
    toml::from_str("device_id = \"macbook\"\nmqtt_host = \"h\"\n").unwrap()
}
fn full() -> Observations {
    let mut o = Observations::default();
    for event in [
        Event::Network(Some(true)),
        Event::Lock(Some(false)),
        Event::Idle(Some(false)),
        Event::Application(Some(Application {
            app_id: "com.apple.Safari".into(),
            resource_class: "Safari".into(),
            fullscreen: true,
        })),
        Event::Audio(Some(Audio {
            playing: true,
            applications: vec!["com.apple.Safari".into()],
            roles: vec![],
        })),
        Event::Media(Some(vec![])),
        Event::Form(Some("laptop".into())),
        Event::DisplayAwake(Some(true)),
        Event::LidClosed(Some(false)),
        Event::ExternalDisplays(Some(1)),
        Event::Power(Power {
            source: Some("ac".into()),
            battery_percent: Some(83),
            charging: Some(false),
        }),
        Event::Camera(Some(false)),
        Event::Microphone(Some(false)),
        Event::AtHome(Some(true)),
    ] {
        o.apply(event);
    }
    o
}
#[test]
fn a_full_snapshot_satisfies_the_state_schema() {
    let c = config();
    let mut sequence = 0;
    let s = snapshot(
        &c,
        "123e4567-e89b-42d3-a456-426614174000",
        &mut sequence,
        "startup",
        full(),
        &Fixed,
    )
    .unwrap();
    let value = serde_json::to_value(&s).unwrap();
    let errors: Vec<String> = schema("state")
        .iter_errors(&value)
        .map(|e| format!("{e} at {}", e.instance_path))
        .collect();
    assert!(errors.is_empty(), "{errors:?}");
    assert_eq!(value["observations"]["device"]["input_idle_ms"], 4200);
    assert_eq!(value["observations"]["device"]["battery_percent"], 85);
    assert_eq!(value["inference"]["activity"], "desktop");
}
#[test]
fn an_all_unknown_snapshot_satisfies_the_schema() {
    let c = config();
    let mut sequence = 0;
    let mut o = Observations::default();
    o.apply(Event::Form(None));
    let s = snapshot(
        &c,
        "123e4567-e89b-42d3-a456-426614174000",
        &mut sequence,
        "heartbeat",
        o,
        &Fixed,
    )
    .unwrap();
    let value = serde_json::to_value(&s).unwrap();
    assert!(schema("state").is_valid(&value), "{value}");
}
#[test]
fn the_shared_device_example_round_trips_through_the_wire_types() {
    let text = include_str!("../../linux/protocol/state-device.example.json");
    let expected: Value = serde_json::from_str(text).unwrap();
    let parsed: Snapshot = serde_json::from_str(text).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), expected);
    assert!(schema("state").is_valid(&expected));
}
#[test]
fn availability_and_events_match_their_schemas() {
    for (name, example) in [
        (
            "availability",
            include_str!("../../linux/protocol/availability-online.example.json"),
        ),
        (
            "availability",
            include_str!("../../linux/protocol/availability-offline.example.json"),
        ),
        (
            "events",
            include_str!("../../linux/protocol/events.example.json"),
        ),
    ] {
        let value: Value = serde_json::from_str(example).unwrap();
        assert!(schema(name).is_valid(&value));
    }
}
