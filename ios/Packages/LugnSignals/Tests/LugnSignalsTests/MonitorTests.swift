import Foundation
import LugnKit
import Synchronization
import Testing
@testable import LugnSignals

@Suite("Geofence")
struct GeofenceTests {
    let date = Date(timeIntervalSince1970: 1_794_853_683)

    func event(_ state: GeofenceSystemEvent.State, id: String = "home") -> GeofenceSystemEvent {
        GeofenceSystemEvent(identifier: id, state: state, date: date)
    }

    @Test func mapsSatisfiedToEnterAndUnsatisfiedToExit() {
        #expect(GeofenceMonitor.decide(event(.satisfied), monitoredZoneID: "home", lastReported: nil, awaitingInitial: false) == .send(.enter, initial: false))
        #expect(GeofenceMonitor.decide(event(.unsatisfied), monitoredZoneID: "home", lastReported: .enter, awaitingInitial: false) == .send(.exit, initial: false))
    }

    @Test func dropsUnknownUnmonitoredRepeatsAndForeignZones() {
        #expect(GeofenceMonitor.decide(event(.unknown), monitoredZoneID: "home", lastReported: nil, awaitingInitial: true) == .skip(.unknownState))
        #expect(GeofenceMonitor.decide(event(.unmonitored), monitoredZoneID: "home", lastReported: nil, awaitingInitial: false) == .skip(.unknownState))
        #expect(GeofenceMonitor.decide(event(.satisfied), monitoredZoneID: "home", lastReported: .enter, awaitingInitial: false) == .skip(.sameState))
        #expect(GeofenceMonitor.decide(event(.satisfied, id: "old"), monitoredZoneID: "home", lastReported: nil, awaitingInitial: false) == .skip(.unknownState))
    }

    @Test func theFirstDeterminationIsSentAndMarkedInitial() {
        #expect(GeofenceMonitor.decide(event(.satisfied), monitoredZoneID: "home", lastReported: nil, awaitingInitial: true) == .send(.enter, initial: true))
    }

    @Test func homeZoneRadiusIsAtLeast100Metres() {
        #expect(HomeZone(latitude: 59, longitude: 18, radius: 20).radius == 100)
        #expect(HomeZone(latitude: 59, longitude: 18, radius: 150).radius == 150)
        #expect(HomeZone(latitude: 59, longitude: 18, radius: .nan).radius == HomeZone.defaultRadius)
        #expect(HomeZone(latitude: 59, longitude: 18).isValid)
        #expect(HomeZone(id: "Hem!", latitude: 59, longitude: 18).isValid == false)
    }

    @Test func monitorEmitsEdgesDedupesAndSurvivesARelaunch() async throws {
        let directory = temporaryDirectory()
        let stateURL = directory.appending(path: "geofence.json")
        let system = ScriptedGeofenceSystem()
        let monitor = GeofenceMonitor(system: system, stateURL: stateURL)
        let outputs = Collected()
        await monitor.apply(SignalPreferences(enabled: true, home: HomeZone(latitude: 59.33, longitude: 18.06)))
        await monitor.start { outputs.add($0) }
        #expect(system.calls == ["active true", "monitor home"])

        for state: GeofenceSystemEvent.State in [.unknown, .satisfied, .satisfied, .unsatisfied] {
            system.send(GeofenceSystemEvent(identifier: "home", state: state, date: date, diagnostics: state == .unknown ? ["insufficientlyInUse"] : []))
        }
        #expect(await eventually { outputs.count == 6 })
        let drafts = outputs.drafts
        #expect(drafts.map(\.payload) == [.geofence(zoneId: "home", transition: .enter), .geofence(zoneId: "home", transition: .exit)])
        #expect(drafts.map(\.note) == [.initialDetermination, nil])
        #expect(drafts.allSatisfy { $0.wake == .geofence && $0.observedAt == date })
        #expect(outputs.skips.map(\.reason) == [.unknownState, .sameState])
        #expect(outputs.diagnostics == [["insufficientlyInUse"], []])

        // Relaunch: same zone, no re-add, dedupe state kept.
        let system2 = ScriptedGeofenceSystem()
        let relaunched = GeofenceMonitor(system: system2, stateURL: stateURL)
        let outputs2 = Collected()
        await relaunched.apply(SignalPreferences(enabled: true, home: HomeZone(latitude: 59.33, longitude: 18.06)))
        await relaunched.start { outputs2.add($0) }
        #expect(system2.calls == ["active true"])
        system2.send(GeofenceSystemEvent(identifier: "home", state: .unsatisfied, date: date))
        system2.send(GeofenceSystemEvent(identifier: "home", state: .satisfied, date: date))
        #expect(await eventually { outputs2.drafts.count == 1 })
        #expect(outputs2.drafts.first?.payload == .geofence(zoneId: "home", transition: .enter))
        #expect(outputs2.drafts.first?.note == nil)
    }

    @Test func stoppingRemovesTheCondition() async {
        let system = ScriptedGeofenceSystem()
        let monitor = GeofenceMonitor(system: system, stateURL: temporaryDirectory().appending(path: "g.json"))
        await monitor.apply(SignalPreferences(enabled: true, home: HomeZone(latitude: 59.33, longitude: 18.06)))
        await monitor.start { _ in true }
        await monitor.stop()
        #expect(system.calls == ["active true", "monitor home", "monitor nil", "active false"])
    }

