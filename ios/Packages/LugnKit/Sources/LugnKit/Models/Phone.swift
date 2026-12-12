import Foundation

// The `phone` section of StateView: paired phones' latest hint signals.
// Hints only; never room presence.

public enum AppSignalState: String, LenientEnum {
    case foreground, background, heartbeat, unknown

    public static let fallback = AppSignalState.unknown
}

public enum FocusMode: String, LenientEnum {
    case sleep, dnd, other, none, unknown

    public static let fallback = FocusMode.unknown
}

public enum WakeAlarmSource: String, LenientEnum {
    case sleepSchedule = "sleep_schedule"
    case shortcut, manual, unknown

    public static let fallback = WakeAlarmSource.unknown
}

public enum MotionActivity: String, LenientEnum {
    case stationary, walking, running, cycling, automotive, unknown

    public static let fallback = MotionActivity.unknown
}

public enum MotionConfidence: String, LenientEnum {
    case low, medium, high

    public static let fallback = MotionConfidence.low
}

public enum NetworkKind: String, LenientEnum {
    case wifi, cellular, none, unknown

    public static let fallback = NetworkKind.unknown
}

public struct AppSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var state: AppSignalState
}

public struct GeofenceSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var inside: Bool
}

public struct PowerSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var charging: Bool?
    public var batteryLevel: Double?
}

public struct FocusSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var mode: FocusMode
}

public struct WakeAlarmSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var at: Date?
    public var source: WakeAlarmSource
}

public struct MotionSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var activity: MotionActivity
    public var confidence: MotionConfidence
}

public struct NetworkSignal: Codable, Sendable, Equatable {
    public var observedAt: Date
    public var receivedAt: Date
    public var fresh: Bool
    public var kind: NetworkKind
    public var homeNetwork: Bool?
}

public struct PhoneSignals: Codable, Sendable, Equatable {
    public var app: AppSignal?
    /// Zone id → latest transition.
    public var geofence: [String: GeofenceSignal]
    public var power: PowerSignal?
    public var focus: FocusSignal?
    public var wakeAlarm: WakeAlarmSignal?
    public var motion: MotionSignal?
    public var network: NetworkSignal?
}

public struct PhoneDevice: Codable, Sendable, Equatable {
    public var deviceId: DeviceID
    public var name: String
    public var lastSeenAt: Date?
    public var signals: PhoneSignals
}

public struct PhoneFacts: Codable, Sendable, Equatable {
    public struct WakeAlarm: Codable, Sendable, Equatable {
        public var at: Date
        public var deviceId: DeviceID
        public var observedAt: Date
    }

    public struct Focus: Codable, Sendable, Equatable {
        public var mode: FocusMode
        public var deviceId: DeviceID
        public var observedAt: Date
    }

    public struct Charging: Codable, Sendable, Equatable {
        public var charging: Bool
        public var deviceId: DeviceID
        public var observedAt: Date
    }

    public var wakeAlarm: WakeAlarm?
    public var focus: Focus?
    public var charging: Charging?
}

public struct PhoneView: Codable, Sendable, Equatable {
    public var devices: [PhoneDevice]
    public var facts: PhoneFacts
}

// MARK: Ingest (POST /api/v1/phone/observations), sent by the LugnSignals package.

/// One phone observation. Encodes the contract's `type`-discriminated shape,
/// writing required-but-nullable fields as explicit `null`.
public struct PhoneObservation: Codable, Sendable, Equatable {
    public enum Payload: Sendable, Equatable {
        case app(state: AppSignalState)
        case geofence(zoneId: String, transition: GeofenceTransition)
        case power(charging: Bool?, batteryLevel: Double?)
        case focus(mode: FocusMode)
        case wakeAlarm(at: Date?, source: WakeAlarmSource)
        case motion(activity: MotionActivity, confidence: MotionConfidence)
        case network(kind: NetworkKind, homeNetwork: Bool?)
    }

    public enum GeofenceTransition: String, LenientEnum {
        case enter, exit

        public static let fallback = GeofenceTransition.exit
    }

    /// UUID per observation; resending is harmless.
    public var eventId: String
    /// Increases within one `sessionId`.
    public var sequence: Int
    public var observedAt: Date
    public var payload: Payload

    public init(eventId: String, sequence: Int, observedAt: Date, payload: Payload) {
        self.eventId = eventId
        self.sequence = sequence
        self.observedAt = observedAt
        self.payload = payload
    }

    enum CodingKeys: String, CodingKey {
        case eventId, sequence, observedAt, type
        case state, zoneId, transition, charging, batteryLevel, mode, at, source, activity, confidence, kind, homeNetwork
    }

