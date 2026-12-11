import Foundation

// The top-level `switches` section, `settings.window` and
// `settings.sceneLights` (docs/IOS-API.md § State and § Settings). All three
// came after the first settings release: a state without them still decodes.

// MARK: Switches

/// A configured Home Assistant switch (a smart plug), as Lugn observes it.
public struct SwitchView: Codable, Sendable, Equatable, Identifiable {
    /// What schedules a switch.
    public enum Schedule: String, LenientEnum {
        /// Follows the window light during the season.
        case window
        /// Its own on and off times during the season.
        case times
        /// Left alone by the season.
        case off
        /// Not a seasonal switch.
        case none

        public static let fallback = Schedule.none
    }

    public var id: String
    public var name: String
    /// `nil`: not observed yet, or unavailable.
    public var on: Bool?
    public var availability: Availability
    public var observedAt: Date?
    public var schedule: Schedule
    /// The season is enabled and today is one of its dates.
    public var scheduleActive: Bool

    public init(id: String, name: String, on: Bool?, availability: Availability = .available, observedAt: Date? = nil, schedule: Schedule = .none, scheduleActive: Bool = false) {
        self.id = id
        self.name = name
        self.on = on
        self.availability = availability
        self.observedAt = observedAt
        self.schedule = schedule
        self.scheduleActive = scheduleActive
    }

    public var isAvailable: Bool { availability == .available }

    enum CodingKeys: String, CodingKey { case id, name, on, availability, observedAt, schedule, scheduleActive }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(name, forKey: .name)
        try container.encode(on, forKey: .on)
        try container.encode(availability, forKey: .availability)
        try container.encode(observedAt, forKey: .observedAt)
        try container.encode(schedule, forKey: .schedule)
        try container.encode(scheduleActive, forKey: .scheduleActive)
    }
}

// MARK: Window light

/// `settings.window`: the window light's editable settings and whether it is
/// lit now. A write sends the whole `settings` back with `generation`.
public struct WindowSettingsView: Codable, Sendable, Equatable {
    public struct Status: Codable, Sendable, Equatable {
        /// The first rule that decides the lamp right now.
        public enum Reason: String, LenientEnum {
            case externalControl = "external_control"
            case allOff = "all_off"
            case sleep
            case sunUnknown = "sun_unknown"
            case daylight, quiet, away
            case roomEmpty = "room_empty"
            case manualOff = "manual_off"
            case season, scene, unknown

            public static let fallback = Reason.unknown
        }

        /// Lugn's intent for the lamp right now.
        public var lit: Bool
        public var reason: Reason
        /// The same, in plain Swedish, shown verbatim.
        public var text: String
        /// 0–100.
        public var brightness: Int?
        /// The season's effect loop is running.
        public var seasonLoop: Bool
        public var sunElevation: Double?
        /// The next known change (only the start of quiet hours is computed).
        public var nextChangeAt: Date?

        public init(lit: Bool, reason: Reason, text: String, brightness: Int? = nil, seasonLoop: Bool = false, sunElevation: Double? = nil, nextChangeAt: Date? = nil) {
            self.lit = lit
            self.reason = reason
            self.text = text
            self.brightness = brightness
            self.seasonLoop = seasonLoop
            self.sunElevation = sunElevation
            self.nextChangeAt = nextChangeAt
        }