    /// When In Use → Always: the hub's refresh re-applies the preferences,
    /// and that re-declares the service session (the system picks `.always`).
    @Test func aPermissionRefreshReDeclaresTheSession() async {
        let system = ScriptedGeofenceSystem()
        let monitor = GeofenceMonitor(system: system, stateURL: temporaryDirectory().appending(path: "g.json"))
        let preferences = SignalPreferences(enabled: true, home: HomeZone(latitude: 59.33, longitude: 18.06))
        await monitor.apply(preferences)
        await monitor.start { _ in true }
        await monitor.apply(preferences)
        #expect(system.calls == ["active true", "monitor home", "active true"])
    }

    @Test func anEdgeThatWasNotQueuedIsSentAgain() async {
        let system = ScriptedGeofenceSystem()
        let monitor = GeofenceMonitor(system: system, stateURL: temporaryDirectory().appending(path: "g.json"))
        let outputs = Collected()
        let writes = Mutex(0)
        await monitor.apply(SignalPreferences(enabled: true, home: HomeZone(latitude: 59.33, longitude: 18.06)))
        await monitor.start { output in
            outputs.add(output)
            guard case .observation = output else { return true }
            // The first queue write fails (disk full, locked file).
            return writes.withLock { $0 += 1; return $0 > 1 }
        }
        system.send(event(.satisfied))
        system.send(event(.satisfied))
        #expect(await eventually { outputs.drafts.count == 2 })
        #expect(outputs.drafts.map(\.note) == [.initialDetermination, .initialDetermination])
        #expect(outputs.skips.isEmpty)
    }
}

@Suite("Power and network")
struct PowerNetworkTests {
    @Test func unknownPowerIsSkippedNotSent() {
        let date = Date()
        let output = PowerMonitor.output(PowerReading(charging: nil, level: nil), at: date, wake: .live)
        #expect(output == .skipped(SkippedDraft(signal: .power, reason: .unknownState, wake: .live, at: date)))
        let known = PowerMonitor.output(PowerReading(charging: true, level: 0.62), at: date, wake: .live)
        #expect(known == .observation(ObservationDraft(observedAt: date, payload: .power(charging: true, batteryLevel: 0.62), wake: .live)))
    }

    @Test func reachabilityFiresWhenTheNetworkReturnsOrChanges() async {
        let monitor = NetworkMonitor(sensor: FixedPathSensor(nil), probe: { true }, onReachability: {})
        #expect(await monitor.observe(PathReading(satisfied: true, kind: .wifi)) == false) // first reading
        #expect(await monitor.observe(PathReading(satisfied: true, kind: .wifi)) == false)
        #expect(await monitor.observe(PathReading(satisfied: false, kind: .none)) == false)
        #expect(await monitor.observe(PathReading(satisfied: true, kind: .wifi)) == true)
        #expect(await monitor.observe(PathReading(satisfied: true, kind: .cellular)) == true)
    }

    @Test func snapshotsJudgeTheHomeNetworkAndGraceNone() async {
        let clock = ManualSignalClock()
        let sensor = FixedPathSensor(PathReading(satisfied: true, kind: .wifi))
        let monitor = NetworkMonitor(sensor: sensor, clock: clock, probe: { true }, onReachability: {})
        #expect(await monitor.snapshot(reason: .foreground)?.payload == .network(kind: .wifi, homeNetwork: true))

        let remote = NetworkMonitor(sensor: sensor, clock: clock, probe: { nil }, onReachability: {})
        #expect(await remote.snapshot(reason: .foreground)?.payload == .network(kind: .wifi, homeNetwork: nil))

        let none = PathReading(satisfied: false, kind: .none)
        sensor.set(none)
        _ = await monitor.observe(none)
        #expect(await monitor.snapshot(reason: .backgroundRefresh) == nil) // a roam, probably
        clock.advance(by: 61)
        #expect(await monitor.snapshot(reason: .backgroundRefresh)?.payload == .network(kind: .none, homeNetwork: false))
    }
}

@Suite("Provisioning profile")
struct ProvisioningProfileTests {
    @Test func readsTheExpiryFromACMSWrappedPlist() throws {
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict><key>ExpirationDate</key><date>2026-11-23T12:02:56Z</date><key>TimeToLive</key><integer>7</integer></dict></plist>
        """
        var data = Data([0x30, 0x82, 0x0d, 0x84, 0x06, 0x09])
        data.append(Data(plist.utf8))
        data.append(Data([0xa0, 0x82, 0x00]))
        let expiry = try #require(ProvisioningProfile.expirationDate(profileData: data))
        #expect(expiry == ISO8601DateFormatter().date(from: "2026-11-23T12:02:56Z"))
        #expect(ProvisioningProfile.expirationDate(profileData: Data("garbage".utf8)) == nil)
    }
}

// MARK: Helpers

final class Collected: Sendable {
    private let items = Mutex<[SourceOutput]>([])
    /// Records `output`; returns true, like a queue write that succeeded.
    @discardableResult
    func add(_ output: SourceOutput) -> Bool {
        items.withLock { $0.append(output) }
        return true
    }
    var count: Int { items.withLock { $0.count } }
    var drafts: [ObservationDraft] {
        items.withLock { $0.compactMap { if case let .observation(d) = $0 { d } else { nil } } }
    }
    var skips: [SkippedDraft] {
        items.withLock { $0.compactMap { if case let .skipped(s) = $0 { s } else { nil } } }
    }
    var diagnostics: [[String]] {
        items.withLock { $0.compactMap { if case let .diagnostics(_, list) = $0 { list } else { nil } } }
    }
}

final class FixedPathSensor: PathSensor {
    private let reading: Mutex<PathReading?>
    init(_ reading: PathReading?) { self.reading = Mutex(reading) }
    func set(_ value: PathReading?) { reading.withLock { $0 = value } }
    func current() async -> PathReading? { reading.withLock { $0 } }
    func updates() async -> AsyncStream<PathReading> { AsyncStream { _ in } }
}
