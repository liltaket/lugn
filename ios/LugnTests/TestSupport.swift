import Foundation
import LugnKit
import Testing

/// The test bundle copies `ios/Fixtures` as a `Fixtures` folder.
final class BundleToken {}

enum TestFixtures {
    static var library: FixtureLibrary {
        FixtureLibrary(bundle: Bundle(for: BundleToken.self))!
    }

    static func evening() throws -> StateView {
        try library.state(.evening)
    }

    /// The server's `api/state.json`.
    static func serverState() throws -> StateView {
        try library.decode(StateView.self, "api/state.json")
    }

    static func text(_ path: String) throws -> String {
        try #require(String(data: library.data(path), encoding: .utf8))
    }
}

/// Polls `condition` on the main actor until it holds or `timeout` passes.
@MainActor
func waitUntil(timeout: Duration = .seconds(3), _ condition: () -> Bool) async -> Bool {
    let clock = ContinuousClock()
    let deadline = clock.now + timeout
    while !condition() {
        if clock.now > deadline { return false }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return true
}

/// A transport whose first answer never comes (until cancelled).
struct SilentTransport: LugnTransport {
    func fetchState() async throws(TransportError) -> StateView {
        try? await Task.sleep(for: .seconds(3600))
        throw .unreachable
    }

    func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
        AsyncThrowingStream { _ in }
    }

    func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck {
        throw .unreachable
    }
}

/// Structural JSON comparison where an explicit `null` equals an absent key,
/// numbers compare numerically and dictionaries ignore key order. Returns the
/// path of the first difference.
func jsonDifference(_ lhs: Any, _ rhs: Any, path: String = "$") -> String? {
    func stripped(_ dictionary: [String: Any]) -> [String: Any] {
        dictionary.filter { !($0.value is NSNull) }
    }
    switch (lhs, rhs) {
    case let (l as [String: Any], r as [String: Any]):
        let l = stripped(l), r = stripped(r)
        if Set(l.keys) != Set(r.keys) {
            return "\(path): keys \(Set(l.keys).symmetricDifference(r.keys).sorted())"
        }
        for key in l.keys.sorted() {
            if let diff = jsonDifference(l[key]!, r[key]!, path: "\(path).\(key)") { return diff }
        }
        return nil
    case let (l as [Any], r as [Any]):
        guard l.count == r.count else { return "\(path): count \(l.count) vs \(r.count)" }
        for (index, pair) in zip(l, r).enumerated() {
            if let diff = jsonDifference(pair.0, pair.1, path: "\(path)[\(index)]") { return diff }
        }
        return nil
    case let (l as NSNumber, r as NSNumber):
        let a = l.doubleValue, b = r.doubleValue
        return abs(a - b) <= max(1e-9, abs(a) * 1e-12) ? nil : "\(path): \(l) vs \(r)"
    case let (l as String, r as String):
        return l == r ? nil : "\(path): \(l) vs \(r)"
    case (is NSNull, is NSNull):
        return nil
    default:
        return "\(path): \(type(of: lhs)) vs \(type(of: rhs))"
    }
}

/// Decodes `path` as `T`, re-encodes it, and returns the first structural
/// difference from the original JSON (nil = exact).
func roundTripDifference<T: Codable>(_ type: T.Type, _ path: String) throws -> String? {
    let original = try TestFixtures.library.data(path)
    let decoded = try JSONDecoder.lugn().decode(T.self, from: original)
    let encoded = try JSONEncoder.lugn().encode(decoded)
    return jsonDifference(
        try JSONSerialization.jsonObject(with: original),
        try JSONSerialization.jsonObject(with: encoded)
    )
}
