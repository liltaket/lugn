import Foundation

// The `settings`, `printer` and `hubs` sections of `StateView`, and the
// `POST /api/v1/settings` envelope. They were added after the first v1
// release, so a state without them (an older server or an older cache file)
// still decodes: the sections are optional on `StateView`.

/// What a phone can change, with the values and generations a write needs.
public struct SettingsView: Codable, Sendable, Equatable {
    /// Bounded room settings, drawn generically from `label`, `kind` and `choices`.
    public var quick: [QuickSetting]
    /// `nil` without a managed computer display.
    public var display: DisplaySettingsView?
    /// `nil` without a speaker.
    public var musicVolume: MusicVolumeSettingsView?
    /// Every editable scene (not `scene.all_off`).
    public var scenes: [SceneSettings]
    /// The window light; `nil` without one, or from an older server.
    public var window: WindowSettingsView?
    /// What each lamp can show in a scene, for the scene editor. Empty from
    /// an older server.
    public var sceneLights: [SceneLightView]

    public init(quick: [QuickSetting] = [], display: DisplaySettingsView? = nil, musicVolume: MusicVolumeSettingsView? = nil, scenes: [SceneSettings] = [], window: WindowSettingsView? = nil, sceneLights: [SceneLightView] = []) {
        self.quick = quick
        self.display = display
        self.musicVolume = musicVolume
        self.scenes = scenes
        self.window = window
        self.sceneLights = sceneLights
    }

    public func quick(_ id: String) -> QuickSetting? { quick.first { $0.id == id } }
    public func scene(_ id: SceneID?) -> SceneSettings? { scenes.first { $0.sceneId == id } }
    public func display(for deviceId: String) -> DisplayComputerSettings? { display?.computers.first { $0.deviceId == deviceId } }
    public func sceneLight(_ id: LightID) -> SceneLightView? { sceneLights.first { $0.id == id } }

    /// Replaces the parts a settings answer carries.
    public func merging(_ result: SettingResult) -> SettingsView {
        var next = self
        if let quick = result.quick { next.quick = quick }
        if let display = result.display { next.display = display }
        if let musicVolume = result.musicVolume { next.musicVolume = musicVolume }
        if let scenes = result.scenes { next.scenes = scenes }
        if let window = result.window { next.window = window }
        if let sceneLights = result.sceneLights { next.sceneLights = sceneLights }
        return next
    }

    enum CodingKeys: String, CodingKey { case quick, display, musicVolume, scenes, window, sceneLights }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        quick = try container.decodeIfPresent(LenientArray<QuickSetting>.self, forKey: .quick)?.elements ?? []
        // A malformed document hides that setting instead of the whole room.
        display = (try? container.decodeIfPresent(DisplaySettingsView.self, forKey: .display)) ?? nil
        musicVolume = (try? container.decodeIfPresent(MusicVolumeSettingsView.self, forKey: .musicVolume)) ?? nil
        scenes = try container.decodeIfPresent(LenientArray<SceneSettings>.self, forKey: .scenes)?.elements ?? []
        window = (try? container.decodeIfPresent(WindowSettingsView.self, forKey: .window)) ?? nil
        sceneLights = try container.decodeIfPresent(LenientArray<SceneLightView>.self, forKey: .sceneLights)?.elements ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(quick, forKey: .quick)
        try container.encode(display, forKey: .display)
        try container.encode(musicVolume, forKey: .musicVolume)
        try container.encode(scenes, forKey: .scenes)
        try container.encode(window, forKey: .window)
        try container.encode(sceneLights, forKey: .sceneLights)
    }
}

// MARK: Quick settings

/// One bounded room setting. Only listed ids exist; newer servers add ids
/// and maybe kinds, so `value` and choice values stay untyped JSON.
public struct QuickSetting: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, LenientEnum {
        case choice, toggle, unknown

