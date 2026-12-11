import Foundation
import Observation

/// Where the displayed state came from.
public enum SnapshotSource: Sendable, Equatable {
    case none
    /// Loaded from disk at launch; `savedAt` is when it was last fresh.
    case cache(savedAt: Date)
    /// Received from the server this session.
    case network
}

/// When and how often the store reconnects.
///
/// A failure (an error, or a stream that ended before it was healthy) waits
/// `initialBackoff`, doubling up to `maxBackoff`, and never less than the
/// server's `retry:`. Only a stream that stayed open for `healthyStreamAfter`
/// resets the backoff; when such a stream ends, the store reconnects after
/// the server's `retry:` (or `rotationDelay`) without fetching `/state`.
public struct ReconnectPolicy: Sendable, Equatable {
    public var initialBackoff: Duration
    public var maxBackoff: Duration
    public var healthyStreamAfter: Duration
    public var rotationDelay: Duration

    public init(
        initialBackoff: Duration = .seconds(1),
        maxBackoff: Duration = .seconds(300),
        healthyStreamAfter: Duration = .seconds(30),
        rotationDelay: Duration = .seconds(1)
    ) {
        self.initialBackoff = initialBackoff
        self.maxBackoff = maxBackoff
        self.healthyStreamAfter = healthyStreamAfter
        self.rotationDelay = rotationDelay
    }

    public static let standard = ReconnectPolicy()

    /// The wait before attempt `failures + 1`, after `failures` (≥ 1) in a row.
    public func delay(afterFailures failures: Int, serverRetry: Duration? = nil) -> Duration {
        var delay = initialBackoff
        for _ in 1..<min(max(failures, 1), 64) where delay < maxBackoff { delay = delay * 2 }
        return max(min(delay, maxBackoff), serverRetry ?? .zero)
    }
}

/// The app's single source of room truth.
///
/// - Cache-first: `init` loads the last state synchronously, so the first
///   frame can show the room before the network answers.
/// - Connection: one run loop does `GET /state` (on start and after a
///   failure), then follows the event stream (snapshot / patch / heartbeat),
///   resuming with `Last-Event-ID`. Reconnects follow `ReconnectPolicy`, or
///   the server's `Retry-After` on 429. `retryNow()` cuts a wait short.
/// - Time: no ticker. One-shot deadlines wake the store when a command turns
///   slow, times out or expires, or when a live stream would turn stale.
/// - Commands: `send` tracks each intent through `CommandPipeline`. The UI
///   shows intent and phase; observed values change only when the server says so.
@MainActor
@Observable
public final class RoomStore {
    public private(set) var snapshot: StateView?
    public private(set) var source: SnapshotSource = .none
    public private(set) var connection: ConnectionState = .connecting
    public private(set) var pipeline: CommandPipeline
    /// The latest transport failure, for explaining offline states.
    public private(set) var lastError: TransportError?
    /// Settings writes in flight or just finished, one per setting.
    public private(set) var settingWrites: [SettingSlot: SettingWrite] = [:]
    /// The token's scopes once the server said (`GET /me`); `nil` until then.
    public private(set) var scopes: Set<DeviceScope>?

    @ObservationIgnored private var monitor: ConnectionMonitor
    @ObservationIgnored private let transport: any LugnTransport
    @ObservationIgnored private let cache: any SnapshotCache
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let reconnect: ReconnectPolicy
    @ObservationIgnored private let cacheWriteInterval: Duration
    @ObservationIgnored private let onUnauthorized: @MainActor () -> Void
    @ObservationIgnored private var runTask: Task<Void, Never>?
    @ObservationIgnored private var deadlineTask: Task<Void, Never>?
    @ObservationIgnored private var deadline: Date?
    @ObservationIgnored private var pauseTask: Task<Void, Never>?
    @ObservationIgnored private var failures = 0
    @ObservationIgnored private var serverRetry: Duration?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var lastSave: ContinuousClock.Instant?
    @ObservationIgnored private var refetchTask: Task<Void, Never>?
    @ObservationIgnored private var scopesTask: Task<Void, Never>?
    @ObservationIgnored private var unsavedEntry: CachedSnapshot?
    /// `<instanceId>-<revision>` of the newest event received.
    @ObservationIgnored public private(set) var lastEventID: String?

