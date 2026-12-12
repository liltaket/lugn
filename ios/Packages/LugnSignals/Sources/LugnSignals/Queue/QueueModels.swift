import Foundation
import LugnKit

/// Tunables for the queue and the uploader. Defaults follow the contract and
/// Home Assistant's measured retry schedule.
public struct QueuePolicy: Sendable, Equatable {
    /// Backoff after transport failures and 5xx: 15 s, 1, 2, 5 and 15 min (cap).
    public var retryDelays: [TimeInterval]
    /// Hard cap on queued events; the oldest snapshots go first, edges last.
    public var maxRows: Int
    /// Body budget per batch, under the route's 64 KiB `x-lugn-max-bytes`.
    public var maxBatchBytes: Int
    /// Used until `GET /api/v1/phone/config` has answered.
    public var defaultMaxBatchSize: Int
    /// Used until the config has answered (contract default: 6 h). Older
    /// events are dropped locally instead of being sent to be rejected.
    public var defaultMaxObservationAge: TimeInterval
    /// An unchanged snapshot (power, network) is queued again after this, so
    /// the server's freshness window does not lapse while nothing changes.
    public var unchangedRefresh: TimeInterval
    /// Battery level changes smaller than this are "unchanged".
    public var batteryLevelStep: Double
    /// Wait after a configuration problem (403 scope, 421 host, 404 route).
    public var configurationRetry: TimeInterval
    /// Wait after a 429 without `Retry-After`.
    public var rateLimitFallback: TimeInterval

    public init(
        retryDelays: [TimeInterval] = [15, 60, 120, 300, 900],
        maxRows: Int = 2_000,
        maxBatchBytes: Int = 60 * 1024,
        defaultMaxBatchSize: Int = 100,
        defaultMaxObservationAge: TimeInterval = 6 * 3600,
        unchangedRefresh: TimeInterval = 30 * 60,
        batteryLevelStep: Double = 0.05,
        configurationRetry: TimeInterval = 900,
        rateLimitFallback: TimeInterval = 60
    ) {
        self.retryDelays = retryDelays
        self.maxRows = maxRows
        self.maxBatchBytes = maxBatchBytes
        self.defaultMaxBatchSize = defaultMaxBatchSize
        self.defaultMaxObservationAge = defaultMaxObservationAge
        self.unchangedRefresh = unchangedRefresh
        self.batteryLevelStep = batteryLevelStep
        self.configurationRetry = configurationRetry
        self.rateLimitFallback = rateLimitFallback
    }

    public func retryDelay(afterFailures failures: Int) -> TimeInterval {
        guard !retryDelays.isEmpty else { return 60 }
        return retryDelays[min(max(failures, 1), retryDelays.count) - 1]
    }
}

/// One observation waiting on disk. `observation` is exactly what goes on
/// the wire; the rest is local bookkeeping.
public struct QueuedObservation: Codable, Sendable, Equatable, Identifiable {
    public var observation: PhoneObservation
    /// The app session the event was created in. A resend after a relaunch
    /// keeps it, so `(sessionId, sequence)` never collides on the server.
    public var sessionId: String
    /// Install-wide monotonic order across sessions (local only).
    public var localSeq: UInt64
    public var enqueuedAt: Date
    public var wake: WakeReason
    public var attempts: Int
    public var lastError: String?
    public var note: DraftNote?

    public var id: String { observation.eventId }
    public var signal: SignalID { observation.signal }
}

/// Sending is stopped until something changes (a new pairing).
public enum HaltReason: String, Codable, Sendable, Equatable {
    /// 401: the token is unknown or revoked.
    case unauthorized
}

public struct RetryState: Codable, Sendable, Equatable {
    public enum Cause: String, Codable, Sendable, Equatable {
        /// Offline, timeout, 5xx: a new wake or a network change may help.
        case transport
        /// 429: the server asked us to wait. Always honoured.
        case rateLimited
        /// 403 / 421 / 404 and similar: needs a fix on the server or a re-pair.
        case configuration
    }

    public var failures: Int = 0
    public var notBefore: Date?
    public var cause: Cause?
    public var lastError: String?

    public init() {}
}

/// A batch on its way to the server. Always a single session, ascending
/// `sequence`.
public struct OutgoingBatch: Sendable, Equatable {
    public var sessionId: String
    public var events: [QueuedObservation]

    public var wire: PhoneObservationBatch {
        PhoneObservationBatch(sessionId: sessionId, observations: events.map(\.observation))
    }

    public var eventIds: [String] { events.map(\.id) }
}

/// Why an event left the queue without being delivered.
public enum DropReason: Sendable, Equatable {
    /// The server rejected it (`stale`, `future_timestamp`, `sequence_reused`).
    case rejected(String?)
    /// The server ignored it (`signal_disabled`).
    case ignored(String?)
    /// Older than the server's maximum observation age; never sent.
    case expired
    /// 400/413/415 for this single event (a poison event).
    case invalid(status: Int)
    /// A status this app does not know.
    case unknownStatus
    /// The signal was turned off (locally or on the server).
    case purged(SkipReason)
    /// A new pairing: hints from the old identity are stale.
    case newPairing
    /// "Rensa kön".
    case cleared
    /// The queue was full.
    case evicted
}

/// What a queue operation did, for the transparency log.
public enum QueueChange: Sendable, Equatable {
    case queued(QueuedObservation)
    case replaced(QueuedObservation, by: String)
    case suppressed(ObservationDraft, SkipReason)
    case sending([String])
    case delivered(QueuedObservation, PhoneObservationResponse.Status, reason: String?)
    case dropped(QueuedObservation, DropReason)
    case retrying([QueuedObservation], at: Date, error: String)
}

/// What the uploader should do after a failed batch.
public enum FailureDisposition: Sendable, Equatable {
    /// Wait until `at` (or the next wake that may bypass it).
    case retry(at: Date, cause: RetryState.Cause)
    /// Try again immediately with smaller batches (or the poison event was dropped).
    case retryNow
    /// Stop sending until a new pairing.
    case halted(HaltReason)
}

/// A read-only summary for the UI and the heartbeat report.
public struct QueueSnapshot: Sendable, Equatable {
    public var depth: Int
    public var oldestObservedAt: Date?
    public var retry: RetryState
    public var halted: HaltReason?
    public var lastAckAt: Date?
    public var lastServerTime: Date?
    /// Server clock minus device clock at the last answer.
    public var clockOffset: TimeInterval?
    public var pending: [QueuedObservation]
}