        enum CodingKeys: String, CodingKey { case lit, reason, text, brightness, seasonLoop, sunElevation, nextChangeAt }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(lit, forKey: .lit)
            try container.encode(reason, forKey: .reason)
            try container.encode(text, forKey: .text)
            try container.encode(brightness, forKey: .brightness)
            try container.encode(seasonLoop, forKey: .seasonLoop)
            try container.encode(sunElevation, forKey: .sunElevation)
            try container.encode(nextChangeAt, forKey: .nextChangeAt)
        }
    }

    /// The window lamp (a `lighting.lights[].id`).
    public var target: LightID
    /// Opaque; a write sends it as `expectedGeneration`.
    public var generation: String
    /// `false`: Lugn cannot save right now.
    public var editable: Bool
    public var settings: WindowSettings
    /// From the configuration; a reset (`settings: null`) returns to them.
    public var defaults: WindowSettings
    public var customized: Bool
    /// Effect names the lamp offers, in catalogue order. Empty until the
    /// Govee bridge answers; names already in the loop stay allowed.
    public var effectsAvailable: [String]
    /// `maxSunElevation` may not go below this. `nil` without one.
    public var quietResumeElevation: Double?
    public var status: Status

    public init(target: LightID, generation: String, editable: Bool = true, settings: WindowSettings, defaults: WindowSettings, customized: Bool = false, effectsAvailable: [String] = [], quietResumeElevation: Double? = nil, status: Status) {
        self.target = target
        self.generation = generation
        self.editable = editable
        self.settings = settings
        self.defaults = defaults
        self.customized = customized
        self.effectsAvailable = effectsAvailable
        self.quietResumeElevation = quietResumeElevation
        self.status = status
    }

    enum CodingKeys: String, CodingKey { case target, generation, editable, settings, defaults, customized, effectsAvailable, quietResumeElevation, status }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        target = try container.decode(LightID.self, forKey: .target)
        generation = try container.decode(String.self, forKey: .generation)
        editable = try container.decodeIfPresent(Bool.self, forKey: .editable) ?? false
        settings = try container.decode(WindowSettings.self, forKey: .settings)
        defaults = try container.decode(WindowSettings.self, forKey: .defaults)
        customized = try container.decodeIfPresent(Bool.self, forKey: .customized) ?? false
        effectsAvailable = try container.decodeIfPresent([String].self, forKey: .effectsAvailable) ?? []
        quietResumeElevation = try container.decodeIfPresent(Double.self, forKey: .quietResumeElevation)
        status = try container.decode(Status.self, forKey: .status)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(target, forKey: .target)
        try container.encode(generation, forKey: .generation)
        try container.encode(editable, forKey: .editable)
        try container.encode(settings, forKey: .settings)
        try container.encode(defaults, forKey: .defaults)
        try container.encode(customized, forKey: .customized)
        try container.encode(effectsAvailable, forKey: .effectsAvailable)
        try container.encode(quietResumeElevation, forKey: .quietResumeElevation)
        try container.encode(status, forKey: .status)
    }

    /// Effect names the loop editor may offer: the catalogue, plus names
    /// already in the loop that the catalogue no longer lists.
    public var effectChoices: [String] {
        effectsAvailable + settings.season.effects.filter { !effectsAvailable.contains($0) }
    }
}

/// When the window light may be lit.
public enum WindowPresenceMode: String, LenientEnum, CaseIterable {
    /// Only while someone is in the room.
    case room
    /// While someone is home.
    case home
    /// Whenever it is dark enough.
    case always

    public static let fallback = WindowPresenceMode.always
}

/// A brightness override, 1–100 (`{ brightness }`).
public struct WindowLevel: Codable, Sendable, Equatable, Hashable {
    public var brightness: Int

    public init(brightness: Int) { self.brightness = WindowSettings.clampedBrightness(brightness) }
}

/// The window light document a phone edits. Every key is sent, `null`
/// included: the server takes the whole object.
public struct WindowSettings: Codable, Sendable, Equatable {
    public struct Quiet: Codable, Sendable, Equatable, Hashable {
        /// `HH:MM`, Stockholm time.
        public var from: String

        public init(from: String) { self.from = from }
    }

    public struct Season: Codable, Sendable, Equatable {
        public var enabled: Bool
        /// `MM-DD`, inclusive; may wrap the new year.
        public var from: String
        public var to: String
        /// The loop in order: 2–16 distinct names while enabled.
        public var effects: [String]
        /// 15–3600.
        public var intervalSeconds: Int
        /// Replaces `brightness` during the season; `nil`: the ordinary level.
        public var brightness: Int?
        /// Replaces `twilight` during the season; `nil`: the ordinary one.
        public var twilight: WindowLevel?
        /// The season's switches; the set is fixed by the configuration.
        public var switches: [WindowSwitchSetting]

