import Foundation

/// A lamp on Lugn's own firmware (`state.firmware[]`, IOS-API § Firmware):
/// the lamp15 monitor bar or a Cleverio LB100. A server that predates the
/// section omits it; newer servers always send the array.
public struct LampFirmwareView: Codable, Sendable, Equatable, Identifiable {
    /// The lamp's light; lamp15's front.
    public var lightId: LightID
    /// `lamp15` or `lb100`.
    public var kind: String
    /// `native`, `fallback`, `down` or `unknown`.
    public var link: String
    /// The firmware version.
    public var firmware: String?
    /// Confirmed itself after an update (golden).
    public var confirmed: Bool?
    public var uptimeSeconds: Double?
    /// Wi-Fi signal, dBm.
    public var rssi: Double?
    /// Chip temperature, °C (LB100).
    public var chipTemperatureC: Double?
    /// `normal`, `derated` or `cut` (LB100).
    public var thermal: String?
    /// `power_on`, `reboot`, `watchdog`, `crash` or `other`.
    public var resetReason: String?
    /// What streams to it; `nil` while it does not answer.
    public var stream: Stream?
    /// lamp15's rear light.
    public var rear: Rear?
    /// lamp15's wireless dial since Lugn started; `nil` before firmware
    /// 1.2.0 and for an LB100.
    public var dial: Dial?
    /// Free heap on the lamp, bytes; `nil` while the server does not send it.
    public var freeHeapBytes: Int?
    /// The looks it may show and a person's choice; `nil` on an older server
    /// and for a lamp that can show none.
    public var modes: LampModes?
    public var observedAt: Date?

    public struct Stream: Codable, Sendable, Equatable {
        /// `lugn`, `ambilight`, `music`, `other` or `none`.
        public var source: String?

        public init(source: String?) { self.source = source }
    }

    public struct Rear: Codable, Sendable, Equatable {
        public var lightId: LightID
        /// `off`, `solid`, `ambilight`, `music` or `accent`; `nil` unknown.
        public var mode: String?
        /// The Hub's "Bakljuset följer musiken" (`settings.quick` `musicLight`).
        public var musicEnabled: Bool?
        /// The ambilight preset Lugn asks for: `off`, `cinema`, `gaming`.
        public var ambilight: String?

        public init(lightId: LightID, mode: String? = nil, musicEnabled: Bool? = nil, ambilight: String? = nil) {
            self.lightId = lightId
            self.mode = mode
            self.musicEnabled = musicEnabled
            self.ambilight = ambilight
        }
    }

    /// The dial's counters and newest gesture (IOS-API § Lamp firmware).
    public struct Dial: Codable, Sendable, Equatable {
        /// Dial events Lugn received.
        public var events: Int
        /// Events the lamp counted but Lugn never received.
        public var missed: Int
        /// `press`, `press_right`, `press_left`, `right`, `left` or
        /// `long_press`; any other string is kept as sent. `nil` before one.
        public var lastEvent: String?
        public var lastAt: Date?

        public init(events: Int, missed: Int, lastEvent: String? = nil, lastAt: Date? = nil) {
            self.events = events
            self.missed = missed
            self.lastEvent = lastEvent
            self.lastAt = lastAt
        }
    }

    public init(lightId: LightID, kind: String, link: String, firmware: String? = nil, confirmed: Bool? = nil, uptimeSeconds: Double? = nil, rssi: Double? = nil, chipTemperatureC: Double? = nil, thermal: String? = nil, resetReason: String? = nil, stream: Stream? = nil, rear: Rear? = nil, dial: Dial? = nil, freeHeapBytes: Int? = nil, modes: LampModes? = nil, observedAt: Date? = nil) {
        self.lightId = lightId
        self.kind = kind
        self.link = link
        self.firmware = firmware
        self.confirmed = confirmed
        self.uptimeSeconds = uptimeSeconds
        self.rssi = rssi
        self.chipTemperatureC = chipTemperatureC
        self.thermal = thermal
        self.resetReason = resetReason
        self.stream = stream
        self.rear = rear
        self.dial = dial
        self.freeHeapBytes = freeHeapBytes
        self.modes = modes
        self.observedAt = observedAt
    }

    public var id: LightID { lightId }

    /// The lights it drives, front first.
    public var lights: [LightID] { [lightId] + (rear.map { [$0.lightId] } ?? []) }
}

extension StateView {
    /// The firmware lamp that drives `light` (either of lamp15's zones).
    public func firmwareLamp(driving light: LightID) -> LampFirmwareView? {
        firmware?.first { $0.lights.contains(light) }
    }
}

