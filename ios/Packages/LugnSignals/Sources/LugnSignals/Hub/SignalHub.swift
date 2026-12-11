import Foundation
import LugnKit

/// Why a flush ran. Triggers that bring new information (a wake, a network
/// change, the user) may cut a transport backoff short; a 429 always waits.
public enum FlushTrigger: Sendable, Equatable {
    case wake(WakeReason)
    /// An urgent event (geofence) was queued.
    case urgent(SignalID)
    /// The coalescing window after a non-urgent event ended.
    case coalesced
    /// An in-process retry timer fired.
    case retry
    case manual

    public var bypassesTransportBackoff: Bool {
        switch self {
        case let .wake(reason): reason != .periodic && reason != .live
        case .urgent, .retry, .manual: true
        case .coalesced: false
        }
    }
}

public struct FlushOutcome: Sendable, Equatable {
    public enum Stop: Sendable, Equatable {
        /// Everything ready was sent.
        case empty
        case notPaired
        case halted(HaltReason)
        /// Backing off (transport, 429 or configuration) until `until`.
        case waiting(until: Date, cause: RetryState.Cause)
        /// The queue file could not be read or written.
        case storage(String)
        /// The background window ended.
        case cancelled
    }

    public var sent: Int
    public var stop: Stop
}

public struct WakeRecord: Codable, Sendable, Equatable {
    public var reason: WakeReason
    public var at: Date
}

public struct FlushRecord: Sendable, Equatable {
    public var trigger: FlushTrigger
    public var at: Date
    public var outcome: FlushOutcome
}

/// What keeps a signal from being collected.
public enum SignalBlocker: String, Sendable, Equatable {
    case notImplemented, masterOff, notPaired, disabledLocally, disabledOnServer, needsHome, needsPermission

    var skipReason: SkipReason? {
        switch self {
        case .disabledLocally: .disabledLocally
        case .disabledOnServer: .disabledOnServer
        case .needsHome: .noHome
        case .needsPermission: .noPermission
        // Nothing is collected at all; logging every wake would be noise.
        case .notImplemented, .masterOff, .notPaired: nil
        }
    }
}

/// Everything the settings and transparency screens show.
public struct HubStatus: Sendable, Equatable {
    public var preferences: SignalPreferences
    public var paired: PairedServer?
    /// The server's flags (`nil` until `GET /api/v1/phone/config` answered).
    public var serverSignals: [String: Bool]?
    public var configFetchedAt: Date?
    /// A missing key means the signal is collected.
    public var blockers: [SignalID: SignalBlocker]
    public var queue: QueueSnapshot
    public var lastWake: WakeRecord?
    public var lastHeartbeat: HeartbeatReport?
    public var environment: EnvironmentSnapshot?
    public var locationDowngraded: Bool
    public var geofenceDiagnostics: [String]
    public var lastFlush: FlushRecord?
    /// Newest first.
    public var activity: [ActivityEntry]

    public func isCollected(_ signal: SignalID) -> Bool { blockers[signal] == nil }
}

public struct HubConfiguration: Sendable {
    /// Non-urgent events wait this long so a burst goes in one batch.
    public var coalescingWindow: Duration
    /// The phone config is refreshed after this, or sooner on a foreground.
    public var configMaxAge: TimeInterval
    public var foregroundConfigAge: TimeInterval
    /// Entries kept in "Visa vad som skickas".
    public var logCapacity: Int
    /// Foreground heartbeat interval.
    public var heartbeatInterval: Duration

    public init(
        coalescingWindow: Duration = .seconds(1),
        configMaxAge: TimeInterval = 3600,
        foregroundConfigAge: TimeInterval = 300,
        logCapacity: Int = 200,
        heartbeatInterval: Duration = .seconds(300)
    ) {
        self.coalescingWindow = coalescingWindow
        self.configMaxAge = configMaxAge
        self.foregroundConfigAge = foregroundConfigAge
        self.logCapacity = logCapacity
        self.heartbeatInterval = heartbeatInterval
    }
}