        public static let fallback = Kind.unknown
    }

    public struct Choice: Codable, Sendable, Equatable, Hashable {
        public var value: JSONValue
        public var label: String

        public init(value: JSONValue, label: String) {
            self.value = value
            self.label = label
        }
    }

    public var id: String
    /// Server-written Swedish label, shown verbatim.
    public var label: String
    public var kind: Kind
    public var value: JSONValue
    /// Only for `choice`.
    public var choices: [Choice]?

    public init(id: String, label: String, kind: Kind, value: JSONValue, choices: [Choice]? = nil) {
        self.id = id
        self.label = label
        self.kind = kind
        self.value = value
        self.choices = choices
    }

    /// The selected choice, if the value is one of them.
    public var selectedChoice: Choice? { choices?.first { $0.value == value } }

    /// Whether `value` is something this setting accepts.
    public func allows(_ value: JSONValue) -> Bool {
        switch kind {
        case .toggle: value.boolValue != nil
        case .choice: choices?.contains { $0.value == value } ?? false
        case .unknown: false
        }
    }
}

// MARK: Display power

/// `settings.display`: one generation for every managed computer display.
public struct DisplaySettingsView: Codable, Sendable, Equatable {
    public var generation: String
    public var computers: [DisplayComputerSettings]

    public init(generation: String, computers: [DisplayComputerSettings]) {
        self.generation = generation
        self.computers = computers
    }
}

public struct DisplayComputerSettings: Codable, Sendable, Equatable, Identifiable {
    public var deviceId: String
    public var settings: DisplayPowerSettings
    /// The configured defaults (what a reset returns to).
    public var defaults: DisplayPowerSettings
    public var customized: Bool

    public var id: String { deviceId }

    public init(deviceId: String, settings: DisplayPowerSettings, defaults: DisplayPowerSettings, customized: Bool) {
        self.deviceId = deviceId
        self.settings = settings
        self.defaults = defaults
        self.customized = customized
    }
}

/// A computer's display-power document. Writes send the whole object, so it
/// keeps every field it was read with, including ones this app does not know.
public struct DisplayPowerSettings: Codable, Sendable, Equatable {
    public var fields: [String: JSONValue]

    public init(fields: [String: JSONValue]) { self.fields = fields }

    public init(from decoder: any Decoder) throws {
        fields = try [String: JSONValue](from: decoder)
    }

    public func encode(to encoder: any Encoder) throws {
        try fields.encode(to: encoder)
    }

    /// Lugn turns this display off when the room empties.
    public var enabled: Bool {
        get { fields["enabled"]?.boolValue ?? false }
        set { fields["enabled"] = .bool(newValue) }
    }

    /// Delay after the room empties.
    public var offAfterEmptyMs: Int? {
        get { fields["offAfterEmptyMs"]?.numberValue.map { Int($0) } }
        set { fields["offAfterEmptyMs"] = newValue.map { .number(Double($0)) } ?? .null }
    }

    /// Turn the display on when someone comes in.
    public var wakeOnEntry: Bool {
        get { fields["wakeOnEntry"]?.boolValue ?? false }
        set { fields["wakeOnEntry"] = .bool(newValue) }
    }

    /// Keep it off while nobody is home.
    public var ensureOffWhenAway: Bool {
        get { fields["ensureOffWhenAway"]?.boolValue ?? false }
        set { fields["ensureOffWhenAway"] = .bool(newValue) }
    }
}

// MARK: Music volume

/// `settings.musicVolume`: the automatic volume document.
public struct MusicVolumeSettingsView: Codable, Sendable, Equatable {
    /// `false`: Lugn cannot save this setting right now.
    public var editable: Bool
    public var settings: MusicVolumeSettings

    public init(editable: Bool, settings: MusicVolumeSettings) {
        self.editable = editable
        self.settings = settings
    }
}

/// The whole volume document (base volumes, daily curve, offsets). A write
/// sends it back with the copy it replaces, so it keeps unknown fields.
public struct MusicVolumeSettings: Codable, Sendable, Equatable {
    public var fields: [String: JSONValue]

    public init(fields: [String: JSONValue]) { self.fields = fields }

    public init(from decoder: any Decoder) throws {
        fields = try [String: JSONValue](from: decoder)
    }