        public init(enabled: Bool, from: String, to: String, effects: [String] = [], intervalSeconds: Int = 600, brightness: Int? = nil, twilight: WindowLevel? = nil, switches: [WindowSwitchSetting] = []) {
            self.enabled = enabled
            self.from = from
            self.to = to
            self.effects = effects
            self.intervalSeconds = intervalSeconds
            self.brightness = brightness
            self.twilight = twilight
            self.switches = switches
        }

        public static let minimumEffects = 2
        public static let maximumEffects = 16
        public static let intervalRange = 15...3600

        /// Whether the loop is one the server accepts.
        public var loopIsValid: Bool {
            Set(effects).count == effects.count && effects.count <= Self.maximumEffects
                && (!enabled || effects.count >= Self.minimumEffects)
        }

        public func switchSetting(_ id: String) -> WindowSwitchSetting? { switches.first { $0.id == id } }

        /// Replaces the entry for `setting.id`; the set of switches is fixed,
        /// so an unknown id changes nothing.
        public mutating func setSwitch(_ setting: WindowSwitchSetting) {
            guard let index = switches.firstIndex(where: { $0.id == setting.id }) else { return }
            switches[index] = setting
        }

        enum CodingKeys: String, CodingKey { case enabled, from, to, effects, intervalSeconds, brightness, twilight, switches }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            enabled = try container.decode(Bool.self, forKey: .enabled)
            from = try container.decode(String.self, forKey: .from)
            to = try container.decode(String.self, forKey: .to)
            effects = try container.decodeIfPresent([String].self, forKey: .effects) ?? []
            intervalSeconds = try container.decodeIfPresent(Int.self, forKey: .intervalSeconds) ?? 600
            brightness = try container.decodeIfPresent(Int.self, forKey: .brightness)
            twilight = try container.decodeIfPresent(WindowLevel.self, forKey: .twilight)
            switches = try container.decodeIfPresent(LenientArray<WindowSwitchSetting>.self, forKey: .switches)?.elements ?? []
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(enabled, forKey: .enabled)
            try container.encode(from, forKey: .from)
            try container.encode(to, forKey: .to)
            try container.encode(effects, forKey: .effects)
            try container.encode(intervalSeconds, forKey: .intervalSeconds)
            try container.encode(brightness, forKey: .brightness)
            try container.encode(twilight, forKey: .twilight)
            try container.encode(switches, forKey: .switches)
        }
    }

    public var presenceMode: WindowPresenceMode
    /// The ordinary (dark) level, 1–100.
    public var brightness: Int
    /// The window may light at or below this sun elevation (degrees).
    public var maxSunElevation: Double
    /// Brighter while the sky is still light; `nil`: no twilight level.
    public var twilight: WindowLevel?
    /// Dark from this time until sunrise; `nil`: lit all night.
    public var quiet: Quiet?
    public var season: Season

    public init(presenceMode: WindowPresenceMode, brightness: Int, maxSunElevation: Double = 6, twilight: WindowLevel? = nil, quiet: Quiet? = nil, season: Season) {
        self.presenceMode = presenceMode
        self.brightness = brightness
        self.maxSunElevation = maxSunElevation
        self.twilight = twilight
        self.quiet = quiet
        self.season = season
    }

    public static let brightnessRange = 1...100

    static func clampedBrightness(_ value: Int) -> Int {
        min(max(value, brightnessRange.lowerBound), brightnessRange.upperBound)
    }

    enum CodingKeys: String, CodingKey { case presenceMode, brightness, maxSunElevation, twilight, quiet, season }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(presenceMode, forKey: .presenceMode)
        try container.encode(brightness, forKey: .brightness)
        try container.encode(maxSunElevation, forKey: .maxSunElevation)
        try container.encode(twilight, forKey: .twilight)
        try container.encode(quiet, forKey: .quiet)
        try container.encode(season, forKey: .season)
    }

    /// The document as the write's `settings` input.
    public var json: JSONValue {
        guard let data = try? JSONEncoder().encode(self), let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { return .null }
        return value
    }
}

/// One seasonal switch and how the season schedules it.
public struct WindowSwitchSetting: Codable, Sendable, Equatable, Identifiable {
    public enum Mode: String, LenientEnum, CaseIterable {
        /// On and off with the window light.
        case window
        /// Its own times (`on`, `off`).
        case times
        /// Not scheduled.
        case off

