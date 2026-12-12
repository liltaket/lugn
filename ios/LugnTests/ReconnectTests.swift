import Foundation
import LugnKit
import Synchronization
import Testing

/// Answers `/state` from a fixture and plays a script on every event stream,
/// recording each request.
final class RecordingTransport: LugnTransport {
    struct Log {
        var states = 0
        var streams: [(lastEventID: String?, at: ContinuousClock.Instant)] = []
        var requests: Int { states + streams.count }
    }

    let initial: StateView
    /// Events of each stream, each after its delay.
    let script: [(delay: Duration, event: RoomEvent)]
    /// How long a stream stays open after its script, then ends normally.
    let holdOpen: Duration
    let stateFails: Bool
    let sendDelay: Duration
    private let storage = Mutex(Log())

    init(initial: StateView, script: [(delay: Duration, event: RoomEvent)] = [], holdOpen: Duration = .zero, stateFails: Bool = false, sendDelay: Duration = .zero) {
        self.initial = initial
        self.script = script
        self.holdOpen = holdOpen
        self.stateFails = stateFails
        self.sendDelay = sendDelay
    }

    var log: Log { storage.withLock { $0 } }

    func fetchState() async throws(TransportError) -> StateView {
        storage.withLock { $0.states += 1 }
        if stateFails { throw .unreachable }
        return initial
    }

    func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
        storage.withLock { $0.streams.append((lastEventID, .now)) }
        let script = self.script
        let holdOpen = self.holdOpen
        return AsyncThrowingStream { continuation in
            let task = Task {
                for step in script {
                    try? await Task.sleep(for: step.delay)
                    continuation.yield(step.event)
                }
                try? await Task.sleep(for: holdOpen)
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck {
        try? await Task.sleep(for: sendDelay)
        throw .unreachable
    }
}

/// Counts cache writes.
final class CountingCache: SnapshotCache {
    private let storage = Mutex<(entry: CachedSnapshot?, writes: Int)>((nil, 0))

    var writes: Int { storage.withLock { $0.writes } }
    func load() -> CachedSnapshot? { storage.withLock { $0.entry } }
    func save(_ entry: CachedSnapshot) throws { storage.withLock { $0 = (entry, $0.writes + 1) } }
    func clear() { storage.withLock { $0.entry = nil } }
}

@Suite("Reconnect policy")
@MainActor
struct ReconnectTests {
    /// The measured storm: a stream that ends at once was reopened every
    /// 250 ms, each time with a new `GET /state`.
    @Test func streamThatEndsAtOnceBacksOff() async throws {
        let state = try TestFixtures.serverState()
        let transport = RecordingTransport(initial: state, script: [(.zero, .snapshot(state))])
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        try await Task.sleep(for: .milliseconds(1600))
        store.stop()
        // Attempts at 0 s and 1 s (backoff 1 s, then 2 s): at most 4 requests.
        #expect(transport.log.requests <= 4, "\(transport.log.requests) requests in 1.6 s")
        #expect(store.connection != .live)
    }

    @Test func healthyStreamEndResumesWithoutFetchingState() async throws {
        let state = try TestFixtures.serverState()
        let transport = RecordingTransport(initial: state, script: [(.zero, .snapshot(state))], holdOpen: .milliseconds(150))
        let policy = ReconnectPolicy(healthyStreamAfter: .milliseconds(100), rotationDelay: .milliseconds(50))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache(), reconnect: policy)
        store.start()
        #expect(await waitUntil { transport.log.streams.count >= 3 })
        store.stop()
        let log = transport.log
        #expect(log.states == 1, "only the first connection fetches /state")
        #expect(log.streams.dropFirst().allSatisfy { $0.lastEventID == state.eventID })
    }

    @Test func serverRetryIsHonoured() async throws {
        let state = try TestFixtures.serverState()
        let transport = RecordingTransport(
            initial: state,
            script: [(.zero, .retry(.milliseconds(700))), (.zero, .snapshot(state))],
            holdOpen: .milliseconds(150)
        )
        let policy = ReconnectPolicy(healthyStreamAfter: .milliseconds(100), rotationDelay: .milliseconds(10))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache(), reconnect: policy)
        store.start()
        #expect(await waitUntil { transport.log.streams.count >= 2 })
        store.stop()
        let streams = transport.log.streams
        // 150 ms open, then the server's 700 ms instead of 10 ms.
        #expect(streams[1].at - streams[0].at >= .milliseconds(800))
    }