    public func encode(to encoder: any Encoder) throws {
        try fields.encode(to: encoder)
    }

    /// The automatic volume switch.
    public var enabled: Bool {
        get { fields["enabled"]?.boolValue ?? false }
        set { fields["enabled"] = .bool(newValue) }
    }

    /// The Auto base for a player without its own entry (docs/MUSIC.md).
    public static let defaultBaseVolume = 0.3

    /// A player's Auto base volume, 0–1.
    public func baseVolume(for target: MusicTargetID) -> Double {
        fields["autoBaseVolumes"]?[target.rawValue]?.numberValue ?? Self.defaultBaseVolume
    }

    public mutating func setBaseVolume(_ volume: Double, for target: MusicTargetID) {
        var bases: [String: JSONValue] = if case let .object(object)? = fields["autoBaseVolumes"] { object } else { [:] }
        bases[target.rawValue] = .number(Self.clamped(volume))
        fields["autoBaseVolumes"] = .object(bases)
    }

    /// Added to the target while more than one person is in the room (−1…0).
    public var personOffset: Double? {
        get { fields["personOffset"]?.numberValue }
        set { fields["personOffset"] = newValue.map { .number(min(max($0, -1), 0)) } ?? .null }
    }

    /// The lowest volume Auto chooses, 0–1.
    public var minimum: Double? {
        get { fields["minimum"]?.numberValue }
        set { fields["minimum"] = newValue.map { .number(Self.clamped($0)) } ?? .null }
    }

    /// The highest volume Auto chooses, 0–1.
    public var maximum: Double? {
        get { fields["maximum"]?.numberValue }
        set { fields["maximum"] = newValue.map { .number(Self.clamped($0)) } ?? .null }
    }

    private static func clamped(_ value: Double) -> Double { min(max(value, 0), 1) }
}

// MARK: Scenes

/// One editable scene: its name, lamp values and Govee effects. What drives
/// a dynamic scene stays as it is.
public struct SceneSettings: Codable, Sendable, Equatable, Identifiable {
    public var sceneId: SceneID
    public var name: String
    /// Opaque; a write sends it as `expectedGeneration`.
    public var generation: String
    /// Lamp id → values. A lamp left out is not set by the scene.
    public var lighting: [String: LightValues]
    /// The scene also drives Govee effects.
    public var effects: Bool
    /// Dynamisk: follows live context from these values.
    public var dynamic: Bool
    /// Lamp id → Govee intent. Empty from an older server.
    public var govee: [String: GoveeIntent]
    /// A user scene that `settings.sceneDelete` may remove.
    public var deletable: Bool

    public var id: SceneID { sceneId }

    public init(sceneId: SceneID, name: String, generation: String, lighting: [String: LightValues], effects: Bool = false, dynamic: Bool = false, govee: [String: GoveeIntent] = [:], deletable: Bool = false) {
        self.sceneId = sceneId
        self.name = name
        self.generation = generation
        self.lighting = lighting
        self.effects = effects
        self.dynamic = dynamic
        self.govee = govee
        self.deletable = deletable
    }

    public func values(for light: LightID) -> LightValues? { lighting[light.rawValue] }
    public func govee(for light: LightID) -> GoveeIntent? { govee[light.rawValue] }

    enum CodingKeys: String, CodingKey { case sceneId, name, generation, lighting, effects, dynamic, govee, deletable }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sceneId = try container.decode(SceneID.self, forKey: .sceneId)
        name = try container.decode(String.self, forKey: .name)
        generation = try container.decode(String.self, forKey: .generation)
        lighting = try container.decode([String: LightValues].self, forKey: .lighting)
        effects = try container.decodeIfPresent(Bool.self, forKey: .effects) ?? false
        dynamic = try container.decodeIfPresent(Bool.self, forKey: .dynamic) ?? false
        govee = try container.decodeIfPresent([String: GoveeIntent].self, forKey: .govee) ?? [:]
        deletable = try container.decodeIfPresent(Bool.self, forKey: .deletable) ?? false
    }
}

// MARK: Printer and Hubs

