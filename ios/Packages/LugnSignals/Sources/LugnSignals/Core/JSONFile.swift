import Foundation
import LugnKit

/// A small JSON document on disk, written atomically (temp file + rename), so
/// a crash or a kill mid-write leaves the previous version intact.
///
/// File protection is `completeUntilFirstUserAuthentication`: a region wake on
/// a locked phone (after the first unlock since boot) can still read and write
/// it. `complete` would make such a wake lose its event.
public struct JSONFile<Value: Codable & Sendable>: Sendable {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    /// `Application Support/Lugn/Signals/<name>.json`.
    public static func standard(_ name: String) -> JSONFile {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        return JSONFile(url: base.appending(path: "Lugn/Signals/\(name).json"))
    }

    /// `nil` when the file is missing or unreadable (a corrupt file is
    /// treated as missing rather than crashing the wake).
    public func load() -> Value? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder.lugn().decode(Value.self, from: data)
    }

    public func save(_ value: Value) throws {
        let data = try JSONEncoder.lugn().encode(value)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }

    public func delete() {
        try? FileManager.default.removeItem(at: url)
    }
}
