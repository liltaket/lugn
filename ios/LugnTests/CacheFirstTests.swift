import Foundation
import LugnKit
import Synchronization
import Testing

@Suite("Cache-first start")
@MainActor
struct CacheFirstTests {
    func temporaryCache() -> FileSnapshotCache {
        FileSnapshotCache(url: FileManager.default.temporaryDirectory
            .appending(path: "lugn-tests-\(UUID().uuidString)/last-room.json"))
    }

    @Test func rendersCachedSnapshotBeforeTheNetworkAnswers() throws {
        let cached = try TestFixtures.evening()
        let savedAt = Date(timeIntervalSince1970: 1_763_315_000)
        let cache = InMemorySnapshotCache(CachedSnapshot(savedAt: savedAt, snapshot: cached))

        let store = RoomStore(transport: SilentTransport(), cache: cache)
        // Available synchronously from init: no await, no network.
        #expect(store.snapshot == cached)
        #expect(store.source == .cache(savedAt: savedAt))
        #expect(store.connection == .connecting)

        store.start()
        #expect(store.snapshot == cached)
        store.stop()
    }

    @Test func noCacheMeansNoSnapshotUntilTheNetworkAnswers() {
        let store = RoomStore(transport: SilentTransport(), cache: InMemorySnapshotCache())
        #expect(store.snapshot == nil)
        #expect(store.source == .none)
    }

    @Test func networkSnapshotReplacesCacheAndIsPersisted() async throws {
        var stale = try TestFixtures.evening()
        stale.revision = 1
        stale.instanceId = "old-instance"
        let cache = InMemorySnapshotCache(CachedSnapshot(savedAt: Date(timeIntervalSince1970: 0), snapshot: stale))
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant(.busy))

        let store = RoomStore(transport: transport, cache: cache)
        #expect(store.snapshot?.instanceId == "old-instance")
        #expect(store.lastEventID == "old-instance-1", "resume id comes from the cache")
        store.start()
        #expect(await waitUntil { store.source == .network })
        #expect(store.snapshot?.presence.personCount == 2)
        #expect(await waitUntil { store.connection == .live })

        // Debounced save reaches the cache.
        #expect(await waitUntil { cache.load()?.snapshot.instanceId == store.snapshot?.instanceId })
        store.stop()
    }

    @Test func offlineColdStartKeepsCacheAndSaysSince() async throws {
        let savedAt = Date(timeIntervalSince1970: 1_763_315_000)
        let cache = InMemorySnapshotCache(CachedSnapshot(savedAt: savedAt, snapshot: try TestFixtures.evening()))
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant(.offline))

        let store = RoomStore(transport: transport, cache: cache)
        store.start()
        #expect(await waitUntil { store.connection == .offline(since: savedAt) })
        #expect(store.snapshot != nil, "cached room stays visible offline")
        #expect(store.source == .cache(savedAt: savedAt))
        store.stop()
    }

    @Test func fileCacheRoundTripsAndRejectsCorruptData() throws {
        let cache = temporaryCache()
        #expect(cache.load() == nil)

        let entry = CachedSnapshot(savedAt: Date(timeIntervalSince1970: 1_763_316_000), snapshot: try TestFixtures.evening())
        try cache.save(entry)
        #expect(cache.load() == entry)

        try Data("{not json".utf8).write(to: cache.url)
        #expect(cache.load() == nil)
        #expect(!FileManager.default.fileExists(atPath: cache.url.path(percentEncoded: false)), "corrupt cache is removed")
    }

    @Test func fileCacheDiscardsOtherSchemaVersions() throws {
        let cache = temporaryCache()
        var room = try TestFixtures.evening()
        room.apiVersion = StateView.supportedAPIVersion + 1
        try cache.save(CachedSnapshot(savedAt: Date(), snapshot: room))
        #expect(cache.load() == nil)
    }

    @Test func coldStartLoadIsFast() throws {
        let cache = temporaryCache()
        try cache.save(CachedSnapshot(savedAt: Date(), snapshot: try TestFixtures.evening()))
        let clock = ContinuousClock()
        let elapsed = clock.measure {
            _ = RoomStore(transport: SilentTransport(), cache: cache)
        }
        // Generous bound; the point is "well inside one frame budget class".
        #expect(elapsed < .milliseconds(50), "took \(elapsed)")
    }
}