public enum PrinterStatus: String, LenientEnum {
    case preparing, printing, paused, finished, failed, idle, offline, unknown

    public static let fallback = PrinterStatus.unknown
}

public struct Temperature: Codable, Sendable, Equatable {
    public var current: Double
    public var target: Double?
}

/// The 3D printer job as the Hubs show it. Read-only.
public struct PrinterView: Codable, Sendable, Equatable {
    public var name: String
    public var status: PrinterStatus
    public var stage: String?
    /// 0–100.
    public var progress: Double?
    public var remainingMinutes: Double?
    public var endsAt: Date?
    public var layer: Int?
    public var totalLayers: Int?
    /// The job's name.
    public var task: String?
    public var nozzle: Temperature?
    public var bed: Temperature?
    public var statusSince: Date?
    /// Chamber light.
    public var light: Bool?
    public var observedAt: Date?

    /// A job is under way (the progress bar means something).
    public var isActive: Bool { status == .preparing || status == .printing || status == .paused }
}

public enum HubRole: String, LenientEnum {
    case bed, desk, unknown

    public static let fallback = HubRole.unknown
}

public enum HubState: String, LenientEnum {
    /// Fetched room state in the last 12 s.
    case live
    case starting, managed, yielding, offline, error, unknown

    public static let fallback = HubState.unknown
}

/// One Nest Hub and its Cast state. Read-only.
public struct HubView: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var role: HubRole
    public var state: HubState
    /// Server-written Swedish explanation.
    public var message: String
}

// MARK: POST /api/v1/settings

/// `POST /api/v1/settings` body: the command envelope.
public typealias SettingRequest = CommandRequest

/// The changed part of the `settings` section, as it is after the write.
public struct SettingResult: Codable, Sendable, Equatable {
    public var quick: [QuickSetting]?
    /// `.some(nil)`: present and null (the last managed display went away).
    public var display: DisplaySettingsView??
    public var musicVolume: MusicVolumeSettingsView??
    public var scenes: [SceneSettings]?
    /// `.some(nil)`: present and null (no window light any more).
    public var window: WindowSettingsView??
    public var sceneLights: [SceneLightView]?

    public init(quick: [QuickSetting]? = nil, display: DisplaySettingsView?? = nil, musicVolume: MusicVolumeSettingsView?? = nil, scenes: [SceneSettings]? = nil, window: WindowSettingsView?? = nil, sceneLights: [SceneLightView]? = nil) {
        self.quick = quick
        self.display = display
        self.musicVolume = musicVolume
        self.scenes = scenes
        self.window = window
        self.sceneLights = sceneLights
    }

    enum CodingKeys: String, CodingKey { case quick, display, musicVolume, scenes, window, sceneLights }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        quick = try container.decodeIfPresent(LenientArray<QuickSetting>.self, forKey: .quick)?.elements
        if container.contains(.display) {
            display = .some(try container.decode(DisplaySettingsView?.self, forKey: .display))
        }
        if container.contains(.musicVolume) {
            musicVolume = .some(try container.decode(MusicVolumeSettingsView?.self, forKey: .musicVolume))
        }
        scenes = try container.decodeIfPresent(LenientArray<SceneSettings>.self, forKey: .scenes)?.elements
        if container.contains(.window) {
            window = .some(try container.decode(WindowSettingsView?.self, forKey: .window))
        }
        sceneLights = try container.decodeIfPresent(LenientArray<SceneLightView>.self, forKey: .sceneLights)?.elements
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(quick, forKey: .quick)
        if let display { try container.encode(display, forKey: .display) }
        if let musicVolume { try container.encode(musicVolume, forKey: .musicVolume) }
        try container.encodeIfPresent(scenes, forKey: .scenes)
        if let window { try container.encode(window, forKey: .window) }
        try container.encodeIfPresent(sceneLights, forKey: .sceneLights)
    }
}

