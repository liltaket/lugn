import Foundation
import LugnKit
import Synchronization

/// A region event as the monitor sees it, independent of CoreLocation so the
/// mapping is testable without a device.
public struct GeofenceSystemEvent: Sendable, Equatable {
    public enum State: String, Sendable, Equatable { case satisfied, unsatisfied, unknown, unmonitored }

    public var identifier: String
    public var state: State
    public var date: Date
    /// CLMonitor diagnostics: `authorizationDenied`, `insufficientlyInUse`,
    /// `accuracyLimited`, `serviceSessionRequired`, …
    public var diagnostics: [String]

    public init(identifier: String, state: State, date: Date, diagnostics: [String] = []) {
        self.identifier = identifier
        self.state = state
        self.date = date
        self.diagnostics = diagnostics
    }
}

/// CLMonitor + CLServiceSession behind a seam.
public protocol GeofenceSystem: Sendable {
    /// Recreates the monitor with the same name (required on every launch,
    /// including background launches) and returns its events. Called once
    /// per process.
    func events() async -> AsyncStream<GeofenceSystemEvent>
    /// Makes `zone` the only monitored condition; `nil` removes everything so
    /// iOS stops waking the app for it.
    func monitor(_ zone: HomeZone?) async
    /// Holds (or releases) the service session that declares the
    /// authorization goal. Called again after every permission or preference
    /// refresh, so it must be idempotent and pick up a new authorization.
    func setActive(_ active: Bool) async
}

/// Turns region events into `geofence` observations: zone id and
/// `enter` / `exit` only. No GPS fix is taken and no coordinates are sent.
public actor GeofenceMonitor: SignalSource {
    struct State: Codable, Sendable, Equatable {
        /// What iOS is monitoring, as far as we know.
        var monitoredZone: HomeZone?
        /// Last transition reported per zone (dedupe).
        var lastReported: [String: PhoneObservation.GeofenceTransition] = [:]
        /// Zones whose next determination is the first after placing them.
        var awaitingInitial: Set<String> = []
    }

    public enum Decision: Sendable, Equatable {
        case send(PhoneObservation.GeofenceTransition, initial: Bool)
        case skip(SkipReason)
    }

    public nonisolated let signal: SignalID = .geofence
    private let system: any GeofenceSystem
    private let file: JSONFile<State>
    private var state: State
    private var desiredZone: HomeZone?
    private var emit: (@Sendable (SourceOutput) async -> Bool)?
    private var listener: Task<Void, Never>?
    private var lastDiagnostics: [String] = []

    public init(system: any GeofenceSystem, stateURL: URL) {
        self.system = system
        self.file = JSONFile(url: stateURL)
        self.state = file.load() ?? State()
    }

    /// Also called after a permission change: the service session is
    /// re-declared, so When In Use → Always takes effect without a relaunch.
    public func apply(_ preferences: SignalPreferences) async {
        desiredZone = preferences.home
        guard emit != nil else { return }
        await system.setActive(true)
        await sync()
    }

    public func start(emit: @escaping @Sendable (SourceOutput) async -> Bool) async {
        self.emit = emit
        if listener == nil {
            let stream = await system.events()
            listener = Task { [weak self] in
                for await event in stream {
                    await self?.handle(event)
                }
            }
        }
        await system.setActive(true)
        await sync()
    }

    /// The signal was turned off: remove the condition so iOS stops waking
    /// the app, and release the service session.
    public func stop() async {
        emit = nil
        desiredZone = nil
        await sync()
        await system.setActive(false)
    }

    private func sync() async {
        guard desiredZone != state.monitoredZone else { return }
        await system.monitor(desiredZone)
        if let old = state.monitoredZone { state.lastReported[old.id] = nil }
        state.monitoredZone = desiredZone
        if let zone = desiredZone {
            state.lastReported[zone.id] = nil
            state.awaitingInitial.insert(zone.id)
        }
        try? file.save(state)
    }

    func handle(_ event: GeofenceSystemEvent) async {
        guard let emit else { return }
        if event.diagnostics != lastDiagnostics {
            lastDiagnostics = event.diagnostics
            _ = await emit(.diagnostics(.geofence, event.diagnostics))
        }
        let zone = state.monitoredZone
        let decision = Self.decide(
            event,
            monitoredZoneID: zone?.id,
            lastReported: zone.flatMap { state.lastReported[$0.id] },
            awaitingInitial: zone.map { state.awaitingInitial.contains($0.id) } ?? false
        )
        switch decision {
        case let .send(transition, initial):
            // The queue write inside `emit` makes the event durable; only
            // then is it remembered as reported. A crash in between resends
            // a duplicate, never loses the edge, and neither does a failed
            // queue write: the next determination sends it again.
            let queued = await emit(.observation(ObservationDraft(
                observedAt: event.date,
                payload: .geofence(zoneId: event.identifier, transition: transition),
                wake: .geofence,
                note: initial ? .initialDetermination : nil
            )))
            guard queued else { return }
            state.lastReported[event.identifier] = transition
            state.awaitingInitial.remove(event.identifier)
            try? file.save(state)
        case let .skip(reason):
            let transition: PhoneObservation.GeofenceTransition? = switch event.state {
            case .satisfied: .enter
            case .unsatisfied: .exit
            case .unknown, .unmonitored: nil
            }
            _ = await emit(.skipped(SkippedDraft(
                signal: .geofence, reason: reason, wake: .geofence, at: event.date,
                payload: transition.map { .geofence(zoneId: event.identifier, transition: $0) }
            )))
        }
    }

    /// Pure mapping, unit-tested. `.satisfied` is `enter`, `.unsatisfied` is
    /// `exit`; `.unknown` / `.unmonitored` and repeats of the last reported
    /// state are dropped. The first determination after placing the zone is
    /// sent (the server benefits from the starting state) and marked initial
    /// in the local log.
    public static func decide(
        _ event: GeofenceSystemEvent,
        monitoredZoneID: String?,
        lastReported: PhoneObservation.GeofenceTransition?,
        awaitingInitial: Bool
    ) -> Decision {
        guard event.identifier == monitoredZoneID else { return .skip(.unknownState) }
        let transition: PhoneObservation.GeofenceTransition
        switch event.state {
        case .satisfied: transition = .enter
        case .unsatisfied: transition = .exit
        case .unknown, .unmonitored: return .skip(.unknownState)
        }
        if transition == lastReported { return .skip(.sameState) }
        return .send(transition, initial: awaitingInitial)
    }
}

/// A geofence system driven by the caller (tests, previews).
public final class ScriptedGeofenceSystem: GeofenceSystem {
    private let continuation: AsyncStream<GeofenceSystemEvent>.Continuation
    private let stream: AsyncStream<GeofenceSystemEvent>
    private let log = LockedLog()

    public init() {
        (stream, continuation) = AsyncStream.makeStream(of: GeofenceSystemEvent.self)
    }

    public func events() async -> AsyncStream<GeofenceSystemEvent> { stream }
    public func monitor(_ zone: HomeZone?) async { log.append("monitor \(zone?.id ?? "nil")") }
    public func setActive(_ active: Bool) async { log.append("active \(active)") }

    public func send(_ event: GeofenceSystemEvent) { continuation.yield(event) }
    public var calls: [String] { log.items }
}

final class LockedLog: Sendable {
    private let storage = Mutex<[String]>([])
    func append(_ item: String) { storage.withLock { $0.append(item) } }
    var items: [String] { storage.withLock { $0 } }
}