    /// - Parameters:
    ///   - staleAfter: no event for this long → stale. Server heartbeats are
    ///     every ~15 s, so the default allows one missed heartbeat.
    ///   - cacheWriteInterval: at most one cache write per interval; the
    ///     newest state is written at the end of it, and on `stop()`.
    ///   - onUnauthorized: called once on `401`; the token is gone.
    public init(
        transport: any LugnTransport,
        cache: any SnapshotCache,
        timing: CommandTiming = .standard,
        staleAfter: TimeInterval = 20,
        reconnect: ReconnectPolicy = .standard,
        cacheWriteInterval: Duration = .seconds(30),
        now: @escaping @Sendable () -> Date = { Date() },
        onUnauthorized: @escaping @MainActor () -> Void = {}
    ) {
        self.transport = transport
        self.cache = cache
        self.now = now
        self.reconnect = reconnect
        self.cacheWriteInterval = cacheWriteInterval
        self.onUnauthorized = onUnauthorized
        self.pipeline = CommandPipeline(timing: timing)

        let cached = cache.load()
        self.monitor = ConnectionMonitor(staleAfter: staleAfter, cachedContact: cached?.savedAt)
        if let cached {
            snapshot = cached.snapshot
            source = .cache(savedAt: cached.savedAt)
            lastEventID = cached.snapshot.eventID
        }
    }

    public var isRunning: Bool { runTask != nil }

    // MARK: Lifecycle

    /// Starts the connection. Call on `.active`; when already running, it
    /// retries a waiting reconnect at once.
    public func start() {
        guard runTask == nil else {
            retryNow()
            return
        }
        failures = 0
        runTask = Task { [weak self] in await self?.run() }
        refreshConnection()
    }

    /// Stops networking (call on `.background`) and flushes the cache.
    public func stop() {
        runTask?.cancel()
        refetchTask?.cancel()
        scopesTask?.cancel()
        scopesTask = nil
        deadlineTask?.cancel()
        runTask = nil
        deadlineTask = nil
        deadline = nil
        monitor.stopped()
        refreshConnection()
        flushCache()
    }

    /// Ends a reconnect wait now (the network path changed, or the app came
    /// to the front). The failure count is kept, so a flapping network does
    /// not reset the backoff.
    public func retryNow() {
        pauseTask?.cancel()
    }

    public func clearCache() {
        saveTask?.cancel()
        saveTask = nil
        unsavedEntry = nil
        cache.clear()
    }

    // MARK: Commands

    @discardableResult
    public func send(_ command: RoomCommand) -> CommandID {
        let id = CommandID.make()
        pipeline.begin(command, id: id, at: now())
        scheduleDeadline()
        Task { [transport] in
            do throws(TransportError) {
                let ack = try await transport.send(command, id: id)
                self.monitor.didHear(at: self.now())
                self.pipeline.accept(id, revision: ack.revision, instance: self.snapshot?.instanceId, at: self.now())
                if ack.confirmed || command.confirmsOnAcceptance {
                    self.pipeline.confirm(id, at: self.now())
                } else if let snapshot = self.snapshot {
                    // The stream may already have delivered the result.
                    self.pipeline.reconcile(with: snapshot, at: self.now())
                }
            } catch {
                let failure: CommandFailure = switch error {
                case let .rejected(_, code): .rejected(reason: code)
                case let .forbidden(code): .rejected(reason: code ?? "forbidden")
                case let .server(_, code): .serverFailed(reason: code)
                case .rateLimited: .rejected(reason: "rate_limited")
                default: .transport
                }
                self.pipeline.fail(id, failure, at: self.now())
                if error == .unauthorized { self.handleUnauthorized() }
            }
            self.refreshConnection()
        }
        return id
    }

    /// The live or lingering command in `slot`, if any.
    public func pending(_ slot: CommandSlot) -> PendingCommand? {
        pipeline.latest(for: slot)
    }

    // MARK: Settings

    /// Whether this phone may change settings. Unknown counts as yes: a
    /// `403 insufficient_scope` answer corrects it.
    public var canChangeSettings: Bool { scopes?.contains(.settingsWrite) ?? true }

    /// Saves a setting (`POST /api/v1/settings`). Nothing changes on screen
    /// until the server answers; the answer's `result` is then merged into
    /// the room view. A `409` (changed elsewhere) reloads the room.
    @discardableResult
    public func change(_ change: SettingChange) -> CommandID {
        let id = CommandID.make()
        let slot = change.slot
        settingWrites[slot] = SettingWrite(id: id, change: change, phase: .saving, since: now())
        scheduleDeadline()
        Task { [transport] in
            do throws(TransportError) {
                let response = try await transport.change(change, id: id)
                self.monitor.didHear(at: self.now())
                self.merge(response.result, wake: response.wake, firmware: response.firmware)
                self.finish(slot, id, .saved, created: response.createdSceneId)
            } catch {
                if error.isSettingConflict {
                    self.finish(slot, id, .conflict)
                    self.refetch()
                } else if error.isInsufficientScope {
                    var scopes = self.scopes ?? [.stateRead, .commandsWrite, .phoneIngest]
                    scopes.remove(.settingsWrite)
                    self.scopes = scopes
                    self.finish(slot, id, .notAllowed)
                } else {
                    let reason: String? = switch error {
                    case let .rejected(_, code), let .server(_, code), let .forbidden(code): code
                    case .rateLimited: "rate_limited"
                    default: nil
                    }
                    self.finish(slot, id, .failed(reason: reason))
                    if error == .unauthorized { self.handleUnauthorized() }
                }
            }
            self.refreshConnection()
        }
        return id
    }

