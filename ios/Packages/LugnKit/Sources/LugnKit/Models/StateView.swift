import Foundation

/// `GET /api/v1/state` and the SSE `snapshot` event: the server's compact
/// room view for paired devices. Field names and nesting follow
/// `docs/api/openapi.v1.yaml` (`StateView`) exactly; fixtures in
/// `ios/Fixtures/api` are the reference.
///
/// Timestamps are epoch milliseconds on the wire and `Date` here. Server enums
/// decode leniently (unknown → fallback) so a newer server cannot blank the app.
public struct StateView: Codable, Sendable, Equatable {
    /// The contract version this app understands.
    public static let supportedAPIVersion = 1

    public var apiVersion: Int
    /// Changes on every server restart. Revisions compare only within one instance.
    public var instanceId: String
    public var revision: Int
    public var generatedAt: Date
    public var presence: PresenceView
    public var session: SessionView
    public var lighting: LightingView
    public var music: MusicView
    /// `null` when routines are not configured.
    public var routines: RoutinesView?
    /// `null` when no sensors are configured.
    public var environment: EnvironmentView?
    public var suggestions: [Suggestion]
    public var computer: [ComputerView]
    public var phone: PhoneView
    public var health: HealthView
    /// Newest first, at most 30.
    public var why: [WhyEntry]
    /// What a phone can change. `nil` from a server (or cache) that predates it.
    public var settings: SettingsView?
    /// The 3D printer job; `nil` when there is nothing to show.
    public var printer: PrinterView?
    /// Each Nest Hub. `nil` from a server (or cache) that predates it.
    public var hubs: [HubView]?
    /// Configured Home Assistant switches (smart plugs). `nil` from a server
    /// (or cache) that predates them; empty without any.
    public var switches: [SwitchView]?
    /// Lamps on Lugn's own firmware. `nil` from a server that predates it.
    public var firmware: [LampFirmwareView]?
    /// The weekly wake. `nil` without a bedtime routine, or from an older server.
    public var wake: WakeView?
    /// Spotify's now playing, queue, recent tracks and playlists. `nil`
    /// without Spotify, or from an older server.
    public var spotify: SpotifyView?
    /// Top-level sections this app does not model yet, kept as JSON so a
    /// screen can tell that a newer server offers them (`hasSection`) and
    /// so a cached copy keeps them. A typed section moves out of here.
    public var unknownSections: [String: JSONValue] = [:]

    /// The SSE event id for this view: `<instanceId>-<revision>`.
    public var eventID: String { "\(instanceId)-\(revision)" }

    /// Whether `other` is at least as new as `self`. A different instance
    /// means the server restarted, so it always wins. Equal revisions count as
    /// newer because routines, environment, suggestions, health and music change
    /// without advancing the engine revision.
    public func isOlder(than other: StateView) -> Bool {
        other.instanceId != instanceId || other.revision >= revision
    }

    /// Whether the server sent a section this app does not model yet, with
    /// a value other than `null`.
    public func hasSection(_ key: String) -> Bool {
        guard let value = unknownSections[key] else { return false }
        return value != .null
    }

