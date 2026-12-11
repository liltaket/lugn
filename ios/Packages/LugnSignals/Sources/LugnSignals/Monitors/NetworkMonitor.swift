import Foundation
import LugnKit
import Network
import Synchronization

/// The network path, without any network name: a free team cannot read the
/// SSID (Access WiFi Information is paid-only), and Lugn does not want it.
public struct PathReading: Sendable, Equatable {
    public var satisfied: Bool
    public var kind: NetworkKind

    public init(satisfied: Bool, kind: NetworkKind) {
        self.satisfied = satisfied
        self.kind = kind
    }
}

public protocol PathSensor: Sendable {
    func current() async -> PathReading?
    func updates() async -> AsyncStream<PathReading>
}

/// `network`: interface kind plus "is the phone on the home network?", judged
/// by whether the paired LAN server answers on its address. Also the
/// reachability flush trigger, which runs whether or not the signal is on.
public actor NetworkMonitor: SignalSource {
    public nonisolated let signal: SignalID = .network
    /// A single `none` reading is often a roam between access points (Home
    /// Assistant keeps the last state for 60 s); report `none` only after this.
    public static let noneGrace: TimeInterval = 60

    private let sensor: any PathSensor
    private let clock: any SignalClock
    private let probe: @Sendable () async -> Bool?
    private let onReachability: @Sendable () async -> Void
    private var watcher: Task<Void, Never>?
    private var last: PathReading?
    private var noneSince: Date?

    /// - Parameters:
    ///   - probe: `true`/`false` when the paired server is on the LAN and did
    ///     or did not answer; `nil` when that cannot be judged (not paired, or
    ///     a remote HTTPS server).
    ///   - onReachability: the network came back or changed interface.
    public init(
        sensor: any PathSensor,
        clock: any SignalClock = SystemSignalClock(),
        probe: @escaping @Sendable () async -> Bool?,
        onReachability: @escaping @Sendable () async -> Void
    ) {
        self.sensor = sensor
        self.clock = clock
        self.probe = probe
        self.onReachability = onReachability
    }

    /// Starts the reachability trigger. Independent of the signal toggle.
    public func activate() async {
        guard watcher == nil else { return }
        let stream = await sensor.updates()
        watcher = Task { [weak self] in
            for await reading in stream {
                guard let self else { return }
                if await self.observe(reading) {
                    await self.onReachability()
                }
            }
        }
    }

    /// Returns true when the change should trigger a flush: the path became
    /// satisfied, or the interface changed while satisfied.
    func observe(_ reading: PathReading) -> Bool {
        defer { last = reading }
        if reading.satisfied { noneSince = nil } else if noneSince == nil { noneSince = clock.now }
        guard let last else { return false }
        return reading.satisfied && (!last.satisfied || last.kind != reading.kind)
    }

    // Observations come from wake snapshots only (a reachability change is
    // itself a wake), so start/stop have nothing to subscribe to.
    public func start(emit: @escaping @Sendable (SourceOutput) async -> Bool) async {}
    public func stop() async {}

    public func snapshot(reason: WakeReason) async -> ObservationDraft? {
        guard let reading = await sensor.current() ?? last else { return nil }
        if !reading.satisfied {
            guard let since = noneSince, clock.now.timeIntervalSince(since) >= Self.noneGrace else { return nil }
            return ObservationDraft(observedAt: clock.now, payload: .network(kind: .none, homeNetwork: false), wake: reason)
        }
        let home = await probe()
        return ObservationDraft(observedAt: clock.now, payload: .network(kind: reading.kind, homeNetwork: home), wake: reason)
    }
}

/// `NWPathMonitor`, available while the process runs.
public final class SystemPathSensor: PathSensor {
    private final class Shared: Sendable {
        let latest = Mutex<PathReading?>(nil)
        let listeners = Mutex<[UUID: AsyncStream<PathReading>.Continuation]>([:])
    }

    private let monitor = NWPathMonitor()
    private let shared = Shared()

    public init() {
        monitor.pathUpdateHandler = { [shared] path in
            let reading = Self.map(path)
            shared.latest.withLock { $0 = reading }
            for continuation in shared.listeners.withLock({ Array($0.values) }) { continuation.yield(reading) }
        }
        monitor.start(queue: DispatchQueue(label: "se.lugn.signals.path"))
    }

    deinit { monitor.cancel() }

    public func current() async -> PathReading? { shared.latest.withLock { $0 } }

    public func updates() async -> AsyncStream<PathReading> {
        let (stream, continuation) = AsyncStream.makeStream(of: PathReading.self, bufferingPolicy: .bufferingNewest(4))
        let id = UUID()
        shared.listeners.withLock { $0[id] = continuation }
        continuation.onTermination = { [shared] _ in _ = shared.listeners.withLock { $0.removeValue(forKey: id) } }
        if let reading = shared.latest.withLock({ $0 }) { continuation.yield(reading) }
        return stream
    }

    static func map(_ path: NWPath) -> PathReading {
        guard path.status == .satisfied else { return PathReading(satisfied: false, kind: .none) }
        let kind: NetworkKind = if path.usesInterfaceType(.wifi) { .wifi }
            else if path.usesInterfaceType(.cellular) { .cellular }
            else { .unknown } // wired, loopback, VPN-only ("other")
        return PathReading(satisfied: true, kind: kind)
    }
}
