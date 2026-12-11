import Foundation

/// A string-backed enum that decodes unknown server values to a fallback case
/// instead of failing the whole snapshot.
///
/// The `/api/v1` contract is still being written. New server values must not
/// make the app drop the room view, so every server-owned enum degrades to
/// `.unknown` (or another explicit fallback) and the UI renders that honestly.
public protocol LenientEnum: RawRepresentable, Codable, Sendable, Hashable where RawValue == String {
    static var fallback: Self { get }
}

extension LenientEnum {
    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? Self.fallback
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}