/// `POST /api/v1/settings` answer.
public struct SettingResponse: Codable, Sendable, Equatable {
    public var requestId: CommandID
    public var command: String
    /// Always `accepted`: the setting is saved and in effect.
    public var status: String
    /// `true` when this answers a retried `requestId` (nothing was saved twice).
    public var replayed: Bool
    public var result: SettingResult
    public var revision: Int
    /// `settings.sceneCreate` only: the new scene's id.
    public var createdSceneId: SceneID?
    /// The wake writes only: the `wake` section after the write.
    public var wake: WakeView?
    /// `settings.lampMode` only: the `firmware` section after the write.
    public var firmware: [LampFirmwareView]?

    public init(requestId: CommandID, command: String, status: String, replayed: Bool, result: SettingResult, revision: Int, createdSceneId: SceneID? = nil, wake: WakeView? = nil, firmware: [LampFirmwareView]? = nil) {
        self.requestId = requestId
        self.command = command
        self.status = status
        self.replayed = replayed
        self.result = result
        self.revision = revision
        self.createdSceneId = createdSceneId
        self.wake = wake
        self.firmware = firmware
    }
}

/// A settings write. Every one names what it was based on; the server
/// answers `409` when that changed in the meantime.
public enum SettingChange: Sendable, Equatable {
    case quick(id: String, value: JSONValue)
    /// `settings: nil` resets the computer to its defaults.
    case display(deviceId: String, settings: DisplayPowerSettings?, expectedGeneration: String)
    case musicVolume(settings: MusicVolumeSettings, expected: MusicVolumeSettings)
    /// Replaces the scene's lamp values. `name: nil` keeps the name;
    /// `govee` maps a lamp to an effect name, or to `nil` to clear its
    /// effect; lamps left out keep their Govee intent.
    case scene(SceneID, name: String? = nil, lighting: [String: LightValues], govee: [String: String?]? = nil, expectedGeneration: String)
    /// A new user scene, blank or copied from `copyFrom` (whose lamp values
    /// `lighting` then replaces). The answer names it (`createdSceneId`).
    case sceneCreate(name: String, lighting: [String: LightValues]? = nil, govee: [String: String?]? = nil, copyFrom: SceneID? = nil)
    /// Removes a user scene (`deletable`).
    case sceneDelete(SceneID, expectedGeneration: String)
    /// The whole window document; `settings: nil` returns to the configuration.
    case window(settings: WindowSettings?, expectedGeneration: String)
    /// The whole wake settings (`settings.wake`), through the bedtime route the Hubs use.
    case wake(settings: WakeSettings, expectedGeneration: String)
    /// Skips `date`, or the next wake when `nil` (`settings.wakeSkip`).
    case wakeSkip(date: String?, expectedGeneration: String)
    /// Brings a skipped date back (`settings.wakeUnskip`).
    case wakeUnskip(date: String, expectedGeneration: String)
    /// A lamp's looks (`settings.lampMode`): only the fields set change.
    case lampMode(light: LightID, change: LampModeChange)

    public var slot: SettingSlot {
        switch self {
        case let .quick(id, _): .quick(id)
        case let .display(deviceId, _, _): .display(deviceId)
        case .musicVolume: .musicVolume
        case let .scene(id, _, _, _, _): .scene(id)
        case .sceneCreate: .sceneCreate
        case let .sceneDelete(id, _): .sceneDelete(id)
        case .window: .window
        case .wake: .wake
        case .wakeSkip, .wakeUnskip: .wakeSkip
        case let .lampMode(light, _): .lampMode(light)
        }
    }