/// The looks a lamp on Lugn's firmware may show, and a person's choice
/// (`firmware[].modes`, IOS-API § Lamp firmware). A field the lamp does not
/// offer is `nil`.
public struct LampModes: Codable, Sendable, Equatable {
    /// The light the looks steer: lamp15's rear (not its front), or the LB100.
    public var lightId: LightID
    public var hold: Hold
    /// What the lamp shows now; `nil` when not known.
    public var now: Look?
    /// Auto: the ambilight follows a film.
    public var film: Bool?
    /// Auto: the ambilight follows a game.
    public var game: Bool?
    /// Auto: the music look runs while music plays.
    public var music: Bool?
    /// The part of the picture a one-zone strip follows.
    public var area: Area?
    /// How the music look moves.
    public var beat: Beat?

    /// `auto`: each look runs in its own situation. `still`: none runs.
    /// `ambilight` and `music`: only that one, whatever the room does.
    public enum Hold: String, LenientEnum, CaseIterable {
        case auto, still, ambilight, music, unknown

        public static let fallback = Hold.unknown
    }

    /// What the lamp shows now.
    public enum Look: String, LenientEnum {
        case off, still, ambilight, music, unknown

        public static let fallback = Look.unknown
    }

    public enum Area: String, LenientEnum, CaseIterable {
        case bottom, average, weighted, top, unknown

        public static let fallback = Area.unknown
    }

    public struct Beat: Codable, Sendable, Equatable {
        /// 0: as the scene says; else 1 + the index of the mode.
        public var value: Int
        /// Server-written Swedish labels, shown verbatim.
        public var choices: [Choice]

        public struct Choice: Codable, Sendable, Equatable, Hashable {
            public var value: Int
            public var label: String

            public init(value: Int, label: String) {
                self.value = value
                self.label = label
            }
        }

        public init(value: Int, choices: [Choice]) {
            self.value = value
            self.choices = choices
        }
    }

    public init(lightId: LightID, hold: Hold = .auto, now: Look? = nil, film: Bool? = nil, game: Bool? = nil, music: Bool? = nil, area: Area? = nil, beat: Beat? = nil) {
        self.lightId = lightId
        self.hold = hold
        self.now = now
        self.film = film
        self.game = game
        self.music = music
        self.area = area
        self.beat = beat
    }

    /// The ambilight is offered for this lamp.
    public var hasAmbilight: Bool { film != nil || game != nil }
    /// The music look is offered for this lamp.
    public var hasMusic: Bool { music != nil }

    /// The holds this lamp can be put on.
    public var holds: [Hold] {
        Hold.allCases.filter { hold in
            switch hold {
            case .auto, .still: true
            case .ambilight: hasAmbilight
            case .music: hasMusic
            case .unknown: false
            }
        }
    }

    /// `self` with a write in flight laid over it, so the screen follows a
    /// tap before the server answers.
    public func applying(_ change: LampModeChange) -> LampModes {
        var next = self
        if let hold = change.hold { next.hold = hold }
        if let film = change.film, next.film != nil { next.film = film }
        if let game = change.game, next.game != nil { next.game = game }
        if let music = change.music, next.music != nil { next.music = music }
        if let area = change.area, next.area != nil { next.area = area }
        if let beat = change.beat, var current = next.beat {
            current.value = beat
            next.beat = current
        }
        return next
    }
}

/// What a phone changes in a lamp's looks (`settings.lampMode`): only the
/// fields set are sent, the rest stay as they are.
public struct LampModeChange: Sendable, Equatable {
    public var hold: LampModes.Hold?
    public var film: Bool?
    public var game: Bool?
    public var music: Bool?
    public var area: LampModes.Area?
    public var beat: Int?

    public init(hold: LampModes.Hold? = nil, film: Bool? = nil, game: Bool? = nil, music: Bool? = nil, area: LampModes.Area? = nil, beat: Int? = nil) {
        self.hold = hold
        self.film = film
        self.game = game
        self.music = music
        self.area = area
        self.beat = beat
    }

    var json: [String: JSONValue] {
        var object: [String: JSONValue] = [:]
        if let hold { object["hold"] = .string(hold.rawValue) }
        if let film { object["film"] = .bool(film) }
        if let game { object["game"] = .bool(game) }
        if let music { object["music"] = .bool(music) }
        if let area { object["area"] = .string(area.rawValue) }
        if let beat { object["beat"] = .number(Double(beat)) }
        return object
    }
}
