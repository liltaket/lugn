import Foundation
import LugnKit

/// Disk-backed, idempotent queue of phone observations.
///
/// - **Identity.** Every event gets a UUID `eventId` when it is queued. It is
///   never regenerated: a retry resends the same id and the server answers
///   `duplicate`.
/// - **Order.** `sequence` increases within the app session that created the
///   event, allocated in the same write as the event, so it has no gaps and is
///   never reused. Batches hold one session each, in `sequence` order, oldest
///   session first. The wall clock (`observedAt`) never decides order.
/// - **Durability.** `append` writes the whole queue to disk atomically
///   before it returns and before any network work starts. Nothing about an
///   in-flight batch is stored: if the process dies between the write and the
///   server's answer, the next process simply sends the same events again.
/// - **Coalescing.** Snapshots (app state, power, network) keep only the
///   latest unsent value and skip unchanged values; transitions (geofence
///   enter/exit, power charging on/off) are all kept.
public actor EventQueue {
    struct Document: Codable, Sendable {
        struct Cursor: Codable, Sendable {
            var sessionId: String
            var nextSequence: Int
        }

        struct LastQueued: Codable, Sendable {
            var payload: PhoneObservation
            var at: Date
        }

        var version = 1
        /// The paired device the queued events belong to.
        var deviceId: String?
        var nextLocalSeq: UInt64 = 1
        var cursor: Cursor?
        var pending: [QueuedObservation] = []
        var lastQueued: [SignalID: LastQueued] = [:]
        var retry = RetryState()
        var halted: HaltReason?
        var lastAckAt: Date?
        var lastServerTime: Date?
        var clockOffset: TimeInterval?
    }

    public let sessionId: String
    public let policy: QueuePolicy
    private let file: JSONFile<Document>
    private let clock: any SignalClock
    private let makeID: @Sendable () -> String
    private var document: Document
    /// Ids in the batch currently on the wire (memory only, by design).
    private var inFlight: Set<String> = []
    /// After a 400/413, batches are halved until the queue drains.
    private var splitLimit: Int?

    /// - Parameters:
    ///   - sessionId: one per process launch (the contract's `sessionId`).
    ///   - makeID: event id generator; tests make it deterministic.
    public init(
        fileURL: URL,
        clock: any SignalClock,
        sessionId: String = UUID().uuidString.lowercased(),
        policy: QueuePolicy = QueuePolicy(),
        makeID: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() }
    ) {
        self.file = JSONFile(url: fileURL)
        self.clock = clock
        self.sessionId = sessionId
        self.policy = policy
        self.makeID = makeID
        self.document = JSONFile<Document>(url: fileURL).load() ?? Document()
    }

    public static func standard(clock: any SignalClock = SystemSignalClock()) -> EventQueue {
        EventQueue(fileURL: JSONFile<Document>.standard("queue").url, clock: clock)
    }

    // MARK: Pairing

    /// Binds the queue to the paired device. A different device id means a
    /// new pairing: the old identity's hints are stale and are discarded.
    @discardableResult
    public func bind(deviceId: String) throws -> [QueueChange] {
        guard document.deviceId != deviceId else { return [] }
        var changes: [QueueChange] = []
        if document.deviceId != nil {
            changes = document.pending.filter { !inFlight.contains($0.id) }.map { .dropped($0, .newPairing) }
            document.pending.removeAll { !inFlight.contains($0.id) }
            document.lastQueued = [:]
            document.retry = RetryState()
            document.lastAckAt = nil
            document.lastServerTime = nil
            document.clockOffset = nil
        }
        document.halted = nil
        document.deviceId = deviceId
        try save()
        return changes
    }

    public var boundDeviceId: String? { document.deviceId }

    // MARK: Append (durable before return)

    /// Queues a draft, applying the signal's coalescing policy. The queue is on
    /// disk when this returns; a `throw` means it could not be written.
    @discardableResult
    public func append(_ draft: ObservationDraft) throws -> [QueueChange] {
        let signal = draft.signal
        var changes: [QueueChange] = []
        switch signal.coalescing {
        case .keepAll:
            break
        case .latestUnsent:
            changes += removeUnsent(signal: signal) { _ in true }
        case .suppressUnchanged:
            if let last = document.lastQueued[signal],
               isUnchanged(last.payload.payload, draft.payload),
               draft.observedAt.timeIntervalSince(last.at) < policy.unchangedRefresh,
               draft.observedAt >= last.at {
                return [.suppressed(draft, .unchanged)]
            }
            // Charging on/off is a transition and is kept; a level-only update
            // replaces the unsent snapshot with the same charging state.
            changes += removeUnsent(signal: signal) { old in !isTransition(from: old.observation.payload, to: draft.payload) }
        }

        let cursor = document.cursor?.sessionId == sessionId ? document.cursor! : Document.Cursor(sessionId: sessionId, nextSequence: 1)
        let queued = QueuedObservation(
            observation: PhoneObservation(eventId: makeID(), sequence: cursor.nextSequence, observedAt: draft.observedAt, payload: draft.payload),
            sessionId: sessionId,
            localSeq: document.nextLocalSeq,
            enqueuedAt: clock.now,
            wake: draft.wake,
            attempts: 0,
            lastError: nil,
            note: draft.note
        )
        document.cursor = Document.Cursor(sessionId: sessionId, nextSequence: cursor.nextSequence + 1)
        document.nextLocalSeq += 1
        document.pending.append(queued)
        document.lastQueued[signal] = Document.LastQueued(payload: queued.observation, at: draft.observedAt)
        changes = changes.map { change in
            if case let .replaced(old, _) = change { return .replaced(old, by: queued.id) }
            return change
        }
        changes.append(.queued(queued))
        changes += evictIfFull()
        try save()
        return changes
    }

    private func removeUnsent(signal: SignalID, where predicate: (QueuedObservation) -> Bool) -> [QueueChange] {
        let victims = document.pending.filter { $0.signal == signal && !inFlight.contains($0.id) && predicate($0) }
        guard !victims.isEmpty else { return [] }
        let ids = Set(victims.map(\.id))
        document.pending.removeAll { ids.contains($0.id) }
        return victims.map { .replaced($0, by: "") }
    }

    private func isUnchanged(_ old: PhoneObservation.Payload, _ new: PhoneObservation.Payload) -> Bool {
        switch (old, new) {
        case let (.power(oldCharging, oldLevel), .power(newCharging, newLevel)):
            guard oldCharging == newCharging else { return false }
            switch (oldLevel, newLevel) {
            case (nil, nil): return true
            case let (a?, b?): return abs(a - b) < policy.batteryLevelStep
            default: return false
            }
        default:
            return old == new
        }
    }

    private func isTransition(from old: PhoneObservation.Payload, to new: PhoneObservation.Payload) -> Bool {
        if case let .power(oldCharging, _) = old, case let .power(newCharging, _) = new {
            return oldCharging != newCharging
        }
        return false
    }

    /// Oldest snapshots first, then the oldest edges.
    private func evictIfFull() -> [QueueChange] {
        var changes: [QueueChange] = []
        while document.pending.count > policy.maxRows {
            let candidates = document.pending.enumerated().filter { !inFlight.contains($0.element.id) }
            guard let victim = candidates.first(where: { $0.element.signal.coalescing != .keepAll }) ?? candidates.first else { break }
            changes.append(.dropped(victim.element, .evicted))
            document.pending.remove(at: victim.offset)
        }
        return changes
    }

    // MARK: Batching

    /// The next batch to send, or `nil`. Drops events older than `maxAge`
    /// first (they would only be rejected as `stale`).
    public func nextBatch(maxCount: Int? = nil, maxAge: TimeInterval? = nil) throws -> (OutgoingBatch?, [QueueChange]) {
        let changes = try expire(maxAge: maxAge ?? policy.defaultMaxObservationAge)
        let ready = document.pending
            .filter { !inFlight.contains($0.id) }
            .sorted { $0.localSeq < $1.localSeq }
        guard let first = ready.first else { return (nil, changes) }
        let limit = max(1, min(maxCount ?? policy.defaultMaxBatchSize, splitLimit ?? .max, 100))
        let encoder = JSONEncoder.lugn()
        var events: [QueuedObservation] = []
        var bytes = 64 // envelope
        for event in ready.filter({ $0.sessionId == first.sessionId }).sorted(by: { $0.observation.sequence < $1.observation.sequence }) {
            guard events.count < limit else { break }
            let size = ((try? encoder.encode(event.observation))?.count ?? 256) + 1
            if !events.isEmpty, bytes + size > policy.maxBatchBytes { break }
            bytes += size
            events.append(event)
        }
        inFlight.formUnion(events.map(\.id))
        return (OutgoingBatch(sessionId: first.sessionId, events: events), changes + [.sending(events.map(\.id))])
    }

    private func expire(maxAge: TimeInterval) throws -> [QueueChange] {
        let now = clock.now
        let old = document.pending.filter { !inFlight.contains($0.id) && now.timeIntervalSince($0.observation.observedAt) > maxAge }
        guard !old.isEmpty else { return [] }
        let ids = Set(old.map(\.id))
        document.pending.removeAll { ids.contains($0.id) }
        try save()
        return old.map { .dropped($0, .expired) }
    }

    // MARK: Outcomes

    /// Applies the server's per-event results. `applied`, `duplicate` and
    /// `superseded` are delivered; `rejected` and `ignored` are dropped and
    /// never retried (contract). An event without a result stays queued.
    @discardableResult
    public func complete(_ batch: OutgoingBatch, with response: PhoneObservationResponse) throws -> [QueueChange] {
        let now = clock.now
        inFlight.subtract(batch.eventIds)
        var results: [String: PhoneObservationResponse.Result] = [:]
        for result in response.results where results[result.eventId] == nil {
            results[result.eventId] = result
        }
        var changes: [QueueChange] = []
        var done: Set<String> = []
        for event in batch.events {
            guard let result = results[event.id] else {
                update(event.id) { $0.attempts += 1; $0.lastError = "no result" }
                continue
            }
            done.insert(event.id)
            switch result.status {
            case .applied, .duplicate, .superseded:
                changes.append(.delivered(event, result.status, reason: result.reason))
            case .rejected:
                changes.append(.dropped(event, .rejected(result.reason)))
            case .ignored:
                changes.append(.dropped(event, .ignored(result.reason)))
            case .unknown:
                changes.append(.dropped(event, .unknownStatus))
            }
        }
        document.pending.removeAll { done.contains($0.id) }
        document.retry = RetryState()
        document.lastAckAt = now
        document.lastServerTime = response.serverTime
        document.clockOffset = response.serverTime.timeIntervalSince(now)
        if document.pending.isEmpty { splitLimit = nil }
        try save()
        return changes
    }

    /// Records a failed batch and says what to do next.
    public func fail(_ batch: OutgoingBatch, error: TransportError) throws -> (FailureDisposition, [QueueChange]) {
        let now = clock.now
        inFlight.subtract(batch.eventIds)
        let message = Self.describe(error)
        var changes: [QueueChange] = []
        let disposition: FailureDisposition
        switch error {
        case .unauthorized:
            document.halted = .unauthorized
            disposition = .halted(.unauthorized)

        case let .rejected(status, _) where status == 400 || status == 413 || status == 415:
            // One bad payload must not block the queue: halve until the
            // poison event is alone, then drop it.
            if batch.events.count == 1, let event = batch.events.first {
                document.pending.removeAll { $0.id == event.id }
                changes.append(.dropped(event, .invalid(status: status)))
            } else {
                splitLimit = max(1, batch.events.count / 2)
            }
            disposition = .retryNow

        case let .rateLimited(seconds):
            let at = now.addingTimeInterval(seconds.map(TimeInterval.init) ?? policy.rateLimitFallback)
            document.retry.notBefore = at
            document.retry.cause = .rateLimited
            document.retry.lastError = message
            disposition = .retry(at: at, cause: .rateLimited)

        case .forbidden, .rejected, .notConfigured, .insecureAddress, .invalidInput:
            let at = now.addingTimeInterval(policy.configurationRetry)
            document.retry.notBefore = at
            document.retry.cause = .configuration
            document.retry.lastError = message
            disposition = .retry(at: at, cause: .configuration)

        case .unreachable, .server, .invalidResponse:
            document.retry.failures += 1
            let at = now.addingTimeInterval(policy.retryDelay(afterFailures: document.retry.failures))
            document.retry.notBefore = at
            document.retry.cause = .transport
            document.retry.lastError = message
            disposition = .retry(at: at, cause: .transport)
        }
        if case .retry = disposition {
            let ids = Set(batch.eventIds)
            for id in ids { update(id) { $0.attempts += 1; $0.lastError = message } }
            let events = document.pending.filter { ids.contains($0.id) }
            if case let .retry(at, _) = disposition, !events.isEmpty {
                changes.append(.retrying(events, at: at, error: message))
            }
        }
        try save()
        return (disposition, changes)
    }

    /// A 401 outside a batch (for example on the config route).
    public func halt(_ reason: HaltReason) throws {
        document.halted = reason
        try save()
    }

    /// Whether a send may start now. A transport backoff yields to triggers
    /// that bring new information (a wake, a network change, the user); a
    /// 429 and a halt never do.
    public func mayAttempt(bypassingTransportBackoff bypass: Bool) -> Bool {
        if document.halted != nil { return false }
        guard let notBefore = document.retry.notBefore, notBefore > clock.now else { return true }
        return bypass && document.retry.cause == .transport
    }

    // MARK: Maintenance

    /// Removes unsent events of the given signals (a signal was turned off).
    @discardableResult
    public func purge(_ signals: Set<SignalID>, reason: SkipReason) throws -> [QueueChange] {
        let victims = document.pending.filter { signals.contains($0.signal) && !inFlight.contains($0.id) }
        for signal in signals { document.lastQueued[signal] = nil }
        guard !victims.isEmpty else { return [] }
        let ids = Set(victims.map(\.id))
        document.pending.removeAll { ids.contains($0.id) }
        try save()
        return victims.map { .dropped($0, .purged(reason)) }
    }

    /// "Rensa kön": drops everything not currently on the wire.
    @discardableResult
    public func clear() throws -> [QueueChange] {
        let victims = document.pending.filter { !inFlight.contains($0.id) }
        document.pending.removeAll { !inFlight.contains($0.id) }
        document.lastQueued = [:]
        document.retry = RetryState()
        try save()
        return victims.map { .dropped($0, .cleared) }
    }

    public func snapshot() -> QueueSnapshot {
        QueueSnapshot(
            depth: document.pending.count,
            oldestObservedAt: document.pending.map(\.observation.observedAt).min(),
            retry: document.retry,
            halted: document.halted,
            lastAckAt: document.lastAckAt,
            lastServerTime: document.lastServerTime,
            clockOffset: document.clockOffset,
            pending: document.pending.sorted { $0.localSeq < $1.localSeq }
        )
    }

    // MARK: Plumbing

    private func update(_ id: String, _ change: (inout QueuedObservation) -> Void) {
        guard let index = document.pending.firstIndex(where: { $0.id == id }) else { return }
        change(&document.pending[index])
    }

    private func save() throws {
        try file.save(document)
    }

    static func describe(_ error: TransportError) -> String {
        switch error {
        case let .unreachable(hint): "unreachable(\(hint))"
        case .unauthorized: "401 unauthorized"
        case let .forbidden(code): "403 \(code ?? "forbidden")"
        case let .rejected(status, code): "\(status) \(code ?? "rejected")"
        case let .rateLimited(seconds): "429 retry after \(seconds.map(String.init) ?? "?") s"
        case let .server(status, code): "\(status) \(code ?? "server error")"
        case let .invalidResponse(detail): "invalid response: \(detail.prefix(120))"
        case .notConfigured: "not configured"
        case .insecureAddress: "insecure address"
        case .invalidInput: "invalid input"
        }
    }
}