@Suite("Store with mock transport")
@MainActor
struct StoreIntegrationTests {
    @Test func sceneSelectionGoesThroughToConfirmed() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })

        let focus = SceneID("scene.focus_light")
        let id = store.send(.activateScene(focus))
        #expect(store.pending(.scene)?.id == id)
        #expect(store.intendedScene == focus, "intent shows before the room changes")

        #expect(await waitUntil { store.pending(.scene)?.phase == .confirmed })
        #expect(store.snapshot?.lighting.currentSceneId == focus)
        #expect(store.snapshot?.lighting.isConverged == true)
        #expect(store.snapshot?.lighting.lights.first { $0.id == LightID("lighting.desk") }?.observed.brightness == 100)
        store.stop()
    }

    @Test func rejectedCommandFailsWithoutChangingTheRoom() async throws {
        // The busy room has the light bar unreachable.
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant(.busy))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.snapshot != nil })
        let before = store.snapshot

        let bar = LightID("lighting.cleverio_bar")
        store.send(.setLightPower(bar, on: true))
        #expect(await waitUntil { store.pending(.lightPower(bar))?.phase == .failed(.rejected(reason: "light_unavailable")) })
        #expect(store.lastEventID == before?.eventID)
        #expect(store.snapshot?.lighting.lights == before?.lighting.lights)
        store.stop()
    }
}

@Suite("Store event handling")
@MainActor
struct StoreEventTests {
    /// Replays `api/events.txt` through a scripted transport.
    struct ScriptedTransport: LugnTransport {
        let initial: StateView
        let events: [RoomEvent]
        let recorder = Recorder()

        final class Recorder: Sendable {
            let lastEventID = Mutex<String??>(nil)
        }

        func fetchState() async throws(TransportError) -> StateView { initial }
        func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
            recorder.lastEventID.withLock { $0 = .some(lastEventID) }
            let events = self.events
            return AsyncThrowingStream { continuation in
                for event in events { continuation.yield(event) }
                // Keep the stream open, like a healthy server.
            }
        }
        func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck { throw .unreachable }
    }

    @Test func appliesSnapshotPatchesAndTracksEventID() async throws {
        let text = try TestFixtures.text("api/events.txt")
        var parser = SSEParser()
        let events = try SSELineSplitter.lines(of: text).compactMap { parser.feed($0) }.compactMap(RoomEvent.decode)
        guard case let .snapshot(initial)? = events.first else { Issue.record("no snapshot"); return }

        let transport = ScriptedTransport(initial: initial, events: Array(events.dropFirst()))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.lastEventID == "f1x7e5a3c0de-21" })
        let final = try TestFixtures.serverState()
        #expect(store.snapshot?.lighting == final.lighting)
        #expect(store.snapshot?.phone == final.phone)
        #expect(transport.recorder.lastEventID.withLock { $0 } == .some("f1x7e5a3c0de-7"), "stream resumes from the fetched state")
        #expect(store.connection == .live)
        store.stop()
    }

    @Test func ignoresPatchesFromAnotherInstance() async throws {
        let initial = try TestFixtures.serverState()
        var foreign = try TestFixtures.library.decode(StatePatch.self, "api/event-patch.json")
        foreign.instanceId = "someone-else"
        foreign.revision = 999
        let store = RoomStore(transport: ScriptedTransport(initial: initial, events: [.patch(foreign)]), cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        try? await Task.sleep(for: .milliseconds(50))
        #expect(store.snapshot == initial)
        store.stop()
    }

    @Test func unauthorizedStopsAndReportsOnce() async throws {
        struct Revoked: LugnTransport {
            func fetchState() async throws(TransportError) -> StateView { throw .unauthorized }
            func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> { AsyncThrowingStream { $0.finish() } }
            func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck { throw .unauthorized }
        }
        var calls = 0
        let store = RoomStore(transport: Revoked(), cache: InMemorySnapshotCache(), onUnauthorized: { calls += 1 })
        store.start()
        #expect(await waitUntil { calls == 1 })
        #expect(store.lastError == .unauthorized)
        try? await Task.sleep(for: .milliseconds(1200))
        #expect(calls == 1, "no retry loop against a revoked token")
        store.stop()
    }
}
