import Foundation

/// How much the app currently trusts what it shows.
public enum ConnectionState: Sendable, Equatable {
    /// Nothing heard yet this session and no failure yet. Cached data, if any,
    /// is shown meanwhile.
    case connecting
    /// The event stream is up and has been heard from recently.
    case live
    /// Heard this session, but not within the threshold (or the stream is not up).
    case stale(lastContact: Date)
    /// Cannot reach the server. `since` is the last moment the app had fresh
    /// truth: last contact this session, else the cached snapshot's time, else
    /// the first failure.
    case offline(since: Date)
}

/// Derives `ConnectionState` from transport facts. Pure; time is passed in.
public struct ConnectionMonitor: Sendable, Equatable {
    /// No event for this long while connected → stale. Server heartbeats every ~5 s.
    public var staleAfter: TimeInterval

    /// Last fresh truth: contact this session, or the cached snapshot's time.
    public private(set) var lastContact: Date?
    public private(set) var heardThisSession = false
    public private(set) var isStreaming = false
    public private(set) var failingSince: Date?

    /// - Parameter cachedContact: when the cached snapshot was last fresh, if any.
    public init(staleAfter: TimeInterval = 15, cachedContact: Date? = nil) {
        self.staleAfter = staleAfter
        self.lastContact = cachedContact
    }

    /// Any successful response or stream event.
    public mutating func didHear(at now: Date) {
        lastContact = now
        heardThisSession = true
        failingSince = nil
    }

    public mutating func streamOpened(at now: Date) {
        isStreaming = true
        didHear(at: now)
    }

    /// A request or the stream failed.
    public mutating func didFail(at now: Date) {
        isStreaming = false
        if failingSince == nil { failingSince = now }
    }

    /// Deliberate stop (app backgrounded). Not a failure.
    public mutating func stopped() {
        isStreaming = false
    }

    public func state(at now: Date) -> ConnectionState {
        if let failingSince {
            return .offline(since: lastContact ?? failingSince)
        }
        guard heardThisSession, let lastContact else { return .connecting }
        if isStreaming, now.timeIntervalSince(lastContact) < staleAfter { return .live }
        return .stale(lastContact: lastContact)
    }

    /// When `state(at:)` changes next without any new event (live → stale),
    /// or `nil` when only an event can change it.
    public func nextChange(after now: Date) -> Date? {
        guard failingSince == nil, heardThisSession, isStreaming, let lastContact else { return nil }
        let stale = lastContact.addingTimeInterval(staleAfter)
        return stale > now ? stale : nil
    }
}
