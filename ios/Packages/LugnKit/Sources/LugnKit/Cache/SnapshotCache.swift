import Foundation
import Synchronization

/// The last room view, persisted so a cold start can render before the
/// network answers.
public struct CachedSnapshot: Codable, Sendable, Equatable {
    /// Version of the cache envelope. 2 = holds a contract `StateView`.
    public static let currentSchema = 2

    public var schema: Int
    /// When the app last heard this snapshot from the server.
    public var savedAt: Date
    public var snapshot: StateView

    public init(savedAt: Date, snapshot: StateView) {
        self.schema = Self.currentSchema
        self.savedAt = savedAt
        self.snapshot = snapshot
    }
}

public protocol SnapshotCache: Sendable {
    /// Synchronous on purpose: it runs once during launch, before the first
    /// frame, and reads a few kilobytes. Returns `nil` for missing, corrupt or
    /// outdated data.
    func load() -> CachedSnapshot?
    func save(_ entry: CachedSnapshot) throws
    func clear()
}

/// Stores the snapshot as one JSON file, replaced atomically.
public struct FileSnapshotCache: SnapshotCache {
    public let url: URL

    public init(url: URL) {
        self.url = url
    }

    /// `Application Support/Lugn/<name>.json` in the app container. Use one
    /// file per transport so mock data never shows as the real room.
    public static func standard(name: String = "last-room") -> FileSnapshotCache {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        return FileSnapshotCache(url: base.appending(path: "Lugn/\(name).json"))
    }

    public func load() -> CachedSnapshot? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        guard let entry = try? JSONDecoder.lugn().decode(CachedSnapshot.self, from: data),
              entry.schema == CachedSnapshot.currentSchema,
              entry.snapshot.apiVersion == StateView.supportedAPIVersion
        else {
            clear()
            return nil
        }
        return entry
    }

    public func save(_ entry: CachedSnapshot) throws {
        let data = try JSONEncoder.lugn().encode(entry)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }

    public func clear() {
        try? FileManager.default.removeItem(at: url)
    }
}

/// For previews and tests.
public final class InMemorySnapshotCache: SnapshotCache {
    private let storage: Mutex<CachedSnapshot?>

    public init(_ entry: CachedSnapshot? = nil) {
        storage = Mutex(entry)
    }

    public func load() -> CachedSnapshot? { storage.withLock { $0 } }
    public func save(_ entry: CachedSnapshot) throws { storage.withLock { $0 = entry } }
    public func clear() { storage.withLock { $0 = nil } }
}
