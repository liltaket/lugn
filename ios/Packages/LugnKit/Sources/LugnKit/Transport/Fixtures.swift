import Foundation

/// Mock-only scene table (`mock/mock-scenes.json`): scene id → light id →
/// values. The real server owns scene definitions; the app never needs them.
public typealias MockSceneTable = [String: [String: LightValues]]

/// Loads JSON fixtures from `ios/Fixtures`, copied into the app and test
/// bundles as a `Fixtures` folder:
/// - `api/`: copies of the paired-device API's contract fixtures.
/// - `mock/`: the app's own scenarios, in the same `StateView` shape.
public struct FixtureLibrary: Sendable {
    public enum Scenario: String, Sendable, CaseIterable {
        case evening = "room-evening"
        case away = "room-away"
        case busy = "room-busy"
    }

    public enum LoadError: Error, Sendable {
        case missing(String)
    }

    /// The `Fixtures` directory.
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    /// `Fixtures` inside a bundle's resources.
    public init?(bundle: Bundle) {
        guard let url = bundle.resourceURL?.appending(path: "Fixtures") else { return nil }
        self.init(directory: url)
    }

    public func data(_ relativePath: String) throws -> Data {
        let url = directory.appending(path: relativePath)
        guard FileManager.default.fileExists(atPath: url.path(percentEncoded: false)) else {
            throw LoadError.missing(relativePath)
        }
        return try Data(contentsOf: url)
    }

    public func decode<T: Decodable>(_ type: T.Type, _ relativePath: String) throws -> T {
        try JSONDecoder.lugn().decode(type, from: data(relativePath))
    }

    /// A mock scenario as written.
    public func state(_ scenario: Scenario) throws -> StateView {
        try decode(StateView.self, "mock/\(scenario.rawValue).json")
    }

    /// A mock scenario with every timestamp shifted so `generatedAt == now`,
    /// keeping "sedan 18:48" and the next wake time believable.
    public func state(_ scenario: Scenario, rebasedTo now: Date) throws -> StateView {
        let raw = try data("mock/\(scenario.rawValue).json")
        let original = try JSONDecoder.lugn().decode(StateView.self, from: raw)
        let offset = now.timeIntervalSince(original.generatedAt)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let milliseconds = try decoder.singleValueContainer().decode(Double.self)
            return Date(timeIntervalSince1970: milliseconds / 1000 + offset)
        }
        return try decoder.decode(StateView.self, from: raw)
    }

    public func sceneTable() throws -> MockSceneTable {
        try decode(MockSceneTable.self, "mock/mock-scenes.json")
    }
}