    enum CodingKeys: String, CodingKey, CaseIterable {
        case apiVersion, instanceId, revision, generatedAt, presence, session, lighting, music, routines, environment
        case suggestions, computer, phone, health, why, settings, printer, hubs, switches, firmware, wake, spotify
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        apiVersion = try container.decode(Int.self, forKey: .apiVersion)
        instanceId = try container.decode(String.self, forKey: .instanceId)
        revision = try container.decode(Int.self, forKey: .revision)
        generatedAt = try container.decode(Date.self, forKey: .generatedAt)
        presence = try container.decode(PresenceView.self, forKey: .presence)
        session = try container.decode(SessionView.self, forKey: .session)
        lighting = try container.decode(LightingView.self, forKey: .lighting)
        music = try container.decode(MusicView.self, forKey: .music)
        routines = try container.decodeIfPresent(RoutinesView.self, forKey: .routines)
        environment = try container.decodeIfPresent(EnvironmentView.self, forKey: .environment)
        suggestions = try container.decode([Suggestion].self, forKey: .suggestions)
        computer = try container.decode([ComputerView].self, forKey: .computer)
        phone = try container.decode(PhoneView.self, forKey: .phone)
        health = try container.decode(HealthView.self, forKey: .health)
        why = try container.decode([WhyEntry].self, forKey: .why)
        settings = try container.decodeIfPresent(SettingsView.self, forKey: .settings)
        printer = try container.decodeIfPresent(PrinterView.self, forKey: .printer)
        hubs = try container.decodeIfPresent([HubView].self, forKey: .hubs)
        switches = try container.decodeIfPresent(LenientArray<SwitchView>.self, forKey: .switches)?.elements
        firmware = try container.decodeIfPresent(LenientArray<LampFirmwareView>.self, forKey: .firmware)?.elements
        // A wake this app cannot read is left out rather than blanking the room.
        wake = (try? container.decodeIfPresent(WakeView.self, forKey: .wake)) ?? nil
        // Spotify this app cannot read is left out rather than blanking the room.
        spotify = (try? container.decodeIfPresent(SpotifyView.self, forKey: .spotify)) ?? nil
        unknownSections = try SectionKey.unknown(in: decoder, known: CodingKeys.allCases.map(\.rawValue))
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(apiVersion, forKey: .apiVersion)
        try container.encode(instanceId, forKey: .instanceId)
        try container.encode(revision, forKey: .revision)
        try container.encode(generatedAt, forKey: .generatedAt)
        try container.encode(presence, forKey: .presence)
        try container.encode(session, forKey: .session)
        try container.encode(lighting, forKey: .lighting)
        try container.encode(music, forKey: .music)
        try container.encodeIfPresent(routines, forKey: .routines)
        try container.encodeIfPresent(environment, forKey: .environment)
        try container.encode(suggestions, forKey: .suggestions)
        try container.encode(computer, forKey: .computer)
        try container.encode(phone, forKey: .phone)
        try container.encode(health, forKey: .health)
        try container.encode(why, forKey: .why)
        try container.encodeIfPresent(settings, forKey: .settings)
        try container.encodeIfPresent(printer, forKey: .printer)
        try container.encodeIfPresent(hubs, forKey: .hubs)
        try container.encodeIfPresent(switches, forKey: .switches)
        try container.encodeIfPresent(firmware, forKey: .firmware)
        try container.encodeIfPresent(wake, forKey: .wake)
        try container.encodeIfPresent(spotify, forKey: .spotify)
        try SectionKey.encode(unknownSections, to: encoder)
    }
}

/// Any top-level key, for the sections a model does not name.
struct SectionKey: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }

    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }

    /// Every key of the object `decoder` holds that is not in `known`. A
    /// value that is not JSON at all is skipped, never fatal.
    static func unknown(in decoder: any Decoder, known: [String]) throws -> [String: JSONValue] {
        let container = try decoder.container(keyedBy: SectionKey.self)
        let known = Set(known)
        var sections: [String: JSONValue] = [:]
        for key in container.allKeys where !known.contains(key.stringValue) {
            sections[key.stringValue] = try? container.decode(JSONValue.self, forKey: key)
        }
        return sections
    }

    static func encode(_ sections: [String: JSONValue], to encoder: any Encoder) throws {
        guard !sections.isEmpty else { return }
        var container = encoder.container(keyedBy: SectionKey.self)
        for (key, value) in sections {
            try container.encode(value, forKey: SectionKey(stringValue: key))
        }
    }
}

// MARK: Presence and session

/// Room occupancy from the LiDAR sensor: ground truth. `unknown` is neither
/// empty nor occupied.
public enum Occupancy: String, LenientEnum {
    case occupied
    case confirmedEmpty = "confirmed_empty"
    case unknown

    public static let fallback = Occupancy.unknown
}

/// Home Assistant home/away. `unknown` is not away.
public enum HomeStatus: String, LenientEnum {
    case home, away, unknown

    public static let fallback = HomeStatus.unknown
}

public struct PresenceView: Codable, Sendable, Equatable {
    public var state: Occupancy
    /// `nil` when the sensor did not report a count. Never invent one.
    public var personCount: Int?
    /// Exit grace countdown: the sensor reads empty but Lugn waits until `until`.
    public var exitPending: ExitPending?
    public var continuityExpiresAt: Date?
    public var home: HomePresence
}

public struct ExitPending: Codable, Sendable, Equatable {
    public var startedAt: Date
    public var until: Date