    @Test func failureBackoffDoublesToASparseCap() {
        let policy = ReconnectPolicy.standard
        #expect(policy.delay(afterFailures: 1) == .seconds(1))
        #expect(policy.delay(afterFailures: 2) == .seconds(2))
        #expect(policy.delay(afterFailures: 3) == .seconds(4))
        #expect(policy.delay(afterFailures: 9) == .seconds(256))
        #expect(policy.delay(afterFailures: 10) == .seconds(300))
        #expect(policy.delay(afterFailures: 10_000) == .seconds(300))
        // The server's `retry:` is a floor, not a cap.
        #expect(policy.delay(afterFailures: 1, serverRetry: .seconds(5)) == .seconds(5))
        #expect(policy.delay(afterFailures: 5, serverRetry: .seconds(5)) == .seconds(16))
    }

    @Test func retryNowEndsTheWait() async throws {
        let transport = RecordingTransport(initial: try TestFixtures.serverState(), stateFails: true)
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache(), reconnect: ReconnectPolicy(initialBackoff: .seconds(30)))
        store.start()
        #expect(await waitUntil { transport.log.states == 1 })
        try await Task.sleep(for: .milliseconds(50))
        #expect(transport.log.states == 1)
        store.retryNow()
        #expect(await waitUntil(timeout: .seconds(1)) { transport.log.states == 2 })
        store.stop()
    }

    @Test func liveTurnsStaleWithoutATicker() async throws {
        let state = try TestFixtures.serverState()
        let transport = RecordingTransport(initial: state, script: [(.zero, .snapshot(state))], holdOpen: .seconds(60))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache(), staleAfter: 0.3)
        store.start()
        #expect(await waitUntil { store.connection == .live })
        #expect(await waitUntil(timeout: .seconds(2)) {
            if case .stale = store.connection { true } else { false }
        })
        store.stop()
    }

    @Test func commandTurnsSlowFailsAndExpiresWithoutATicker() async throws {
        let state = try TestFixtures.serverState()
        let transport = RecordingTransport(initial: state, script: [(.zero, .snapshot(state))], holdOpen: .seconds(60), sendDelay: .seconds(60))
        let timing = CommandTiming(slowAfter: 0.2, failAfter: 0.5, confirmedLinger: 0.2, failedLinger: 0.3)
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache(), timing: timing)
        store.start()
        #expect(await waitUntil { store.connection == .live })
        store.send(.activateScene(SceneID("scene.focus_light")))
        #expect(await waitUntil { store.pending(.scene)?.phase == .slow })
        #expect(await waitUntil { store.pending(.scene)?.phase == .failed(.timedOut) })
        #expect(await waitUntil { store.pending(.scene) == nil })
        store.stop()
    }

    @Test func cacheWritesAreRateLimitedAndFlushedOnStop() async throws {
        let state = try TestFixtures.serverState()
        var second = state
        second.revision += 1
        var third = second
        third.revision += 1
        let transport = RecordingTransport(
            initial: state,
            script: [(.zero, .snapshot(state)), (.milliseconds(500), .snapshot(second)), (.milliseconds(500), .snapshot(third))],
            holdOpen: .seconds(60)
        )
        let cache = CountingCache()
        let store = RoomStore(transport: transport, cache: cache, cacheWriteInterval: .seconds(10))
        store.start()
        #expect(await waitUntil { cache.writes == 1 })
        #expect(await waitUntil { store.snapshot?.revision == third.revision })
        try await Task.sleep(for: .milliseconds(500))
        #expect(cache.writes == 1, "one write per interval")
        store.stop()
        #expect(cache.writes == 2)
        #expect(cache.load()?.snapshot.revision == third.revision, "stop writes the newest state")
    }
}

@Suite("SSE retry field")
struct SSERetryTests {
    @Test func standaloneRetrySetsTheReconnectionTime() {
        var parser = SSEParser()
        #expect(parser.feed("retry: 5000") == nil)
        #expect(parser.feed("") == nil, "no data, no message")
        #expect(parser.reconnectionTime == 5000)
        _ = parser.feed("retry: 5s")
        #expect(parser.reconnectionTime == 5000, "not all digits: ignored")
    }

    @Test func liveTransportReportsTheServerRetry() async throws {
        let host = "retry.test"
        let body = try TestFixtures.library.data("api/events.txt")
        StubURLProtocol.register(host: host) { _, _ in
            .init(status: 200, headers: ["Content-Type": "text/event-stream"], body: body)
        }
        let live = LiveTransport(configuration: .init(baseURL: URL(string: "https://\(host):8789")!, token: "t"), session: StubURLProtocol.session())
        var events: [RoomEvent] = []
        for try await event in live.events(lastEventID: nil) { events.append(event) }
        #expect(events.first == .retry(.milliseconds(5000)))
        guard events.count > 1, case .snapshot = events[1] else {
            Issue.record("expected a snapshot after retry, got \(events)")
            return
        }
    }
}