    /// The contract's `command` name and `input` object.
    public var wire: (command: String, input: JSONValue) {
        switch self {
        case let .quick(id, value):
            return ("settings.quick", ["id": .string(id), "value": value])
        case let .display(deviceId, settings, generation):
            return ("settings.display", [
                "deviceId": .string(deviceId),
                "settings": settings.map { .object($0.fields) } ?? .null,
                "expectedGeneration": .string(generation),
            ])
        case let .musicVolume(settings, expected):
            return ("settings.musicVolume", ["settings": .object(settings.fields), "expectedSettings": .object(expected.fields)])
        case let .scene(id, name, lighting, govee, generation):
            var input: [String: JSONValue] = [
                "sceneId": .string(id.rawValue),
                "lighting": Self.lamps(lighting),
                "expectedGeneration": .string(generation),
            ]
            if let name { input["name"] = .string(name) }
            if let govee { input["govee"] = Self.effects(govee) }
            return ("settings.scene", .object(input))
        case let .sceneCreate(name, lighting, govee, copyFrom):
            var input: [String: JSONValue] = ["name": .string(name)]
            if let lighting { input["lighting"] = Self.lamps(lighting) }
            if let govee { input["govee"] = Self.effects(govee) }
            if let copyFrom { input["copyFromSceneId"] = .string(copyFrom.rawValue) }
            return ("settings.sceneCreate", .object(input))
        case let .sceneDelete(id, generation):
            return ("settings.sceneDelete", ["sceneId": .string(id.rawValue), "expectedGeneration": .string(generation)])
        case let .window(settings, generation):
            return ("settings.window", ["settings": settings?.json ?? .null, "expectedGeneration": .string(generation)])
        case let .wake(settings, generation):
            return ("settings.wake", ["settings": settings.json, "expectedGeneration": .string(generation)])
        case let .wakeSkip(date, generation):
            var input: [String: JSONValue] = ["expectedGeneration": .string(generation)]
            if let date { input["date"] = .string(date) }
            return ("settings.wakeSkip", .object(input))
        case let .wakeUnskip(date, generation):
            return ("settings.wakeUnskip", ["date": .string(date), "expectedGeneration": .string(generation)])
        case let .lampMode(light, change):
            var input = change.json
            input["lightId"] = .string(light.rawValue)
            return ("settings.lampMode", .object(input))
        }
    }

    private static func lamps(_ lighting: [String: LightValues]) -> JSONValue {
        var lamps: [String: JSONValue] = [:]
        for (light, values) in lighting { lamps[light] = values.json }
        return .object(lamps)
    }

    private static func effects(_ govee: [String: String?]) -> JSONValue {
        var lamps: [String: JSONValue] = [:]
        for (light, effect) in govee { lamps[light] = effect.map { ["effect": .string($0)] } ?? .null }
        return .object(lamps)
    }
}

public enum SettingSlot: Sendable, Hashable {
    case quick(String)
    case display(String)
    case musicVolume
    case scene(SceneID)
    case sceneCreate
    case sceneDelete(SceneID)
    case window
    /// `settings.wake`.
    case wake
    /// `settings.wakeSkip` and `settings.wakeUnskip`: one at a time.
    case wakeSkip
    /// `settings.lampMode`: one lamp's looks.
    case lampMode(LightID)
}

extension LightValues {
    /// Only the set fields, as the contract's lamp-value object.
    var json: JSONValue {
        var object: [String: JSONValue] = [:]
        if let power { object["power"] = .bool(power) }
        if let brightness { object["brightness"] = .number(Double(brightness)) }
        if let colorTemperature { object["colorTemperature"] = .number(Double(colorTemperature)) }
        if let rgb { object["rgb"] = .array(rgb.map { .number(Double($0)) }) }
        return .object(object)
    }
}

extension TransportError {
    /// `409 <setting>_changed` / `scene_changed`: someone changed it in the
    /// meantime. Reload and let the user try again.
    public var isSettingConflict: Bool {
        guard case let .rejected(409, code) = self, let code else { return false }
        return code.hasSuffix("_changed")
    }

    /// `403 insufficient_scope`: the token cannot do this (paired before the scope existed).
    public var isInsufficientScope: Bool {
        if case .forbidden(code: "insufficient_scope") = self { return true }
        return false
    }
}

/// Decodes an array and skips elements that do not decode, so one strange
/// item from a newer server cannot drop the whole section.
struct LenientArray<Element: Decodable>: Decodable {
    var elements: [Element]

    init(from decoder: any Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var elements: [Element] = []
        while !container.isAtEnd {
            if let element = try? container.decode(Element.self) {
                elements.append(element)
            } else {
                _ = try? container.decode(JSONValue.self)
            }
        }
        self.elements = elements
    }
}
