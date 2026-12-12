import Foundation

/// SSE `patch` event: listed sections replace the current ones wholesale;
/// unlisted sections are unchanged. No field-level diffs.
public struct StatePatch: Codable, Sendable, Equatable {
    public var instanceId: String
    public var revision: Int
    public var generatedAt: Date
    public var sections: Sections

    public var eventID: String { "\(instanceId)-\(revision)" }

    /// Each field is `nil` when the section is absent. `routines` and
    /// `environment` are nullable in `StateView`, so for them `.some(nil)`
    /// means "present and null".
    public struct Sections: Codable, Sendable, Equatable {
        public var presence: PresenceView?
        public var session: SessionView?
        public var lighting: LightingView?
        public var music: MusicView?
        public var routines: RoutinesView??
        public var environment: EnvironmentView??
        public var suggestions: [Suggestion]?
        public var computer: [ComputerView]?
        public var phone: PhoneView?
        public var health: HealthView?
        public var why: [WhyEntry]?
        public var settings: SettingsView?
        /// `.some(nil)`: present and null (no printer job to show).
        public var printer: PrinterView??
        public var hubs: [HubView]?
        public var switches: [SwitchView]?
        public var firmware: [LampFirmwareView]?
        /// `.some(nil)`: present and null (no bedtime routine).
        public var wake: WakeView??
        /// `.some(nil)`: present and null (no Spotify).
        public var spotify: SpotifyView??
        /// Sections this app does not model yet; see `StateView.unknownSections`.
        public var unknown: [String: JSONValue] = [:]

        enum CodingKeys: String, CodingKey, CaseIterable {
            case presence, session, lighting, music, routines, environment, suggestions, computer, phone, health, why, settings, printer, hubs, switches, firmware, wake, spotify
        }

        public init() {}

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            presence = try container.decodeIfPresent(PresenceView.self, forKey: .presence)
            session = try container.decodeIfPresent(SessionView.self, forKey: .session)
            lighting = try container.decodeIfPresent(LightingView.self, forKey: .lighting)
            music = try container.decodeIfPresent(MusicView.self, forKey: .music)
            if container.contains(.routines) {
                routines = .some(try container.decode(RoutinesView?.self, forKey: .routines))
            }
            if container.contains(.environment) {
                environment = .some(try container.decode(EnvironmentView?.self, forKey: .environment))
            }
            suggestions = try container.decodeIfPresent([Suggestion].self, forKey: .suggestions)
            computer = try container.decodeIfPresent([ComputerView].self, forKey: .computer)
            phone = try container.decodeIfPresent(PhoneView.self, forKey: .phone)
            health = try container.decodeIfPresent(HealthView.self, forKey: .health)
            why = try container.decodeIfPresent([WhyEntry].self, forKey: .why)
            settings = try container.decodeIfPresent(SettingsView.self, forKey: .settings)
            if container.contains(.printer) {
                printer = .some(try container.decode(PrinterView?.self, forKey: .printer))
            }
            hubs = try container.decodeIfPresent([HubView].self, forKey: .hubs)
            switches = try container.decodeIfPresent(LenientArray<SwitchView>.self, forKey: .switches)?.elements
            firmware = try container.decodeIfPresent(LenientArray<LampFirmwareView>.self, forKey: .firmware)?.elements
            if container.contains(.wake) {
                wake = .some((try? container.decode(WakeView?.self, forKey: .wake)) ?? nil)
            }
            if container.contains(.spotify) {
                spotify = .some((try? container.decode(SpotifyView?.self, forKey: .spotify)) ?? nil)
            }
            unknown = try SectionKey.unknown(in: decoder, known: CodingKeys.allCases.map(\.rawValue))
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encodeIfPresent(presence, forKey: .presence)
            try container.encodeIfPresent(session, forKey: .session)
            try container.encodeIfPresent(lighting, forKey: .lighting)
            try container.encodeIfPresent(music, forKey: .music)
            if let routines { try container.encode(routines, forKey: .routines) }
            if let environment { try container.encode(environment, forKey: .environment) }
            try container.encodeIfPresent(suggestions, forKey: .suggestions)
            try container.encodeIfPresent(computer, forKey: .computer)
            try container.encodeIfPresent(phone, forKey: .phone)
            try container.encodeIfPresent(health, forKey: .health)
            try container.encodeIfPresent(why, forKey: .why)
            try container.encodeIfPresent(settings, forKey: .settings)
            if let printer { try container.encode(printer, forKey: .printer) }
            try container.encodeIfPresent(hubs, forKey: .hubs)
            try container.encodeIfPresent(switches, forKey: .switches)
            try container.encodeIfPresent(firmware, forKey: .firmware)
            if let wake { try container.encode(wake, forKey: .wake) }
            if let spotify { try container.encode(spotify, forKey: .spotify) }
            try SectionKey.encode(unknown, to: encoder)
        }

        /// Names of the sections present, for diagnostics.
        public var names: [String] {
            var names: [String] = []
            if presence != nil { names.append("presence") }
            if session != nil { names.append("session") }
            if lighting != nil { names.append("lighting") }
            if music != nil { names.append("music") }
            if routines != nil { names.append("routines") }
            if environment != nil { names.append("environment") }
            if suggestions != nil { names.append("suggestions") }
            if computer != nil { names.append("computer") }
            if phone != nil { names.append("phone") }
            if health != nil { names.append("health") }
            if why != nil { names.append("why") }
            if settings != nil { names.append("settings") }
            if printer != nil { names.append("printer") }
            if hubs != nil { names.append("hubs") }
            if switches != nil { names.append("switches") }
            if firmware != nil { names.append("firmware") }
            if wake != nil { names.append("wake") }
            if spotify != nil { names.append("spotify") }
            names += unknown.keys.sorted()
            return names
        }
    }
}

extension StateView {
    /// Applies a patch from the same instance. Returns `nil` when the patch
    /// belongs to another instance (the caller must fetch a fresh snapshot).
    public func applying(_ patch: StatePatch) -> StateView? {
        guard patch.instanceId == instanceId else { return nil }
        var next = self
        next.revision = max(revision, patch.revision)
        next.generatedAt = patch.generatedAt
        let sections = patch.sections
        if let value = sections.presence { next.presence = value }
        if let value = sections.session { next.session = value }
        if let value = sections.lighting { next.lighting = value }
        if let value = sections.music { next.music = value }
        if let value = sections.routines { next.routines = value }
        if let value = sections.environment { next.environment = value }
        if let value = sections.suggestions { next.suggestions = value }
        if let value = sections.computer { next.computer = value }
        if let value = sections.phone { next.phone = value }
        if let value = sections.health { next.health = value }
        if let value = sections.why { next.why = value }
        if let value = sections.settings { next.settings = value }
        if let value = sections.printer { next.printer = value }
        if let value = sections.hubs { next.hubs = value }
        if let value = sections.switches { next.switches = value }
        if let value = sections.firmware { next.firmware = value }
        if let value = sections.wake { next.wake = value }
        if let value = sections.spotify { next.spotify = value }
        for (key, value) in sections.unknown { next.unknownSections[key] = value }
        return next
    }
}

/// SSE `heartbeat` event (every ~15 s, no event id).
public struct Heartbeat: Codable, Sendable, Equatable {
    public var instanceId: String
    public var revision: Int
    public var serverTime: Date
}