    static func wholeMilliseconds(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded(.down))
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        eventId = try c.decode(String.self, forKey: .eventId)
        sequence = try c.decode(Int.self, forKey: .sequence)
        observedAt = try c.decode(Date.self, forKey: .observedAt)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "app": payload = .app(state: try c.decode(AppSignalState.self, forKey: .state))
        case "geofence": payload = .geofence(zoneId: try c.decode(String.self, forKey: .zoneId), transition: try c.decode(GeofenceTransition.self, forKey: .transition))
        case "power": payload = .power(charging: try c.decode(Bool?.self, forKey: .charging), batteryLevel: try c.decode(Double?.self, forKey: .batteryLevel))
        case "focus": payload = .focus(mode: try c.decode(FocusMode.self, forKey: .mode))
        case "wake_alarm": payload = .wakeAlarm(at: try c.decode(Date?.self, forKey: .at), source: try c.decode(WakeAlarmSource.self, forKey: .source))
        case "motion": payload = .motion(activity: try c.decode(MotionActivity.self, forKey: .activity), confidence: try c.decode(MotionConfidence.self, forKey: .confidence))
        case "network": payload = .network(kind: try c.decode(NetworkKind.self, forKey: .kind), homeNetwork: try c.decode(Bool?.self, forKey: .homeNetwork))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown observation type \(type)")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(eventId, forKey: .eventId)
        try c.encode(sequence, forKey: .sequence)
        // The contract wants integer epoch milliseconds; a Date's fractional
        // milliseconds would be a 400 (`z.number().int()`).
        try c.encode(Self.wholeMilliseconds(observedAt), forKey: .observedAt)
        switch payload {
        case let .app(state):
            try c.encode("app", forKey: .type)
            try c.encode(state, forKey: .state)
        case let .geofence(zoneId, transition):
            try c.encode("geofence", forKey: .type)
            try c.encode(zoneId, forKey: .zoneId)
            try c.encode(transition, forKey: .transition)
        case let .power(charging, batteryLevel):
            try c.encode("power", forKey: .type)
            try c.encode(charging, forKey: .charging)
            try c.encode(batteryLevel, forKey: .batteryLevel)
        case let .focus(mode):
            try c.encode("focus", forKey: .type)
            try c.encode(mode, forKey: .mode)
        case let .wakeAlarm(at, source):
            try c.encode("wake_alarm", forKey: .type)
            try c.encode(at.map(Self.wholeMilliseconds), forKey: .at)
            try c.encode(source, forKey: .source)
        case let .motion(activity, confidence):
            try c.encode("motion", forKey: .type)
            try c.encode(activity, forKey: .activity)
            try c.encode(confidence, forKey: .confidence)
        case let .network(kind, homeNetwork):
            try c.encode("network", forKey: .type)
            try c.encode(kind, forKey: .kind)
            try c.encode(homeNetwork, forKey: .homeNetwork)
        }
    }
}

public struct PhoneObservationBatch: Codable, Sendable, Equatable {
    /// UUID per app launch.
    public var sessionId: String
    public var observations: [PhoneObservation]

    public init(sessionId: String, observations: [PhoneObservation]) {
        self.sessionId = sessionId
        self.observations = observations
    }
}

public struct PhoneObservationResponse: Codable, Sendable, Equatable {
    public enum Status: String, LenientEnum {
        case applied, duplicate, superseded, rejected, ignored, unknown

        public static let fallback = Status.unknown
    }

    public struct Result: Codable, Sendable, Equatable {
        public var eventId: String
        public var status: Status
        /// `stale`, `future_timestamp`, `sequence_reused`, `signal_disabled`, `older_than_current`.
        public var reason: String?

        public init(eventId: String, status: Status, reason: String? = nil) {
            self.eventId = eventId
            self.status = status
            self.reason = reason
        }
    }

    public var serverTime: Date
    public var results: [Result]

    public init(serverTime: Date, results: [Result]) {
        self.serverTime = serverTime
        self.results = results
    }
}

public struct PhoneConfigResponse: Codable, Sendable, Equatable {
    public struct Window: Codable, Sendable, Equatable {
        public var freshSeconds: Int
        public var retainSeconds: Int

        public init(freshSeconds: Int, retainSeconds: Int) {
            self.freshSeconds = freshSeconds
            self.retainSeconds = retainSeconds
        }
    }

    /// Signal name → accepted. Do not collect disabled signals.
    public var signals: [String: Bool]
    public var maxObservationAgeSeconds: Int
    public var maxBatchSize: Int
    public var windows: [String: Window]

    public init(signals: [String: Bool], maxObservationAgeSeconds: Int, maxBatchSize: Int, windows: [String: Window] = [:]) {
        self.signals = signals
        self.maxObservationAgeSeconds = maxObservationAgeSeconds
        self.maxBatchSize = maxBatchSize
        self.windows = windows
    }
}
