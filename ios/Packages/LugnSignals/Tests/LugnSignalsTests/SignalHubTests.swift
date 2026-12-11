import Foundation
import Synchronization
import LugnKit
import Testing
@testable import LugnSignals

@Suite("SignalHub")
struct SignalHubTests {
    let directory = temporaryDirectory()
    let clock = ManualSignalClock()
    let ids = SequentialIDs()
    let server: FakeServer
    let link: FakeLink

    init() {
        server = FakeServer(clock: clock)
        link = FakeLink(server: server)
    }

    func makeHub(environment: EnvironmentSnapshot = EnvironmentSnapshot(location: .always, preciseLocation: true)) -> SignalHub {
        SignalHub(
            files: .init(directory: directory),
            link: link,
            environment: StaticEnvironment(environment),
            clock: clock,
            configuration: HubConfiguration(coalescingWindow: .seconds(1), heartbeatInterval: .seconds(300)),
            sessionId: "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d",
            makeID: ids.make
        )
    }

    func enabledHub(_ sources: [ManualSource] = []) async -> SignalHub {
        let hub = makeHub()
        for source in sources { await hub.register(source) }
        await hub.setEnabled(true)
        return hub
    }

    // MARK: Heartbeat

    @Test func aWakeSendsAHeartbeatWithTheLocalReport() async throws {
        let hub = await enabledHub()
        await hub.handleWake(.foreground)
        let sent = await server.sentObservations
        #expect(sent.last?.payload == .app(state: .foreground))
        let status = await hub.status()
        let report = try #require(status.lastHeartbeat)
        #expect(report.wakeReason == .foreground)
        #expect(report.environment.location == .always)
        #expect(report.signals[.app] == true)
        // The report stays on the phone, attached to the log entry.
        let entry = try #require(status.activity.first { $0.signal == .app && $0.heartbeat?.wakeReason == .foreground })
        if case .delivered(.applied, _, _) = entry.status {} else { Issue.record("expected delivered, got \(entry.status)") }
    }

    @Test func aRegionWakeWhileOpenReportsForeground() async throws {
        let hub = SignalHub(
            files: .init(directory: directory), link: link,
            environment: StaticEnvironment(EnvironmentSnapshot(location: .always, isForeground: true)),
            clock: clock, sessionId: "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d", makeID: ids.make
        )
        await hub.setEnabled(true)
        await hub.handleWake(.geofence)
        #expect(await server.sentObservations.last?.payload == .app(state: .foreground))
    }

    @Test func aNewPairingIsAnnouncedOnRefresh() async throws {
        let hub = await enabledHub()
        let posts = await server.posts.count
        await hub.refresh()
        #expect(await server.posts.count == posts) // same pairing: nothing new
        link.pair("dev_cccccccccccccccc")
        await hub.refresh()
        #expect(await server.posts.count == posts + 1)
    }

    @Test func backgroundWakesReportHeartbeatState() async throws {
        let hub = makeHub(environment: EnvironmentSnapshot(location: .always, isForeground: false))
        await hub.setEnabled(true)
        await hub.handleWake(.backgroundRefresh)
        #expect(await server.sentObservations.last?.payload == .app(state: .heartbeat))
        await hub.handleWake(.background)
        #expect(await server.sentObservations.last?.payload == .app(state: .background))
    }

    @Test func nothingIsCollectedUntilTheUserOptsIn() async throws {
        let hub = makeHub()
        await hub.handleWake(.foreground)
        #expect(await server.posts.isEmpty)
        #expect(await server.configCalls == 0)
        #expect(await hub.status().blockers[.app] == .masterOff)
    }

    @Test func nothingIsCollectedWhenNotPaired() async throws {
        link.pair(nil)
        let hub = await enabledHub()
        await hub.handleWake(.foreground)
        #expect(await server.posts.isEmpty)
        #expect(await hub.status().queue.depth == 0)
        #expect(await hub.status().blockers[.geofence] == .notPaired)
    }

    // MARK: Flags

    @Test func serverDisabledSignalsAreNotCollectedAndSkipsAreLogged() async throws {
        await server.setConfig(PhoneConfigResponse(signals: ["app": true, "power": false, "geofence": true, "network": false], maxObservationAgeSeconds: 21_600, maxBatchSize: 100))
        let power = ManualSource(.power)
        power.setSnapshot(.power(charging: true, batteryLevel: 0.5))
        let hub = await enabledHub([power])
        // The first wake fetched the config, which stopped the power source.
        #expect(power.isRunning == false)
        #expect(await hub.status().blockers[.power] == .disabledOnServer)
        #expect(await server.sentObservations.allSatisfy { $0.signal != .power })
        // A late event from the stopped source is skipped and logged.
        await hub.receive(.observation(draft(.power(charging: false, batteryLevel: 0.4), at: clock.now, wake: .live)))
        let skip = await hub.status().activity.first { $0.signal == .power }
        #expect(skip?.status == .skipped(.disabledOnServer))
    }

