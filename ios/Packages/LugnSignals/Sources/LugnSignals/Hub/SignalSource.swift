import Foundation

/// One per signal. Sources never touch the network; they only report.
public protocol SignalSource: AnyObject, Sendable {
    var signal: SignalID { get }
    /// Begin observing. Called when the signal becomes effective (toggle on,
    /// server flag on, pairing present) and at launch. `emit` returns true
    /// when an observation was queued (on disk).
    func start(emit: @escaping @Sendable (SourceOutput) async -> Bool) async
    func stop() async
    /// A fresh reading on a wake (power, network), or `nil` for edge-only
    /// sources.
    func snapshot(reason: WakeReason) async -> ObservationDraft?
    /// New preferences (for example a moved home zone).
    func apply(_ preferences: SignalPreferences) async
}

extension SignalSource {
    public func snapshot(reason: WakeReason) async -> ObservationDraft? { nil }
    public func apply(_ preferences: SignalPreferences) async {}
}

/// Keeps the process alive while queued work is sent. On iOS this wraps
/// `beginBackgroundTask`; the expiry handler cancels the work, and since every
/// event is already on disk, a cancelled send only delays it.
public protocol BackgroundRunner: Sendable {
    func run(named name: String, _ work: @escaping @Sendable () async -> Void) async
}

/// Asks iOS for (or withdraws) the next background refresh.
public protocol RefreshScheduler: Sendable {
    func schedule()
    func cancel()
}

public struct NoRefreshScheduler: RefreshScheduler {
    public init() {}
    public func schedule() {}
    public func cancel() {}
}

public struct InlineRunner: BackgroundRunner {
    public init() {}
    public func run(named name: String, _ work: @escaping @Sendable () async -> Void) async { await work() }
}
