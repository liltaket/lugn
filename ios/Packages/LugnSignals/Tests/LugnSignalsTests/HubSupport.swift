import Foundation
import LugnKit
import Synchronization
@testable import LugnSignals

/// A scripted server. Each `post` takes the next scripted answer; when the
/// script is empty it applies everything.
actor FakeServer {
    enum Answer {
        case respond(@Sendable (PhoneObservationBatch) -> PhoneObservationResponse)
        case fail(TransportError)
    }

    private(set) var posts: [PhoneObservationBatch] = []
    private(set) var configCalls = 0
    private var script: [Answer] = []
    var config = PhoneConfigResponse(
        signals: ["app": true, "geofence": true, "power": true, "focus": true, "wakeAlarm": true, "motion": false, "network": false],
        maxObservationAgeSeconds: 21_600,
        maxBatchSize: 100
    )
    var configError: TransportError?
    var reachable = true
    /// Every post fails with `unreachable(.offline)` while set.
    var offline = false
    /// Each post waits this long first (a slow server); cancellable.
    var postDelay: Duration?
    let clock: ManualSignalClock

    init(clock: ManualSignalClock) {
        self.clock = clock
    }

    func enqueue(_ answers: Answer...) { script += answers }
    func setConfig(_ config: PhoneConfigResponse) { self.config = config }
    func setConfigError(_ error: TransportError?) { configError = error }
    func setOffline(_ offline: Bool) { self.offline = offline }
    func setPostDelay(_ delay: Duration?) { postDelay = delay }

    func post(_ batch: PhoneObservationBatch) async throws(TransportError) -> PhoneObservationResponse {
        posts.append(batch)
        if let postDelay {
            do { try await Task.sleep(for: postDelay) } catch { throw .unreachable(.unknown) }
        }
        if offline { throw .unreachable(.offline) }
        if !script.isEmpty {
            switch script.removeFirst() {
            case let .respond(make): return make(batch)
            case let .fail(error): throw error
            }
        }
        return PhoneObservationResponse(serverTime: clock.now, results: batch.observations.map { .init(eventId: $0.eventId, status: .applied) })
    }

    func fetchConfig() throws(TransportError) -> PhoneConfigResponse {
        configCalls += 1
        if let configError { throw configError }
        return config
    }

    var sentObservations: [PhoneObservation] { posts.flatMap(\.observations) }
}

struct FakeUploader: ObservationUploader {
    let server: FakeServer

    func config() async throws(TransportError) -> PhoneConfigResponse {
        try await server.fetchConfig()
    }

    func post(_ batch: PhoneObservationBatch) async throws(TransportError) -> PhoneObservationResponse {
        try await server.post(batch)
    }

    func answers() async -> Bool { await server.reachable }
}

final class FakeLink: ServerLink {
    private let paired: Mutex<PairedServer?>
    let server: FakeServer

    init(server: FakeServer, deviceId: String? = "dev_aaaaaaaaaaaaaaaa") {
        self.server = server
        paired = Mutex(deviceId.map { PairedServer(deviceId: $0, host: "lugn.local:8789", isLocalNetwork: true) })
    }

    func pair(_ deviceId: String?) {
        paired.withLock { $0 = deviceId.map { PairedServer(deviceId: $0, host: "lugn.local:8789", isLocalNetwork: true) } }
    }

    func current() -> (server: PairedServer, uploader: any ObservationUploader)? {
        guard let paired = paired.withLock({ $0 }) else { return nil }
        return (paired, FakeUploader(server: server))
    }
}

/// A source the test drives by hand.
final class ManualSource: SignalSource {
    let signal: SignalID
    private let emitter = Mutex<(@Sendable (SourceOutput) async -> Bool)?>(nil)
    private let snapshotValue = Mutex<PhoneObservation.Payload?>(nil)
    private let starts = Mutex(0)
    private let preferences = Mutex<SignalPreferences?>(nil)

    init(_ signal: SignalID) { self.signal = signal }

    var isRunning: Bool { emitter.withLock { $0 != nil } }
    var startCount: Int { starts.withLock { $0 } }
    var lastPreferences: SignalPreferences? { preferences.withLock { $0 } }

    func setSnapshot(_ payload: PhoneObservation.Payload?) { snapshotValue.withLock { $0 = payload } }

    func start(emit: @escaping @Sendable (SourceOutput) async -> Bool) async {
        emitter.withLock { $0 = emit }
        starts.withLock { $0 += 1 }
    }

    func stop() async { emitter.withLock { $0 = nil } }

    func snapshot(reason: WakeReason) async -> ObservationDraft? {
        snapshotValue.withLock { $0 }.map { ObservationDraft(observedAt: Date(), payload: $0, wake: reason) }
    }

    func apply(_ preferences: SignalPreferences) async { self.preferences.withLock { $0 = preferences } }

    @discardableResult
    func emit(_ output: SourceOutput) async -> Bool {
        guard let emit = emitter.withLock({ $0 }) else { return false }
        return await emit(output)
    }
}