        public static let fallback = Mode.off
    }

    public var id: String
    public var mode: Mode
    /// `HH:MM`; only for `times`.
    public var on: String?
    public var off: String?

    public init(id: String, mode: Mode, on: String? = nil, off: String? = nil) {
        self.id = id
        self.mode = mode
        self.on = mode == .times ? on : nil
        self.off = mode == .times ? off : nil
    }

    /// The server accepts `times` with two different times, and the other
    /// modes without any.
    public var isValid: Bool {
        mode == .times ? (on != nil && off != nil && on != off) : (on == nil && off == nil)
    }

    enum CodingKeys: String, CodingKey { case id, mode, on, off }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(mode, forKey: .mode)
        try container.encode(on, forKey: .on)
        try container.encode(off, forKey: .off)
    }
}

// MARK: Scene lights and Govee

/// `settings.sceneLights[]`: what one lamp can show in a scene.
public struct SceneLightView: Codable, Sendable, Equatable, Identifiable {
    public struct KelvinRange: Codable, Sendable, Equatable {
        public var min: Int
        public var max: Int

        public init(min: Int, max: Int) {
            self.min = min
            self.max = max
        }
    }

    public var id: LightID
    public var name: String
    /// `nil` until the integration has reported the lamp.
    public var brightness: Bool?
    public var rgb: Bool?
    /// `nil` when unknown or without white tuning.
    public var colorTemperature: KelvinRange?
    /// The lamp takes Govee effects.
    public var goveeEffects: Bool
    /// Its effect catalogue; empty until the Govee bridge has answered.
    public var effects: [String]
    /// Main/ring zones (a mask stays as the panel set it).
    public var zones: Bool

    public init(id: LightID, name: String, brightness: Bool? = true, rgb: Bool? = nil, colorTemperature: KelvinRange? = nil, goveeEffects: Bool = false, effects: [String] = [], zones: Bool = false) {
        self.id = id
        self.name = name
        self.brightness = brightness
        self.rgb = rgb
        self.colorTemperature = colorTemperature
        self.goveeEffects = goveeEffects
        self.effects = effects
        self.zones = zones
    }

    enum CodingKeys: String, CodingKey { case id, name, brightness, rgb, colorTemperature, goveeEffects, effects, zones }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(LightID.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        brightness = try container.decodeIfPresent(Bool.self, forKey: .brightness)
        rgb = try container.decodeIfPresent(Bool.self, forKey: .rgb)
        colorTemperature = try container.decodeIfPresent(KelvinRange.self, forKey: .colorTemperature)
        goveeEffects = try container.decodeIfPresent(Bool.self, forKey: .goveeEffects) ?? false
        effects = try container.decodeIfPresent([String].self, forKey: .effects) ?? []
        zones = try container.decodeIfPresent(Bool.self, forKey: .zones) ?? false
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(name, forKey: .name)
        try container.encode(brightness, forKey: .brightness)
        try container.encode(rgb, forKey: .rgb)
        try container.encode(colorTemperature, forKey: .colorTemperature)
        try container.encode(goveeEffects, forKey: .goveeEffects)
        try container.encode(effects, forKey: .effects)
        try container.encode(zones, forKey: .zones)
    }
}

/// A scene's Govee intent for one lamp: one `effect`, a `rotation` loop the
/// panel made, and/or a `zones` mask. Kept as JSON so the parts this app
/// does not edit survive.
public struct GoveeIntent: Codable, Sendable, Equatable {
    public var fields: [String: JSONValue]

    public init(fields: [String: JSONValue]) { self.fields = fields }

    public init(effect: String) { fields = ["effect": .string(effect)] }

    public init(from decoder: any Decoder) throws {
        fields = try [String: JSONValue](from: decoder)
    }

    public func encode(to encoder: any Encoder) throws {
        try fields.encode(to: encoder)
    }

    /// The one catalogue effect, if the scene runs one.
    public var effect: String? { fields["effect"]?.stringValue }

    /// The effects of a loop the panel made, in order.
    public var rotation: [String] {
        guard case let .array(names)? = fields["rotation"]?["effects"] else { return [] }
        return names.compactMap(\.stringValue)
    }
}