    /// The write in flight or just finished for `slot`.
    public func settingWrite(_ slot: SettingSlot) -> SettingWrite? { settingWrites[slot] }

    /// Fetches a fresh room view now.
    public func reload() { refetch() }

    private func finish(_ slot: SettingSlot, _ id: CommandID, _ phase: SettingWrite.Phase, created: SceneID? = nil) {
        guard settingWrites[slot]?.id == id else { return }
        settingWrites[slot]?.phase = phase
        settingWrites[slot]?.since = now()
        if let created { settingWrites[slot]?.createdSceneId = created }
    }

    private func merge(_ result: SettingResult, wake: WakeView? = nil, firmware: [LampFirmwareView]? = nil) {
        guard var next = snapshot else { return }
        next.settings = (next.settings ?? SettingsView()).merging(result)
        if let firmware { next.firmware = firmware }
        if let wake {
            next.wake = wake
            // The wake's generation is the routine document's.
            next.routines?.generation = wake.generation
        }
        apply(next)
    }

    private func loadScopes() {
        guard scopes == nil, scopesTask == nil else { return }
        scopesTask = Task { [transport] in
            if let scopes = try? await transport.scopes() { self.scopes = Set(scopes) }
            self.scopesTask = nil
        }
    }

    /// The scene to highlight: an in-flight selection wins over the observed one.
    public var intendedScene: SceneID? {
        if let pending = pending(.scene), case let .activateScene(id) = pending.command {
            switch pending.phase {
            case .sending, .waiting, .slow, .confirmed: return id
            case .failed: break
            }
        }
        return snapshot?.lighting.currentSceneId
    }

    // MARK: Run loop

    private func run() async {
        // `/state` on the first attempt and after a failure; a stream that
        // ended normally resumes with `Last-Event-ID` alone.
        var needsState = true
        while !Task.isCancelled {
            let delay: Duration
            var openedAt: ContinuousClock.Instant?
            var healthy: Bool {
                guard let openedAt else { return false }
                return ContinuousClock.now - openedAt >= reconnect.healthyStreamAfter
            }
            do {
                if needsState {
                    let fresh = try await transport.fetchState()
                    guard !Task.isCancelled else { return }
                    receive(fresh)
                }
                loadScopes()
                for try await event in transport.events(lastEventID: lastEventID) {
                    guard !Task.isCancelled else { return }
                    if case let .retry(wait) = event {
                        serverRetry = wait
                        continue
                    }
                    if openedAt == nil {
                        openedAt = .now
                        monitor.streamOpened(at: now())
                    }
                    handle(event)
                }
                guard !Task.isCancelled else { return }
                if healthy {
                    // The server ends streams after 30 minutes. Resume without
                    // calling the room stale; the stale deadline still applies.
                    failures = 0
                    needsState = false
                    delay = serverRetry ?? reconnect.rotationDelay
                } else {
                    // Ended early (a proxy, a restarting server): a failure.
                    monitor.stopped()
                    failures += 1
                    needsState = true
                    delay = reconnect.delay(afterFailures: failures, serverRetry: serverRetry)
                }
            } catch {
                guard !Task.isCancelled else { return }
                let transportError = (error as? TransportError) ?? .unreachable
                lastError = transportError
                monitor.didFail(at: now())
                failures = healthy ? 1 : failures + 1
                needsState = true
                switch transportError {
                case .unauthorized:
                    refreshConnection()
                    handleUnauthorized()
                    return
                case .notConfigured, .insecureAddress:
                    // Nothing to retry until the configuration changes.
                    refreshConnection()
                    return
                case let .rateLimited(retryAfter):
                    delay = max(.seconds(max(retryAfter ?? 30, 1)), reconnect.delay(afterFailures: failures, serverRetry: serverRetry))
                default:
                    delay = reconnect.delay(afterFailures: failures, serverRetry: serverRetry)
                }
            }
            refreshConnection()
            await pause(delay)
        }
    }

    /// Sleeps `delay`, or less when `retryNow()` or `stop()` interrupts.
    private func pause(_ delay: Duration) async {
        let sleeper = Task { _ = try? await Task.sleep(for: delay) }
        pauseTask = sleeper
        await withTaskCancellationHandler {
            await sleeper.value
        } onCancel: {
            sleeper.cancel()
        }
        pauseTask = nil
    }

