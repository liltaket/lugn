import Foundation

/// Token scopes.
public enum DeviceScope: String, LenientEnum {
    case stateRead = "state:read"
    case commandsWrite = "commands:write"
    case phoneIngest = "phone:ingest"
    /// `POST /api/v1/settings`. Tokens paired before this scope existed lack it.
    case settingsWrite = "settings:write"
    /// `POST /api/v1/health/days`. Tokens paired before this scope existed lack it.
    case healthWrite = "health:write"
    case unknown

    public static let fallback = DeviceScope.unknown
}

/// `POST /api/v1/pair` body.
public struct PairRequest: Codable, Sendable, Equatable {
    /// `XXXX-XXXX`; case-insensitive, dash optional.
    public var code: String
    public var name: String
    public var platform: String
    public var appVersion: String?

    public init(code: String, name: String, appVersion: String?) {
        self.code = code
        self.name = name
        self.platform = "ios"
        self.appVersion = appVersion
    }
}

/// `POST /api/v1/pair` response. The token is shown once; keep it in the Keychain.
public struct PairResponse: Codable, Sendable, Equatable {
    public var apiVersion: Int
    public var deviceId: DeviceID
    public var token: String
    public var tokenType: String
    public var scopes: [DeviceScope]
    public var issuedAt: Date
}

/// Operator-side `POST /devices/pairing` response (loopback / panel API).
public struct PairingCode: Codable, Sendable, Equatable {
    public var code: String
    public var expiresAt: Date
    public var scopes: [DeviceScope]
}

/// `GET /api/v1/me`.
public struct MeResponse: Codable, Sendable, Equatable {
    public struct Device: Codable, Sendable, Equatable {
        public var id: DeviceID
        public var name: String
        public var platform: String
        public var scopes: [DeviceScope]
    }

    public var apiVersion: Int
    public var device: Device
    public var serverTime: Date
}

/// `POST /api/v1/commands` body.
public struct CommandRequest: Codable, Sendable, Equatable {
    public var requestId: CommandID
    public var command: String
    public var input: JSONValue
    public var reason: String?

    public init(requestId: CommandID, command: String, input: JSONValue, reason: String? = nil) {
        self.requestId = requestId
        self.command = command
        self.input = input
        self.reason = reason
    }
}

/// `POST /api/v1/commands` response.
public struct CommandResponse: Codable, Sendable, Equatable {
    public enum Status: String, LenientEnum {
        /// Lugn took the intent; physical confirmation arrives through state.
        case accepted
        /// The capability itself already observed feedback.
        case confirmed

        public static let fallback = Status.accepted
    }

    public var requestId: CommandID
    public var command: String
    public var status: Status
    /// `true` when this answers a retried `requestId` (nothing ran twice).
    public var replayed: Bool
    public var result: JSONValue
    /// Server revision when accepted.
    public var revision: Int
}

/// `{ "error": "<code>" }`, with `issues` for validation failures and
/// `retryAfterSeconds` for 429.
public struct APIErrorBody: Codable, Sendable, Equatable {
    public struct Issue: Codable, Sendable, Equatable {
        public var path: String
        public var message: String
    }

    public var error: String
    public var issues: [Issue]?
    public var retryAfterSeconds: Int?
}