    public init(startedAt: Date, until: Date) {
        self.startedAt = startedAt
        self.until = until
    }
}

public struct HomePresence: Codable, Sendable, Equatable {
    public var state: HomeStatus
    public var observedAt: Date?
}

public enum SessionState: String, LenientEnum {
    case active, suspended, ended, none

    public static let fallback = SessionState.none
}

public struct SessionView: Codable, Sendable, Equatable {
    public var state: SessionState
    public var startedAt: Date?
    public var expiresAt: Date?
}

// MARK: Lighting

/// Semantic pictogram. `nil` (user presets) renders as text.
public enum SceneIcon: String, LenientEnum {
    case power, moon, sun
    case deskLamp = "desk-lamp"
    case discoBall = "disco-ball"
    case film
    case unknown

    public static let fallback = SceneIcon.unknown
}

public struct SceneView: Codable, Sendable, Equatable, Identifiable {
    public var id: SceneID
    public var name: String
    public var icon: SceneIcon?
    public var canEdit: Bool
    /// The protected all-off scene (Helt släckt).
    public var allOff: Bool

    public init(id: SceneID, name: String, icon: SceneIcon?, canEdit: Bool, allOff: Bool) {
        self.id = id
        self.name = name
        self.icon = icon
        self.canEdit = canEdit
        self.allOff = allOff
    }
}

public enum Availability: String, LenientEnum {
    case available, degraded, unavailable

    public static let fallback = Availability.unavailable
}

public enum LightProperty: String, LenientEnum {
    case power, brightness, colorTemperature, rgb, unknown

    public static let fallback = LightProperty.unknown
}

/// Light values. `nil` fields are unknown (observed) or unset (intent), never "off".
public struct LightValues: Codable, Sendable, Equatable {
    public var power: Bool?
    /// 0–100.
    public var brightness: Int?
    /// Kelvin.
    public var colorTemperature: Int?
    public var rgb: [Int]?

    public init(power: Bool? = nil, brightness: Int? = nil, colorTemperature: Int? = nil, rgb: [Int]? = nil) {
        self.power = power
        self.brightness = brightness
        self.colorTemperature = colorTemperature
        self.rgb = rgb
    }
}

public struct LightView: Codable, Sendable, Equatable, Identifiable {
    public var id: LightID
    /// Derived from the semantic id by the server ("Desk"); the app may relabel.
    public var name: String
    public var availability: Availability
    public var observed: LightValues
    /// Lugn's remembered effective intent. Kept while the room is empty, so
    /// `matchesIntent` can be false then; that is expected.
    public var intent: LightValues
    public var matchesIntent: Bool?
    /// Properties a human changed by hand; Lugn respects them.
    public var overridden: [LightProperty]
    /// An explicitly selected external effect has control.
    public var externalControl: Bool

    public var isObservedOn: Bool { observed.power == true }
    /// Whether brightness is meaningful for this light.
    public var supportsBrightness: Bool { observed.brightness != nil || (intent.brightness ?? 0) > 0 }
}

public struct LightingView: Codable, Sendable, Equatable {
    public var currentSceneId: SceneID?
    public var sceneRevision: Int
    public var scenes: [SceneView]
    public var lights: [LightView]

    public func scene(_ id: SceneID?) -> SceneView? {
        guard let id else { return nil }
        return scenes.first { $0.id == id }
    }

    /// All reachable lights match Lugn's intent.
    public var isConverged: Bool {
        lights.filter { $0.availability != .unavailable }.allSatisfy { $0.matchesIntent != false }
    }

    public var hasUnavailableLights: Bool { lights.contains { $0.availability == .unavailable } }
}

// MARK: Music

public enum PlayerAvailability: String, LenientEnum {
    case available, unavailable

    public static let fallback = PlayerAvailability.unavailable
}

public enum Playback: String, LenientEnum {
    case playing, paused, idle, off, unknown

    public static let fallback = Playback.unknown
}

public enum MusicPreset: String, LenientEnum {
    case spotifyDJ = "spotify_dj"
    case optical
    case unknown

    public static let fallback = MusicPreset.unknown
}

public enum VolumeController: String, LenientEnum {
    /// The user (manual hold).
    case you
    case lugn
    case unknown

    public static let fallback = VolumeController.unknown
}