/// Single owner of the signals pipeline: preferences and server flags,
/// sources, the queue, flush policy and the transparency log.
///
/// Hints only. Nothing here decides room presence; the server treats every
/// observation as a hint next to the LiDAR sensor.
public actor SignalHub {
    struct ConfigCache: Codable, Sendable {
        var deviceId: String
        var config: PhoneConfigResponse
        var fetchedAt: Date
    }

    struct State: Codable, Sendable {
        /// "Always" was seen at some point (to notice a silent downgrade).
        var hadAlways = false
        var lastWake: WakeRecord?
    }

    public struct Files: Sendable {
        public var queue: URL
        public var preferences: URL
        public var config: URL
        public var log: URL
        public var state: URL

        public init(directory: URL) {
            queue = directory.appending(path: "queue.json")
            preferences = directory.appending(path: "preferences.json")
            config = directory.appending(path: "server-config.json")
            log = directory.appending(path: "activity.json")
            state = directory.appending(path: "hub-state.json")
        }

        /// `Application Support/Lugn/Signals/`, excluded from iCloud and
        /// computer backups: it holds the home zone's coordinates and the
        /// activity log. The flag on the directory covers existing files.
        public static var standard: Files {
            let directory = JSONFile<SignalPreferences>.standard("x").url.deletingLastPathComponent()
            excludeFromBackup(directory)
            return Files(directory: directory)
        }

        static func excludeFromBackup(_ directory: URL) {
            var directory = directory
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            if (try? directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true { return }
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? directory.setResourceValues(values)
        }
    }

    public let queue: EventQueue
    private let link: any ServerLink
    private let environment: any DeviceEnvironment
    private let runner: any BackgroundRunner
    private let refresh: any RefreshScheduler
    private let clock: any SignalClock
    private let configuration: HubConfiguration

    private let preferencesFile: JSONFile<SignalPreferences>
    private let configFile: JSONFile<ConfigCache>
    private let stateFile: JSONFile<State>
    private var preferences: SignalPreferences
    private var configCache: ConfigCache?
    private var state: State
    private var log: ActivityLog

    private var sources: [SignalID: any SignalSource] = [:]
    private var running: Set<SignalID> = []
    private var lastEnvironment: EnvironmentSnapshot?
    private var lastHeartbeat: HeartbeatReport?
    private var geofenceDiagnostics: [String] = []
    private var lastFlush: FlushRecord?
    private var configStale = false

    private var currentFlush: Task<FlushOutcome, Never>?
    private var soonFlush: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var observers: [UUID: AsyncStream<HubStatus>.Continuation] = [:]

    public init(
        files: Files,
        link: any ServerLink,
        environment: any DeviceEnvironment,
        runner: any BackgroundRunner = InlineRunner(),
        refresh: any RefreshScheduler = NoRefreshScheduler(),
        clock: any SignalClock = SystemSignalClock(),
        queuePolicy: QueuePolicy = QueuePolicy(),
        configuration: HubConfiguration = HubConfiguration(),
        sessionId: String = UUID().uuidString.lowercased(),
        makeID: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.queue = EventQueue(fileURL: files.queue, clock: clock, sessionId: sessionId, policy: queuePolicy, makeID: makeID)
        self.link = link
        self.environment = environment
        self.runner = runner
        self.refresh = refresh
        self.clock = clock
        self.configuration = configuration
        self.preferencesFile = JSONFile(url: files.preferences)
        self.configFile = JSONFile(url: files.config)
        self.stateFile = JSONFile(url: files.state)
        self.preferences = preferencesFile.load() ?? SignalPreferences()
        self.configCache = configFile.load()
        self.state = stateFile.load() ?? State()
        self.log = ActivityLog(fileURL: files.log, capacity: configuration.logCapacity)
    }

    // MARK: Setup

    /// Register every source before `start()`.
    public func register(_ source: any SignalSource) {
        sources[source.signal] = source
    }

    /// Starts the sources whose signals are collected. Call at launch, after
    /// registering: the geofence source recreates its CLMonitor here.
    public func start() async {
        await reconcileSources()
        await notify()
    }

    // MARK: Wakes

    /// Every wake path calls this: launch, foreground, background, region
    /// event, background refresh, network change. It reads permissions,
    /// takes snapshots, queues the heartbeat and flushes.
    ///
    /// With nothing collected (signals off, or not paired) a wake only reads
    /// permissions for the settings screen: no heartbeat, timer, background
    /// task or refresh request.
    public func handleWake(_ reason: WakeReason) async {
        let now = clock.now
        let environment = await environment.snapshot()
        let downgraded = observe(environment)
        guard collectsAnything else {
            await reconcileSources()
            stopBackgroundWork()
            await notify()
            return
        }
        state.lastWake = WakeRecord(reason: reason, at: now)
        try? stateFile.save(state)
        await reconcileSources()
        if reason == .background || reason == .backgroundRefresh { refresh.schedule() }

        for signal in SignalID.allCases where signal != .app && running.contains(signal) {
            guard let draft = await sources[signal]?.snapshot(reason: reason) else { continue }
            _ = await ingest(draft)
        }
        let appState: AppSignalState = switch reason {
        case .launch, .foreground: .foreground
        case .background: .background
        case .periodic, .manual, .live, .reachability, .retry, .geofence, .backgroundRefresh:
            environment.isForeground ? .foreground : .heartbeat
        case .backgroundLaunch: .heartbeat
        }
        let report = HeartbeatReport(
            wakeReason: reason,
            environment: environment,
            locationDowngraded: downgraded,
            queueDepth: await queue.snapshot().depth,
            lastAckAt: await queue.snapshot().lastAckAt,
            signals: Dictionary(uniqueKeysWithValues: SignalID.implemented.map { ($0, blocker($0) == nil) }),
            geofenceDiagnostics: geofenceDiagnostics
        )
        lastHeartbeat = report
        _ = await ingest(ObservationDraft(observedAt: now, payload: .app(state: appState), wake: reason), heartbeat: report)

        switch reason {
        case .launch, .foreground: startForegroundHeartbeat()
        case .background: stopHeartbeat()
        default: break
        }
        await runner.run(named: "lugn.signals.\(reason.rawValue)") { [self] in
            _ = await flush(.wake(reason))
        }
        await notify()
    }

    /// Output from a source. Returns true when an observation was queued.
    @discardableResult
    public func receive(_ output: SourceOutput) async -> Bool {
        var queued = false
        switch output {
        case let .observation(draft):
            queued = await ingest(draft)
            if queued, draft.signal.isUrgent {
                // A region event is a wake of its own: heartbeat, then flush
                // both in one batch inside a background task.
                await handleWake(draft.wake)
            } else if queued {
                scheduleSoonFlush()
            }
        case let .skipped(skip):
            log.skip(skip, now: clock.now)
        case let .diagnostics(_, list):
            geofenceDiagnostics = list
        }
        await notify()
        return queued
    }

    /// Queues a draft if its signal is collected. The queue is on disk when
    /// this returns `true`; nothing async (network, main actor) runs first.
    @discardableResult
    func ingest(_ draft: ObservationDraft, heartbeat: HeartbeatReport? = nil) async -> Bool {
        if let blocker = blocker(draft.signal) {
            if let reason = blocker.skipReason { log.skip(draft, reason: reason, now: clock.now) }
            return false
        }
        do {
            // Bind first: an event queued after a re-pairing belongs to the
            // new identity, and the old identity's queue is dropped now.
            if let server = link.current()?.server {
                log.apply(try await queue.bind(deviceId: server.deviceId), now: clock.now)
            }
            let changes = try await queue.append(draft)
            log.apply(changes, now: clock.now, heartbeat: heartbeat)
            return changes.contains { if case .queued = $0 { true } else { false } }
        } catch {
            log.storageFailed(draft, error: "\(error)", now: clock.now)
            return false
        }
    }

    // MARK: Flush

    /// Sends everything ready, one batch at a time. Concurrent calls wait for
    /// the running flush and then drain again, so an event queued during a
    /// send is never left behind for the next wake. Cancelling the caller (a
    /// background window that expired) cancels the request in flight.
    @discardableResult
    public func flush(_ trigger: FlushTrigger) async -> FlushOutcome {
        if let running = currentFlush {
            _ = await Self.value(of: running)
            if let again = currentFlush, again != running { return await Self.value(of: again) }
        }
        let task = Task { await self.drain(trigger) }
        currentFlush = task
        let outcome = await Self.value(of: task)
        if currentFlush == task { currentFlush = nil }
        lastFlush = FlushRecord(trigger: trigger, at: clock.now, outcome: outcome)
        await notify()
        return outcome
    }

    private static func value(of task: Task<FlushOutcome, Never>) async -> FlushOutcome {
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func drain(_ trigger: FlushTrigger) async -> FlushOutcome {
        guard let (server, uploader) = link.current() else { return FlushOutcome(sent: 0, stop: .notPaired) }
        // Opted out and nothing left over: do not contact the server at all.
        if !preferences.enabled, await queue.snapshot().depth == 0 { return FlushOutcome(sent: 0, stop: .empty) }
        var sent = 0
        do {
            log.apply(try await queue.bind(deviceId: server.deviceId), now: clock.now)
            guard await queue.mayAttempt(bypassingTransportBackoff: trigger.bypassesTransportBackoff) else {
                let snapshot = await queue.snapshot()
                if let halted = snapshot.halted { return FlushOutcome(sent: 0, stop: .halted(halted)) }
                return FlushOutcome(sent: 0, stop: .waiting(until: snapshot.retry.notBefore ?? clock.now, cause: snapshot.retry.cause ?? .transport))
            }
            if let halted = await refreshConfigIfNeeded(server: server, uploader: uploader, trigger: trigger) {
                return FlushOutcome(sent: 0, stop: .halted(halted))
            }
            while !Task.isCancelled {
                let config = currentConfig
                let (next, changes) = try await queue.nextBatch(
                    maxCount: config?.maxBatchSize,
                    maxAge: config.map { TimeInterval($0.maxObservationAgeSeconds) }
                )
                log.apply(changes, now: clock.now)
                guard let batch = next else {
                    if configStale { _ = await refreshConfigIfNeeded(server: server, uploader: uploader, trigger: .manual) }
                    return FlushOutcome(sent: sent, stop: .empty)
                }
                let result: Result<PhoneObservationResponse, TransportError>
                do {
                    result = .success(try await uploader.post(batch.wire))
                } catch {
                    result = .failure(error)
                }
                switch result {
                case let .success(response):
                    let changes = try await queue.complete(batch, with: response)
                    log.apply(changes, now: clock.now)
                    for change in changes {
                        switch change {
                        case .delivered: sent += 1
                        case let .dropped(_, .ignored(reason)) where reason == "signal_disabled": configStale = true
                        default: break
                        }
                    }
                    await notify()
                case let .failure(error):
                    let (disposition, changes) = try await queue.fail(batch, error: error)
                    log.apply(changes, now: clock.now)
                    switch disposition {
                    case .retryNow:
                        continue
                    case let .retry(at, cause):
                        // In the background the batch stays queued for the
                        // next wake; no timer keeps the process busy.
                        if !Task.isCancelled, lastEnvironment?.isForeground == true { scheduleRetry(at: at) }
                        return FlushOutcome(sent: sent, stop: .waiting(until: at, cause: cause))
                    case let .halted(reason):
                        return FlushOutcome(sent: sent, stop: .halted(reason))
                    }
                }
            }
            return FlushOutcome(sent: sent, stop: .cancelled)
        } catch {
            return FlushOutcome(sent: sent, stop: .storage("\(error)"))
        }
    }

    /// Returns a halt reason when the config route says the token is gone.
    private func refreshConfigIfNeeded(server: PairedServer, uploader: any ObservationUploader, trigger: FlushTrigger) async -> HaltReason? {
        let now = clock.now
        let age = configCache.flatMap { $0.deviceId == server.deviceId ? now.timeIntervalSince($0.fetchedAt) : nil }
        let eager: Bool = switch trigger {
        case .wake(.foreground), .wake(.launch), .manual: true
        default: false
        }
        let needed = configStale || age == nil || age! > configuration.configMaxAge || age! < 0
            || (eager && age! > configuration.foregroundConfigAge)
        guard needed else { return nil }
        do {
            let config = try await uploader.config()
            configCache = ConfigCache(deviceId: server.deviceId, config: config, fetchedAt: clock.now)
            try? configFile.save(configCache!)
            configStale = false
            let disabled = Set(SignalID.allCases.filter { config.signals[$0.rawValue] == false })
            if !disabled.isEmpty, let changes = try? await queue.purge(disabled, reason: .disabledOnServer) {
                log.apply(changes, now: clock.now)
            }
            await reconcileSources()
            return nil
        } catch .unauthorized {
            try? await queue.halt(.unauthorized)
            return .unauthorized
        } catch {
            // Keep the cached flags; the server's per-event answers still
            // say `ignored` for anything it does not accept.
            return nil
        }
    }

    private var currentConfig: PhoneConfigResponse? {
        guard let cache = configCache, cache.deviceId == link.current()?.server.deviceId else { return nil }
        return cache.config
    }

    private func scheduleRetry(at date: Date) {
        retryTask?.cancel()
        let delay = max(0, date.timeIntervalSince(clock.now))
        let clock = self.clock
        retryTask = Task { [weak self] in
            try? await clock.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            await self.retryFired()
        }
    }

    private func retryFired() async {
        retryTask = nil
        await runner.run(named: "lugn.signals.retry") { [self] in
            _ = await flush(.retry)
        }
    }

    private func scheduleSoonFlush() {
        guard soonFlush == nil else { return }
        let clock = self.clock
        let window = configuration.coalescingWindow
        soonFlush = Task { [weak self] in
            try? await clock.sleep(for: window)
            guard !Task.isCancelled, let self else { return }
            await self.soonFired()
        }
    }

    private func soonFired() async {
        soonFlush = nil
        await runner.run(named: "lugn.signals.coalesced") { [self] in
            _ = await flush(.coalesced)
        }
    }

    private func startForegroundHeartbeat() {
        guard heartbeatTask == nil, collectsAnything else { return }
        let clock = self.clock
        let interval = configuration.heartbeatInterval
        heartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await clock.sleep(for: interval)
                guard !Task.isCancelled, let self else { return }
                await self.handleWake(.periodic)
            }
        }
    }

    private func stopHeartbeat() {
        heartbeatTask?.cancel()
        heartbeatTask = nil
    }

    /// Nothing is collected any more: no heartbeat, no retry or coalescing
    /// timer, no pending background refresh.
    private func stopBackgroundWork() {
        stopHeartbeat()
        retryTask?.cancel()
        retryTask = nil
        soonFlush?.cancel()
        soonFlush = nil
        refresh.cancel()
    }

    /// Whether any signal is collected (on, paired, allowed).
    var collectsAnything: Bool {
        let paired = link.current() != nil
        return SignalID.implemented.contains { blocker($0, paired: paired) == nil }
    }

    // MARK: Preferences

    public func setEnabled(_ on: Bool) async {
        preferences.enabled = on
        savePreferences()
        if !on, let changes = try? await queue.purge(Set(SignalID.allCases), reason: .masterOff) {
            log.apply(changes, now: clock.now)
        }
        await reconcileSources()
        if on {
            await handleWake(.manual)
        } else {
            stopBackgroundWork()
            await notify()
        }
    }

    public func setSignal(_ signal: SignalID, on: Bool) async {
        preferences.signals[signal] = on
        savePreferences()
        if !on, let changes = try? await queue.purge([signal], reason: .disabledLocally) {
            log.apply(changes, now: clock.now)
        }
        await reconcileSources()
        if !collectsAnything { stopBackgroundWork() }
        await notify()
    }

    /// Places (or removes) the home zone. The geofence source re-registers
    /// its condition, and the first determination is sent as the start state.
    public func setHome(_ zone: HomeZone?) async {
        preferences.home = zone
        savePreferences()
        if zone == nil, let changes = try? await queue.purge([.geofence], reason: .noHome) {
            log.apply(changes, now: clock.now)
        }
        await reconcileSources()
        await notify()
    }

    public func clearLog() async {
        log.clear()
        await notify()
    }

    public func clearQueue() async {
        if let changes = try? await queue.clear() { log.apply(changes, now: clock.now) }
        await notify()
    }

    /// Re-reads permissions and the pairing (after a permission prompt, a
    /// pairing change or returning from Settings) without queueing anything.
    public func refresh() async {
        lastEnvironment = await environment.snapshot()
        _ = observe(lastEnvironment!)
        await reconcileSources()
        // A new pairing is news for the server: say hello now instead of at
        // the next wake.
        if preferences.enabled, let server = link.current()?.server, await queue.boundDeviceId != server.deviceId {
            await handleWake(.manual)
        } else {
            if !collectsAnything { stopBackgroundWork() }
            await notify()
        }
    }

    private func savePreferences() {
        try? preferencesFile.save(preferences)
    }

    // MARK: Flags

    private func blocker(_ signal: SignalID) -> SignalBlocker? {
        blocker(signal, paired: link.current() != nil)
    }

    private func blocker(_ signal: SignalID, paired: Bool) -> SignalBlocker? {
        guard signal.isImplemented else { return .notImplemented }
        guard preferences.enabled else { return .masterOff }
        guard paired else { return .notPaired }
        guard preferences.isOn(signal) else { return .disabledLocally }
        if currentConfig?.signals[signal.rawValue] == false { return .disabledOnServer }
        if signal == .geofence {
            guard preferences.home != nil else { return .needsHome }
            if let location = lastEnvironment?.location, location != .always, location != .whenInUse { return .needsPermission }
        }
        return nil
    }

    /// Returns true when "Always" was granted before and is gone now.
    private func observe(_ environment: EnvironmentSnapshot) -> Bool {
        lastEnvironment = environment
        if environment.location == .always { state.hadAlways = true }
        return state.hadAlways && environment.location != .always && environment.location != .notDetermined
    }

    private func reconcileSources() async {
        let paired = link.current() != nil
        for (signal, source) in sources.sorted(by: { $0.key.rawValue < $1.key.rawValue }) {
            let shouldRun = blocker(signal, paired: paired) == nil
            if shouldRun, !running.contains(signal) {
                running.insert(signal)
                await source.apply(preferences)
                await source.start { [weak self] output in
                    await self?.receive(output) ?? false
                }
            } else if !shouldRun, running.contains(signal) {
                running.remove(signal)
                await source.stop()
            } else if shouldRun {
                await source.apply(preferences)
            }
        }
    }

    // MARK: Status

    public func status() async -> HubStatus {
        let paired = link.current()?.server
        let cache = configCache.flatMap { $0.deviceId == paired?.deviceId ? $0 : nil }
        var blockers: [SignalID: SignalBlocker] = [:]
        for signal in SignalID.allCases {
            if let blocker = blocker(signal, paired: paired != nil) { blockers[signal] = blocker }
        }
        return HubStatus(
            preferences: preferences,
            paired: paired,
            serverSignals: cache?.config.signals,
            configFetchedAt: cache?.fetchedAt,
            blockers: blockers,
            queue: await queue.snapshot(),
            lastWake: state.lastWake,
            lastHeartbeat: lastHeartbeat,
            environment: lastEnvironment,
            locationDowngraded: lastEnvironment.map { state.hadAlways && $0.location != .always && $0.location != .notDetermined } ?? false,
            geofenceDiagnostics: geofenceDiagnostics,
            lastFlush: lastFlush,
            activity: log.entries
        )
    }

    /// Latest status on every change, starting with the current one.
    public func statusUpdates() async -> AsyncStream<HubStatus> {
        let (stream, continuation) = AsyncStream.makeStream(of: HubStatus.self, bufferingPolicy: .bufferingNewest(1))
        let id = UUID()
        observers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeObserver(id) }
        }
        continuation.yield(await status())
        return stream
    }

    private func removeObserver(_ id: UUID) {
        observers[id] = nil
    }

    private func notify() async {
        guard !observers.isEmpty else { return }
        let status = await status()
        for continuation in observers.values { continuation.yield(status) }
    }
}
