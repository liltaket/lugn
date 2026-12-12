import Foundation

/// String identifiers from the contract, typed so they cannot be mixed up.
public protocol LugnIdentifier: RawRepresentable, Codable, Sendable, Hashable, CustomStringConvertible, ExpressibleByStringLiteral where RawValue == String {
    init(rawValue: String)
}

extension LugnIdentifier {
    public init(_ rawValue: String) { self.init(rawValue: rawValue) }
    public init(stringLiteral value: String) { self.init(rawValue: value) }
    public var description: String { rawValue }

    public init(from decoder: any Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// `scene.<name>`
public struct SceneID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
}

/// `lighting.<name>`
public struct LightID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
}

/// `music.<name>`
public struct MusicTargetID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
}

public struct RoutineID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let bedtimeNight: RoutineID = "bedtime-night"
    public static let bedtimeMorning: RoutineID = "bedtime-morning"
}

/// `dev_<16 base32>`
public struct DeviceID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
}

/// A client request id. The server requires a UUID.
public struct CommandID: LugnIdentifier {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static func make() -> CommandID { CommandID(rawValue: UUID().uuidString.lowercased()) }
}