public enum VolumeMode: String, LenientEnum {
    case auto, manual, unknown

    public static let fallback = VolumeMode.unknown
}

public struct MusicObservation: Codable, Sendable, Equatable {
    public var playback: Playback
    /// 0–1; `nil` when unknown.
    public var volume: Double?
    public var source: String?
    public var title: String?
    public var artist: String?
    public var album: String?
}

public struct VolumeAuthority: Codable, Sendable, Equatable {
    public var controller: VolumeController
    public var mode: VolumeMode
    public var policyEnabled: Bool
    public var policyActive: Bool
    /// `MusicVolumeActivityReason` code, e.g. `manual_hold`, `active`.
    public var activityReason: String
    public var target: Double?
    public var effectiveTarget: Double?
}

public struct PlaybackPolicy: Codable, Sendable, Equatable {
    /// `MusicPlaybackActivityReason` code, e.g. `quiet_hours`, `awaiting_new_entry`.
    public var activityReason: String
    /// 23:00–06:00 Europe/Stockholm: no automatic start or resume.
    public var quietHours: Bool
    public var manualPause: Bool
    public var entryEligible: Bool
    public var resumeExpiresAt: Date?
}

public struct MusicFade: Codable, Sendable, Equatable {
    public var targetVolume: Double
    /// `active`, `settling` or `completed`.
    public var status: String

    public init(targetVolume: Double, status: String) {
        self.targetVolume = targetVolume
        self.status = status
    }
}

public struct MusicTargetView: Codable, Sendable, Equatable, Identifiable {
    public var id: MusicTargetID
    public var availability: PlayerAvailability
    public var observedAt: Date?
    public var observed: MusicObservation
    public var allowedSources: [String]
    public var presets: [MusicPreset]
    public var volume: VolumeAuthority?
    public var playback: PlaybackPolicy?
    public var fade: MusicFade?

    public var volumePercent: Int? { observed.volume.map { Int(($0 * 100).rounded()) } }
}

public struct MusicView: Codable, Sendable, Equatable {
    public var targets: [MusicTargetView]

    public var primary: MusicTargetView? { targets.first }
}

// MARK: Routines

public enum RoutineKind: String, LenientEnum {
    case goodNight = "good_night"
    case goodMorning = "good_morning"
    case custom

    public static let fallback = RoutineKind.custom
}

public struct RoutineRun: Codable, Sendable, Equatable {
    public var routineId: RoutineID
    public var name: String
    public var kind: RoutineKind
    public var at: Date
}

public struct RunningRoutine: Codable, Sendable, Equatable {
    public var routineId: RoutineID
    public var runId: String
    public var startedAt: Date

    public init(routineId: RoutineID, runId: String, startedAt: Date) {
        self.routineId = routineId
        self.runId = runId
        self.startedAt = startedAt
    }
}

public enum WakeMode: String, LenientEnum {
    /// Gentle light transition at the wake time.
    case auto
    /// Show the God morgon button; no device changes.
    case button
    case unknown

    public static let fallback = WakeMode.unknown
}

public struct WakePlan: Codable, Sendable, Equatable {
    /// When the light transition starts.
    public var at: Date
    /// "HH:mm", Europe/Stockholm.
    public var time: String
    public var mode: WakeMode
    public var music: Bool
}

/// God morgon is offered as a button until `until`.
public struct BedtimeReady: Codable, Sendable, Equatable {
    public var until: Date
    public var music: Bool

    public init(until: Date, music: Bool) {
        self.until = until
        self.music = music
    }
}

public struct BedtimeView: Codable, Sendable, Equatable {
    public var nightAvailable: Bool
    public var morningAvailable: Bool
    public var musicAvailable: Bool
    public var plan: WakePlan?
    public var ready: BedtimeReady?
}

public struct RoutinesView: Codable, Sendable, Equatable {
    /// Routine document generation; bedtime commands send it as `expectedGeneration`.
    public var generation: String?
    public var next: [RoutineRun]
    public var running: [RunningRoutine]
    public var bedtime: BedtimeView?
}

// MARK: Environment

public struct SensorReading: Codable, Sendable, Equatable {
    /// `nil` when the sensor is unavailable.
    public var value: Double?
    public var unit: String
    public var observedAt: Date?

