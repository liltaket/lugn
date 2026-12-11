import Foundation
import LugnKit

/// One row of "Visa vad som skickas": an observation and what happened to it,
/// or a non-send and why.
public struct ActivityEntry: Codable, Sendable, Equatable, Identifiable {
    public enum Status: Codable, Sendable, Equatable {
        /// Queued, waiting for a send.
        case pending
        /// On the wire.
        case sending
        /// The send failed; tried again at `at` (or the next wake).
        case retrying(at: Date, error: String)
        /// The server answered `applied`, `duplicate` or `superseded`.
        case delivered(PhoneObservationResponse.Status, reason: String?, at: Date)
        /// The server answered `rejected` (`stale`, `future_timestamp`, `sequence_reused`).
        case rejected(reason: String?)
        /// The server answered `ignored` (`signal_disabled`).
        case ignored(reason: String?)
        /// Older than the server's maximum age; dropped without sending.
        case expired
        /// 400/413/415 for this single event.
        case invalid(httpStatus: Int)
        /// A newer value of the same snapshot replaced it before sending.
        case replaced
        /// Removed before sending because the signal was turned off.
        case purged(SkipReason)
        /// Removed before sending: new pairing, "Rensa kön", queue full, unknown answer.
        case discarded(Discard)
        /// Never queued.
        case skipped(SkipReason)
        /// Could not be written to disk.
        case storageFailed(String)
    }

    public enum Discard: String, Codable, Sendable, Equatable {
        case newPairing, cleared, evicted, unknownStatus
    }

    /// The event id for queued observations; a fresh id for non-sends.
    public var id: String
    public var signal: SignalID
    /// What was (or would have been) sent. For a non-send, `eventId` is empty
    /// and `sequence` is 0: nothing with this content left the phone. `nil`
    /// when there was nothing to show (an unknown geofence state).
    public var observation: PhoneObservation?
    public var sessionId: String?
    public var wake: WakeReason
    public var loggedAt: Date
    public var updatedAt: Date
    public var status: Status
    public var attempts: Int
    public var note: DraftNote?
    /// The local heartbeat report, for `app` events.
    public var heartbeat: HeartbeatReport?

    public var wasQueued: Bool { !(observation?.eventId.isEmpty ?? true) }
}

/// The transparency log: the newest `capacity` entries, on disk, newest
/// first. "Radera lokal logg" clears it; the queue is not affected.
struct ActivityLog: Sendable {
    struct Document: Codable, Sendable {
        var entries: [ActivityEntry] = []
    }

    let capacity: Int
    private let file: JSONFile<Document>
    private(set) var entries: [ActivityEntry]

    init(fileURL: URL, capacity: Int) {
        self.capacity = capacity
        self.file = JSONFile(url: fileURL)
        self.entries = file.load()?.entries ?? []
    }

    mutating func apply(_ changes: [QueueChange], now: Date, heartbeat: HeartbeatReport? = nil) {
        guard !changes.isEmpty else { return }
        for change in changes {
            switch change {
            case let .queued(event):
                insert(ActivityEntry(
                    id: event.id, signal: event.signal, observation: event.observation, sessionId: event.sessionId,
                    wake: event.wake, loggedAt: now, updatedAt: now, status: .pending, attempts: 0, note: event.note,
                    heartbeat: event.signal == .app ? heartbeat : nil
                ))
            case let .replaced(event, _):
                update(event.id, now: now) { $0.status = .replaced }
            case let .suppressed(draft, reason):
                skip(draft, reason: reason, now: now)
            case let .sending(ids):
                for id in ids { update(id, now: now) { $0.status = .sending } }
            case let .delivered(event, status, reason):
                update(event.id, now: now) { $0.status = .delivered(status, reason: reason, at: now); $0.attempts = event.attempts + 1 }
            case let .dropped(event, reason):
                update(event.id, now: now) {
                    $0.attempts = event.attempts
                    switch reason {
                    case let .rejected(why): $0.status = .rejected(reason: why); $0.attempts += 1
                    case let .ignored(why): $0.status = .ignored(reason: why); $0.attempts += 1
                    case .expired: $0.status = .expired
                    case let .invalid(status): $0.status = .invalid(httpStatus: status); $0.attempts += 1
                    case .unknownStatus: $0.status = .discarded(.unknownStatus)
                    case let .purged(why): $0.status = .purged(why)
                    case .newPairing: $0.status = .discarded(.newPairing)
                    case .cleared: $0.status = .discarded(.cleared)
                    case .evicted: $0.status = .discarded(.evicted)
                    }
                }
            case let .retrying(events, at, error):
                for event in events {
                    update(event.id, now: now) { $0.status = .retrying(at: at, error: error); $0.attempts = event.attempts }
                }
            }
        }
        persist()
    }

    mutating func skip(_ draft: ObservationDraft, reason: SkipReason, now: Date) {
        skip(SkippedDraft(signal: draft.signal, reason: reason, wake: draft.wake, at: draft.observedAt, payload: draft.payload, note: draft.note), now: now)
    }

    mutating func skip(_ skipped: SkippedDraft, now: Date) {
        insert(ActivityEntry(
            id: "skip-" + UUID().uuidString.lowercased(), signal: skipped.signal,
            observation: skipped.payload.map { PhoneObservation(eventId: "", sequence: 0, observedAt: skipped.at, payload: $0) },
            sessionId: nil, wake: skipped.wake, loggedAt: now, updatedAt: now, status: .skipped(skipped.reason), attempts: 0,
            note: skipped.note, heartbeat: nil
        ))
        persist()
    }

    mutating func storageFailed(_ draft: ObservationDraft, error: String, now: Date) {
        insert(ActivityEntry(
            id: "fail-" + UUID().uuidString.lowercased(), signal: draft.signal,
            observation: PhoneObservation(eventId: "", sequence: 0, observedAt: draft.observedAt, payload: draft.payload),
            sessionId: nil, wake: draft.wake, loggedAt: now, updatedAt: now, status: .storageFailed(error), attempts: 0,
            note: draft.note, heartbeat: nil
        ))
        persist()
    }

    mutating func clear() {
        entries = []
        file.delete()
    }

    private mutating func insert(_ entry: ActivityEntry) {
        entries.insert(entry, at: 0)
        if entries.count > capacity { entries.removeLast(entries.count - capacity) }
    }

    private mutating func update(_ id: String, now: Date, _ change: (inout ActivityEntry) -> Void) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        change(&entries[index])
        entries[index].updatedAt = now
    }

    private func persist() {
        try? file.save(Document(entries: entries))
    }
}
