import Foundation
import LugnKit

/// One user-facing signal. Raw values are the server's signal names
/// (`GET /api/v1/phone/config` → `signals`), so flags map one to one.
public enum SignalID: String, Codable, CodingKeyRepresentable, Sendable, CaseIterable, Hashable {
    /// `type: app` (foreground, background, heartbeat).
    case app
    case geofence
    case power
    case network
    /// Deferred (Focus filter intent). Never collected by this build.
    case focus
    /// Deferred (wake alarm via Shortcuts). Never collected by this build.
    case wakeAlarm
    /// Deferred (CoreMotion). Never collected by this build.
    case motion

    /// Signals this build can collect.
    public static let implemented: [SignalID] = [.app, .geofence, .power, .network]
    public static let deferred: [SignalID] = [.focus, .wakeAlarm, .motion]

    public var isImplemented: Bool { Self.implemented.contains(self) }
}

extension PhoneObservation.Payload {
    public var signal: SignalID {
        switch self {
        case .app: .app
        case .geofence: .geofence
        case .power: .power
        case .focus: .focus
        case .wakeAlarm: .wakeAlarm
        case .motion: .motion
        case .network: .network
        }
    }
}

extension PhoneObservation {
    public var signal: SignalID { payload.signal }
}

/// Why the app is running right now. Recorded with every event and shown in
/// "Visa vad som skickas" (Home Assistant's `last_update_trigger` lesson:
/// every field bug report starts with "what woke the app?").
public enum WakeReason: String, Codable, Sendable, CaseIterable {
    /// Process start in the foreground.
    case launch
    /// Process start in the background (region event, background refresh).
    case backgroundLaunch
    /// The scene became active.
    case foreground
    /// The app entered the background.
    case background
    /// A CLMonitor region event.
    case geofence
    /// `BGAppRefreshTask`.
    case backgroundRefresh
    /// `NWPathMonitor` saw the network come back or change interface.
    case reachability
    /// The 5-minute foreground heartbeat.
    case periodic
    /// A live change while running (charging cable, network).
    case live
    /// "Skicka nu" in the transparency view.
    case manual
    /// An in-process retry timer.
    case retry
}

/// How a signal's events are coalesced in the queue.
public enum CoalescingPolicy: Sendable, Equatable {
    /// Transitions (geofence enter/exit, Focus): every edge is kept.
    case keepAll
    /// Snapshots (app state): a newer value replaces an unsent one.
    case latestUnsent
    /// Snapshots that may repeat (power, network): an unchanged value is not
    /// queued again while the last one is recent; a changed value replaces an
    /// unsent one, except that real transitions (charging on/off) are kept.
    case suppressUnchanged
}

extension SignalID {
    public var coalescing: CoalescingPolicy {
        switch self {
        case .geofence, .focus: .keepAll
        case .app, .wakeAlarm, .motion: .latestUnsent
        case .power, .network: .suppressUnchanged
        }
    }

    /// Urgent signals flush at once instead of after the coalescing window.
    public var isUrgent: Bool { self == .geofence || self == .focus }
}

/// What a source hands to the hub.
public struct ObservationDraft: Sendable, Equatable {
    public var observedAt: Date
    public var payload: PhoneObservation.Payload
    public var wake: WakeReason
    /// Local-only note for the transparency log (for example "första läget
    /// efter att hemmet sparades"). Never sent.
    public var note: DraftNote?

    public init(observedAt: Date, payload: PhoneObservation.Payload, wake: WakeReason, note: DraftNote? = nil) {
        self.observedAt = observedAt
        self.payload = payload
        self.wake = wake
        self.note = note
    }

    public var signal: SignalID { payload.signal }
}

public enum DraftNote: String, Codable, Sendable, Equatable {
    /// The first geofence determination after the home zone was (re)placed.
    case initialDetermination
}

/// Why an observation was not queued (or was removed before sending). Each
/// one is logged, so silent drops stay diagnosable.
public enum SkipReason: String, Codable, Sendable, Equatable {
    /// "Skicka telefonsignaler" is off.
    case masterOff
    /// The user turned this signal off.
    case disabledLocally
    /// `GET /api/v1/phone/config` says the server does not accept it.
    case disabledOnServer
    /// No paired server.
    case notPaired
    /// Same value as the last queued one, recently.
    case unchanged
    /// CLMonitor reported `.unknown` / `.unmonitored`.
    case unknownState
    /// Same geofence state as the last one reported.
    case sameState
    /// Location permission does not allow it.
    case noPermission
    /// No home zone placed yet.
    case noHome
}

/// A non-send reported by a source (for example a CLMonitor `.unknown`).
public struct SkippedDraft: Sendable, Equatable {
    public var signal: SignalID
    public var reason: SkipReason
    public var wake: WakeReason
    public var at: Date
    /// What would have been sent, when there is something to show.
    public var payload: PhoneObservation.Payload?
    public var note: DraftNote?

    public init(signal: SignalID, reason: SkipReason, wake: WakeReason, at: Date, payload: PhoneObservation.Payload? = nil, note: DraftNote? = nil) {
        self.signal = signal
        self.reason = reason
        self.wake = wake
        self.at = at
        self.payload = payload
        self.note = note
    }
}

/// Something a source reports to the hub.
public enum SourceOutput: Sendable, Equatable {
    case observation(ObservationDraft)
    case skipped(SkippedDraft)
    /// Why a source is degraded right now (CLMonitor diagnostics such as
    /// `insufficientlyInUse` or `accuracyLimited`). Shown, never sent.
    case diagnostics(SignalID, [String])
}