    /// Readings older than this are shown as stale.
    public static let staleAfter: TimeInterval = 30 * 60

    public func isStale(at now: Date) -> Bool {
        guard let observedAt else { return true }
        return now.timeIntervalSince(observedAt) > Self.staleAfter
    }

    /// The value if present and fresh.
    public func freshValue(at now: Date) -> Double? {
        isStale(at: now) ? nil : value
    }
}

/// Display grading of air quality (guidance, not automation policy).
public enum AirLevel: Sendable, Equatable {
    case good, elevated, poor
}

public struct EnvironmentView: Codable, Sendable, Equatable {
    public var temperature: SensorReading
    public var humidity: SensorReading
    public var co2: SensorReading
    public var pm25: SensorReading

    /// CO₂ ppm: < 1000 good, < 1400 elevated, otherwise poor.
    public static func co2Level(_ ppm: Double) -> AirLevel {
        switch ppm {
        case ..<1000: .good
        case ..<1400: .elevated
        default: .poor
        }
    }

    /// PM2.5 µg/m³: < 15 good, < 35 elevated, otherwise poor.
    public static func pm25Level(_ value: Double) -> AirLevel {
        switch value {
        case ..<15: .good
        case ..<35: .elevated
        default: .poor
        }
    }

    /// The worst fresh air reading, or `nil` when nothing fresh is reported.
    public func airLevel(at now: Date) -> AirLevel? {
        var levels: [AirLevel] = []
        if let co2 = co2.freshValue(at: now) { levels.append(Self.co2Level(co2)) }
        if let pm25 = pm25.freshValue(at: now) { levels.append(Self.pm25Level(pm25)) }
        if levels.contains(.poor) { return .poor }
        if levels.contains(.elevated) { return .elevated }
        return levels.isEmpty ? nil : .good
    }
}

// MARK: Suggestions, computer, health

public enum SuggestionKind: String, LenientEnum {
    case scene, optical, unknown

    public static let fallback = SuggestionKind.unknown
}

/// A computer-context suggestion. Nothing is applied without a command.
public struct Suggestion: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var kind: SuggestionKind
    public var title: String
    public var reason: String
    public var sceneId: SceneID?
    public var createdAt: Date
    public var expiresAt: Date
}

public enum ComputerAvailability: String, LenientEnum {
    case online, offline, unknown

    public static let fallback = ComputerAvailability.unknown
}

public enum Freshness: String, LenientEnum {
    case fresh, stale, unknown

    public static let fallback = Freshness.unknown
}

public enum ComputerActivity: String, LenientEnum {
    case gaming, video, music, desktop, idle, unknown

    public static let fallback = ComputerActivity.unknown
}

public struct ComputerView: Codable, Sendable, Equatable {
    public var deviceId: String
    public var availability: ComputerAvailability
    public var freshness: Freshness
    public var activity: ComputerActivity
    public var locked: Bool?
    public var idle: Bool?
    public var fullscreen: Bool?
    public var observedAt: Date?
}

public enum HealthStatus: String, LenientEnum {
    case ok, degraded

    public static let fallback = HealthStatus.degraded
}

public struct HealthView: Codable, Sendable, Equatable {
    public var status: HealthStatus
    /// Integration name → status string (e.g. `home_assistant: connected`).
    public var integrations: [String: String]
}

// MARK: Why

public enum WhyDomain: String, LenientEnum {
    case presence, lighting, music, home, system, other

    public static let fallback = WhyDomain.other
}

public enum WhyOutcome: String, LenientEnum {
    case acted, skipped, observed, failed, unknown

    public static let fallback = WhyOutcome.unknown
}

/// One plain-Swedish explanation of what Lugn did or deliberately did not do.
public struct WhyEntry: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var at: Date
    public var domain: WhyDomain
    public var outcome: WhyOutcome
    /// Server-written Swedish text, e.g. "Släckte: rummet är tomt".
    public var text: String
    /// "Närvarosensor", "Telefon", "Hub", … or nil.
    public var trigger: String?
    public var conditions: [String]
}

// MARK: Coding

extension JSONDecoder {
    /// Decoder for Lugn payloads: epoch-millisecond dates.
    public static func lugn() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        return decoder
    }
}

extension JSONEncoder {
    public static func lugn() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return encoder
    }
}