    @Test func turningASignalOffStopsItAndPurgesItsQueue() async throws {
        await server.enqueue(.fail(.unreachable(.offline)))
        let power = ManualSource(.power)
        let hub = await enabledHub([power])
        #expect(power.isRunning)
        await power.emit(.observation(draft(.power(charging: true, batteryLevel: 0.3), at: clock.now, wake: .live)))
        #expect(await hub.queue.snapshot().pending.contains { $0.signal == .power })
        await hub.setSignal(.power, on: false)
        #expect(power.isRunning == false)
        #expect(await hub.queue.snapshot().pending.contains { $0.signal == .power } == false)
        let purged = await hub.status().activity.first { $0.signal == .power }
        #expect(purged?.status == .purged(.disabledLocally))
    }

    @Test func anIgnoredSignalDisabledAnswerRefetchesTheConfig() async throws {
        let hub = await enabledHub()
        let before = await server.configCalls
        await server.enqueue(.respond { batch in
            PhoneObservationResponse(serverTime: Date(), results: batch.observations.map { .init(eventId: $0.eventId, status: .ignored, reason: "signal_disabled") })
        })
        await hub.handleWake(.backgroundRefresh)
        #expect(await server.configCalls == before + 1)
    }

    @Test func geofenceNeedsAHomeAndLocationPermission() async throws {
        let geofence = ManualSource(.geofence)
        let hub = makeHub(environment: EnvironmentSnapshot(location: .denied))
        await hub.register(geofence)
        await hub.setEnabled(true)
        #expect(await hub.status().blockers[.geofence] == .needsHome)
        await hub.setHome(HomeZone(latitude: 59.33, longitude: 18.06, radius: 40))
        #expect(await hub.status().preferences.home?.radius == HomeZone.minimumRadius)
        #expect(await hub.status().blockers[.geofence] == .needsPermission)
        #expect(geofence.isRunning == false)
    }

    // MARK: Geofence flow