    private func handle(_ event: RoomEvent) {
        monitor.didHear(at: now())
        switch event {
        case let .snapshot(next):
            receive(next)
        case let .patch(patch):
            guard let current = snapshot, current.instanceId == patch.instanceId else {
                // A patch for another instance means we missed a restart.
                refetch()
                break
            }
            guard patch.revision >= current.revision, let next = current.applying(patch) else { break }
            lastEventID = patch.eventID
            apply(next)
        case let .heartbeat(beat):
            if let current = snapshot, beat.instanceId != current.instanceId || beat.revision > current.revision {
                refetch()
            }
        case .retry:
            break
        }
        refreshConnection()
    }

    private func receive(_ next: StateView) {
        monitor.didHear(at: now())
        if let current = snapshot, source == .network, !current.isOlder(than: next) {
            refreshConnection()
            return
        }
        lastEventID = next.eventID
        apply(next)
    }

    private func apply(_ next: StateView) {
        lastError = nil
        if snapshot != next { snapshot = next }
        if source != .network { source = .network }
        pipeline.reconcile(with: next, at: now())
        scheduleSave(CachedSnapshot(savedAt: now(), snapshot: next))
        refreshConnection()
    }

    private func refetch() {
        guard refetchTask == nil else { return }
        refetchTask = Task { [transport] in
            if let fresh = try? await transport.fetchState() { self.receive(fresh) }
            self.refetchTask = nil
        }
    }

    private func handleUnauthorized() {
        onUnauthorized()
    }

    private func tick() {
        // Mutate a copy so an idle tick does not invalidate observers.
        var next = pipeline
        next.tick(now())
        if next != pipeline { pipeline = next }
        let time = now()
        let expired = settingWrites.filter { $0.value.hasExpired(at: time) }.map(\.key)
        for slot in expired { settingWrites[slot] = nil }
        refreshConnection()
    }

    private func refreshConnection() {
        let next = monitor.state(at: now())
        if next != connection { connection = next }
        scheduleDeadline()
    }

    /// Arms one sleep until the earliest time-based change. An earlier armed
    /// deadline is kept; when it fires, `tick` arms the next one.
    private func scheduleDeadline() {
        guard runTask != nil else { return }
        let current = now()
        let writes = settingWrites.values.map(\.expiry).min()
        guard let next = [pipeline.nextDeadline, monitor.nextChange(after: current), writes].compactMap({ $0 }).min() else { return }
        if let deadline, deadline <= next, deadlineTask != nil { return }
        deadlineTask?.cancel()
        deadline = next
        let wait = Duration.milliseconds(max(0, Int((next.timeIntervalSince(current) * 1000).rounded(.up))))
        deadlineTask = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled, let self else { return }
            self.deadlineTask = nil
            self.deadline = nil
            self.tick()
        }
    }

    // MARK: Cache

    /// Writes the newest state 400 ms after a change, then at most once per
    /// `cacheWriteInterval`; a busy room does not rewrite the file per patch.
    private func scheduleSave(_ entry: CachedSnapshot) {
        unsavedEntry = entry
        guard saveTask == nil else { return }
        let sinceLast = lastSave.map { ContinuousClock.now - $0 }
        let wait = max(.milliseconds(400), sinceLast.map { cacheWriteInterval - $0 } ?? .zero)
        saveTask = Task { [cache] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled else { return }
            self.saveTask = nil
            guard let entry = self.unsavedEntry else { return }
            self.lastSave = .now
            await Task.detached(priority: .utility) { try? cache.save(entry) }.value
            if self.unsavedEntry == entry { self.unsavedEntry = nil }
        }
    }

    private func flushCache() {
        saveTask?.cancel()
        saveTask = nil
        if let entry = unsavedEntry {
            try? cache.save(entry)
            unsavedEntry = nil
        }
    }
}

/// A settings write and where it stands. Finished writes linger briefly so
/// the UI can say how it went.
public struct SettingWrite: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case saving
        case saved
        /// Someone changed the setting in the meantime; the room was reloaded.
        case conflict
        /// The token lacks `settings:write` (paired before the scope existed).
        case notAllowed
        case failed(reason: String?)
    }

    public var id: CommandID
    public var change: SettingChange
    public var phase: Phase
    /// `settings.sceneCreate`: the new scene, once saved.
    public var createdSceneId: SceneID?
    /// When the phase began.
    public var since: Date

    public var isSaving: Bool { phase == .saving }

    /// When the store drops this write; it arms a one-shot deadline for it.
    var expiry: Date {
        let linger: TimeInterval = switch phase {
        case .saving: 60
        case .saved: 1.5
        case .conflict, .notAllowed, .failed: 6
        }
        return since.addingTimeInterval(linger)
    }

    func hasExpired(at now: Date) -> Bool { now >= expiry }
}
