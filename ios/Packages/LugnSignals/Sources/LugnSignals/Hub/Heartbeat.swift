import Foundation

/// Location authorization as the app sees it on a wake.
public enum LocationPermission: String, Codable, Sendable, Equatable {
    case notDetermined, whenInUse, always, denied, restricted, unavailable
}

/// What the device looks like right now. Read on every wake, because iOS can
/// silently downgrade "Always" (Home Assistant #3822) and a freshly launched
/// background process has no cached state.
public struct EnvironmentSnapshot: Codable, Sendable, Equatable {
    public var appVersion: String
    public var build: String
    public var os: String
    public var location: LocationPermission
    /// `nil` when unknown (no authorization yet).
    public var preciseLocation: Bool?
    /// `available`, `denied`, `restricted` or `unknown`.
    public var backgroundRefresh: String
    public var lowPowerMode: Bool
    /// Free-team builds expire 7 days after signing; `nil` when the bundle has
    /// no readable `embedded.mobileprovision` (Simulator, App Store).
    public var profileExpiresAt: Date?
    public var isForeground: Bool

    public init(
        appVersion: String = "?", build: String = "?", os: String = "?", location: LocationPermission = .notDetermined,
        preciseLocation: Bool? = nil, backgroundRefresh: String = "unknown", lowPowerMode: Bool = false,
        profileExpiresAt: Date? = nil, isForeground: Bool = true
    ) {
        self.appVersion = appVersion
        self.build = build
        self.os = os
        self.location = location
        self.preciseLocation = preciseLocation
        self.backgroundRefresh = backgroundRefresh
        self.lowPowerMode = lowPowerMode
        self.profileExpiresAt = profileExpiresAt
        self.isForeground = isForeground
    }
}

public protocol DeviceEnvironment: Sendable {
    func snapshot() async -> EnvironmentSnapshot
}

public struct StaticEnvironment: DeviceEnvironment {
    public var value: EnvironmentSnapshot
    public init(_ value: EnvironmentSnapshot = EnvironmentSnapshot()) { self.value = value }
    public func snapshot() async -> EnvironmentSnapshot { value }
}

/// The app heartbeat as recorded on the phone.
///
/// The server's `app` observation is strict: `{type: "app", state}` and the
/// envelope, nothing else (an extra field is a `400`). So only `state` goes on
/// the wire; everything below stays on the phone, in the transparency log,
/// until the contract grows a diagnostics field.
public struct HeartbeatReport: Codable, Sendable, Equatable {
    public var wakeReason: WakeReason
    public var environment: EnvironmentSnapshot
    /// "Always" was granted earlier and is gone now.
    public var locationDowngraded: Bool
    public var queueDepth: Int
    public var lastAckAt: Date?
    /// Effective per-signal state (local toggle, server flag, setup).
    public var signals: [SignalID: Bool]
    public var geofenceDiagnostics: [String]
}

/// Reads `ExpirationDate` from the bundle's `embedded.mobileprovision`.
///
/// The file is a CMS envelope around an XML plist. The plist is located by
/// its markers and parsed without verifying the signature: this is a display
/// hint, never a security decision.
public enum ProvisioningProfile {
    public static func expirationDate(bundle: Bundle = .main) -> Date? {
        guard let url = bundle.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url) else { return nil }
        return expirationDate(profileData: data)
    }

    public static func expirationDate(profileData data: Data) -> Date? {
        guard let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex) else { return nil }
        let plist = data.subdata(in: start.lowerBound..<end.upperBound)
        guard let object = try? PropertyListSerialization.propertyList(from: plist, format: nil) as? [String: Any] else { return nil }
        return object["ExpirationDate"] as? Date
    }
}