    @Test func aGeofenceEventIsDurableAndFlushedAtOnceWithAHeartbeat() async throws {
        let geofence = ManualSource(.geofence)
        let hub = await enabledHub([geofence])
        await hub.setHome(HomeZone(latitude: 59.33, longitude: 18.06))
        #expect(geofence.isRunning)
        #expect(geofence.lastPreferences?.home != nil)
        let postsBefore = await server.posts.count
        await geofence.emit(.observation(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now, wake: .geofence)))
        let posts = await server.posts
        #expect(posts.count == postsBefore + 1)
        let batch = try #require(posts.last)
        #expect(batch.sessionId == "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d")
        #expect(batch.observations.map(\.payload) == [.geofence(zoneId: "home", transition: .exit), .app(state: .foreground)]) // app is open in this environment
        #expect(batch.observations.map(\.sequence) == batch.observations.map(\.sequence).sorted())
        #expect(await hub.status().lastWake?.reason == .geofence)
    }

    @Test func offlineGeofenceEventsAreKeptAndSentInOrderLater() async throws {
        let geofence = ManualSource(.geofence)
        let hub = await enabledHub([geofence])
        await hub.setHome(HomeZone(latitude: 59.33, longitude: 18.06))
        await server.setOffline(true)
        await geofence.emit(.observation(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now, wake: .geofence)))
        clock.advance(by: 30)
        await geofence.emit(.observation(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now, wake: .geofence)))
        #expect(await hub.queue.snapshot().pending.filter { $0.signal == .geofence }.count == 2)
        await server.setOffline(false)
        await hub.handleWake(.foreground)
        let sent = await server.posts.last?.observations.filter { $0.signal == .geofence }.map(\.payload)
        #expect(sent == [.geofence(zoneId: "home", transition: .exit), .geofence(zoneId: "home", transition: .enter)])
        #expect(await hub.queue.snapshot().depth == 0)
    }

    // MARK: Backoff and triggers

    @Test func aLiveEventWaitsForTheTransportBackoffButAWakeDoesNot() async throws {
        let power = ManualSource(.power)
        let hub = await enabledHub([power])
        await server.enqueue(.fail(.unreachable(.offline)))
        await hub.handleWake(.backgroundRefresh)
        let failedPosts = await server.posts.count
        // Coalesced flush of a live change: still inside the 15 s backoff.
        await power.emit(.observation(draft(.power(charging: true, batteryLevel: 0.2), at: clock.now, wake: .live)))
        let outcome = await hub.flush(.coalesced)
        guard case .waiting(_, .transport) = outcome.stop else { Issue.record("expected waiting, got \(outcome)"); return }
        #expect(await server.posts.count == failedPosts)
        // A reachability change brings new information: send now.
        await hub.handleWake(.reachability)
        #expect(await server.posts.count == failedPosts + 1)
        #expect(await hub.queue.snapshot().depth == 0)
    }

    @Test func theRetryTimerFiresAtTheBackoffDeadline() async throws {
        let hub = await enabledHub()
        await server.enqueue(.fail(.server(status: 503, code: nil)))
        await hub.handleWake(.backgroundRefresh)
        let posts = await server.posts.count
        #expect(await hub.queue.snapshot().depth == 1)
        await waitForSleepers(1)
        clock.advance(by: 14)
        #expect(await server.posts.count == posts)
        clock.advance(by: 1)
        #expect(await eventually { await server.posts.count == posts + 1 })
        #expect(await eventually { await hub.queue.snapshot().depth == 0 })
    }

    @Test func rateLimitBlocksEvenAManualFlush() async throws {
        let hub = await enabledHub()
        await server.enqueue(.fail(.rateLimited(retryAfter: 120)))
        await hub.handleWake(.foreground)
        let outcome = await hub.flush(.manual)
        guard case let .waiting(until, .rateLimited) = outcome.stop else { Issue.record("expected 429 wait, got \(outcome)"); return }
        #expect(until.timeIntervalSince(clock.now) == 120)
    }

    @Test func unauthorizedHaltsAndANewPairingStartsOver() async throws {
        let hub = await enabledHub()
        await server.enqueue(.fail(.unauthorized))
        await hub.handleWake(.backgroundRefresh)
        let posts = await server.posts.count
        await hub.handleWake(.foreground)
        #expect(await server.posts.count == posts)
        #expect(await hub.status().queue.halted == .unauthorized)
        link.pair("dev_bbbbbbbbbbbbbbbb")
        await hub.handleWake(.foreground)
        #expect(await hub.status().queue.halted == nil)
        #expect(await server.posts.count == posts + 1)
        // Only the new pairing's heartbeat went out; the old queue was discarded.
        #expect(await server.posts.last?.observations.count == 1)
    }

    @Test func aConfig401AlsoHalts() async throws {
        await server.setConfigError(.unauthorized)
        let hub = await enabledHub()
        let outcome = await hub.flush(.manual)
        #expect(outcome.stop == .halted(.unauthorized))
        #expect(await server.posts.isEmpty)
    }

    @Test func nonUrgentEventsAreCoalescedIntoOneBatch() async throws {
        let power = ManualSource(.power)
        let hub = await enabledHub([power])
        let posts = await server.posts.count
        await power.emit(.observation(draft(.power(charging: true, batteryLevel: 0.2), at: clock.now, wake: .live)))
        await power.emit(.observation(draft(.power(charging: false, batteryLevel: 0.2), at: clock.now, wake: .live)))
        #expect(await server.posts.count == posts)
        await waitForSleepers(1)
        clock.advance(by: 1)
        #expect(await eventually { await server.posts.count == posts + 1 })
        #expect(await server.posts.last?.observations.map(\.payload) == [
            .power(charging: true, batteryLevel: 0.2), .power(charging: false, batteryLevel: 0.2),
        ])
        withExtendedLifetime(hub) {} // sources hold the hub weakly
    }

    @Test func clearingTheLogKeepsTheQueue() async throws {
        let hub = await enabledHub()
        await server.enqueue(.fail(.unreachable(.offline)))
        await hub.handleWake(.backgroundRefresh)
        #expect(await hub.status().activity.isEmpty == false)
        await hub.clearLog()
        #expect(await hub.status().activity.isEmpty)
        #expect(await hub.status().queue.depth == 1)
        await hub.clearQueue()
        #expect(await hub.status().queue.depth == 0)
    }

    @Test func aDowngradeFromAlwaysIsNoticedOnTheNextWake() async throws {
        let environment = MutableEnvironment(EnvironmentSnapshot(location: .always))
        let hub = SignalHub(files: .init(directory: directory), link: link, environment: environment, clock: clock, sessionId: "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d", makeID: ids.make)
        await hub.setEnabled(true)
        #expect(await hub.status().locationDowngraded == false)
        environment.set(EnvironmentSnapshot(location: .whenInUse))
        await hub.handleWake(.backgroundLaunch)
        #expect(await hub.status().locationDowngraded)
        #expect(await hub.status().lastHeartbeat?.locationDowngraded == true)
    }

    // MARK: Opted out and background

    @Test func optedOutWakesStartNoTimerAndRequestNoRefresh() async throws {
        let refresh = RecordingRefresh()
        let hub = SignalHub(files: .init(directory: directory), link: link, environment: StaticEnvironment(EnvironmentSnapshot(location: .always)),
                            refresh: refresh, clock: clock, sessionId: "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d", makeID: ids.make)
        await hub.handleWake(.foreground)
        await hub.handleWake(.background)
        await hub.handleWake(.backgroundRefresh)
        try await Task.sleep(for: .milliseconds(50))
        #expect(clock.sleeperCount == 0, "no heartbeat timer while opted out")
        #expect(refresh.calls.contains("schedule") == false)
        #expect(await server.posts.isEmpty)
        #expect(await server.configCalls == 0)
    }

    @Test func optingOutStopsTheHeartbeatAndCancelsTheRefresh() async throws {
        let refresh = RecordingRefresh()
        let hub = SignalHub(files: .init(directory: directory), link: link, environment: StaticEnvironment(EnvironmentSnapshot(location: .always)),
                            refresh: refresh, clock: clock, sessionId: "5d0c4b9a-8e7f-4a6b-9c1d-2e3f4a5b6c7d", makeID: ids.make)
        await hub.setEnabled(true)
        await hub.handleWake(.foreground)
        await waitForSleepers(1)
        await hub.handleWake(.background)
        #expect(refresh.calls.last == "schedule")
        await hub.handleWake(.foreground)
        await waitForSleepers(1)
        await hub.setEnabled(false)
        #expect(await eventually { clock.sleeperCount == 0 })
        #expect(refresh.calls.last == "cancel")
    }

    @Test func aFailedBackgroundSendStaysQueuedWithoutATimer() async throws {
        let hub = makeHub(environment: EnvironmentSnapshot(location: .always, isForeground: false))
        await hub.setEnabled(true)
        await server.enqueue(.fail(.server(status: 503, code: nil)))
        await hub.handleWake(.backgroundRefresh)
        #expect(await hub.queue.snapshot().depth == 1)
        try await Task.sleep(for: .milliseconds(50))
        #expect(clock.sleeperCount == 0, "the next wake sends it")
    }

    @Test func cancellingAFlushCancelsTheRequestInFlight() async throws {
        let hub = await enabledHub()
        await server.setPostDelay(.seconds(30))
        #expect(await hub.ingest(draft(.app(state: .foreground), at: clock.now, wake: .manual)))
        let started = ContinuousClock.now
        let flush = Task { await hub.flush(.manual) }
        #expect(await eventually { await server.posts.count >= 2 })
        flush.cancel()
        _ = await flush.value
        #expect(ContinuousClock.now - started < .seconds(5))
        #expect(await hub.queue.snapshot().depth >= 1, "the event stays queued")
    }

    @Test func theSignalsDirectoryIsExcludedFromBackup() throws {
        let directory = temporaryDirectory()
        try Data("{}".utf8).write(to: directory.appending(path: "preferences.json"))
        SignalHub.Files.excludeFromBackup(directory)
        #expect(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    }

    // MARK: Helpers

    func waitForSleepers(_ count: Int) async {
        _ = await eventually { clock.sleeperCount >= count }
    }
}

/// Polls until `condition` holds (real time, bounded).
func eventually(timeout: Duration = .seconds(2), _ condition: () async -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return await condition()
}

final class MutableEnvironment: DeviceEnvironment, @unchecked Sendable {
    private let lock = NSLock()
    private var value: EnvironmentSnapshot
    init(_ value: EnvironmentSnapshot) { self.value = value }
    func set(_ value: EnvironmentSnapshot) { lock.withLock { self.value = value } }
    func snapshot() async -> EnvironmentSnapshot { lock.withLock { value } }
}

final class RecordingRefresh: RefreshScheduler {
    private let log = Mutex<[String]>([])
    var calls: [String] { log.withLock { $0 } }
    func schedule() { log.withLock { $0.append("schedule") } }
    func cancel() { log.withLock { $0.append("cancel") } }
}
