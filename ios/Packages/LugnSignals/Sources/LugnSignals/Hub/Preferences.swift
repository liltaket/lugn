import Foundation

/// The home zone. Stored only on the phone: coordinates never leave it; the
/// server only ever sees `zoneId` and `enter` / `exit`.
public struct HomeZone: Codable, Sendable, Equatable {
    /// The server's arrival-prelight zone is `home` by default.
    public static let defaultID = "home"
    /// Below ~100 m region monitoring false-enters (Home Assistant issue
    /// #784; an Apple engineer gives an effective minimum of 100–500 m).
    public static let minimumRadius: Double = 100
    public static let maximumRadius: Double = 1_000
    public static let defaultRadius: Double = 150

    public var id: String
    public var latitude: Double
    public var longitude: Double
    public var radius: Double

    public init(id: String = HomeZone.defaultID, latitude: Double, longitude: Double, radius: Double = HomeZone.defaultRadius) {
        self.id = id
        self.latitude = latitude
        self.longitude = longitude
        self.radius = Self.clamp(radius)
    }

    public static func clamp(_ radius: Double) -> Double {
        guard radius.isFinite else { return defaultRadius }
        return min(max(radius, minimumRadius), maximumRadius)
    }

    public var isValid: Bool {
        (-90...90).contains(latitude) && (-180...180).contains(longitude)
            && radius >= Self.minimumRadius && id.range(of: "^[a-z0-9][a-z0-9_-]{0,31}$", options: .regularExpression) != nil
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            latitude: try c.decode(Double.self, forKey: .latitude),
            longitude: try c.decode(Double.self, forKey: .longitude),
            radius: try c.decode(Double.self, forKey: .radius)
        )
    }
}

/// The user's choices, persisted on the phone.
public struct SignalPreferences: Codable, Sendable, Equatable {
    /// "Skicka telefonsignaler". Off until the user opts in.
    public var enabled: Bool
    /// Per-signal toggles. Missing keys use `defaultOn`.
    public var signals: [SignalID: Bool]
    public var home: HomeZone?

    public init(enabled: Bool = false, signals: [SignalID: Bool] = [:], home: HomeZone? = nil) {
        self.enabled = enabled
        self.signals = signals
        self.home = home
    }

    public static func defaultOn(_ signal: SignalID) -> Bool {
        signal.isImplemented
    }

    public func isOn(_ signal: SignalID) -> Bool {
        signals[signal] ?? Self.defaultOn(signal)
    }
}
