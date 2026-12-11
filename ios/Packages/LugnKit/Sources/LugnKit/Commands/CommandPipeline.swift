import Foundation

/// Where an optimistic command is in its life.
///
/// ```
/// sending ──accept──▶ waiting ──confirm──▶ confirmed
///    │                  │
///    └──(slowAfter)─────┴──▶ slow ──confirm──▶ confirmed
///    any non-terminal ──reject/fail/timeout──▶ failed
/// ```
/// `slow` is still in flight: it can confirm or fail later.
public enum CommandPhase: Sendable, Equatable {
    /// Dispatched; the server has not accepted it yet.
    case sending
    /// Accepted; waiting for the room to show the result.
    case waiting
    /// In flight longer than expected (before or after acceptance).
    case slow
    case confirmed
    case failed(CommandFailure)

    public var isTerminal: Bool {
        switch self {
        case .confirmed, .failed: true
        case .sending, .waiting, .slow: false
        }
    }
}

public enum CommandFailure: Sendable, Equatable {
    /// The server refused the request (validation, conflict, policy).
    case rejected(reason: String?)
    /// The request never reached the server or the response was lost.
    case transport
    /// The server accepted it but reported a failure later.
    case serverFailed(reason: String?)
    /// No confirmation within the timeout.
    case timedOut
    /// Something newer (another client, a routine) replaced this intent.
    case superseded
}

public struct PendingCommand: Sendable, Equatable, Identifiable {
    public let id: CommandID
    public let command: RoomCommand
    public let issuedAt: Date
    public internal(set) var phase: CommandPhase
    public internal(set) var acceptedAt: Date?
    /// Server revision at acceptance. Only later snapshots may confirm.
    public internal(set) var acceptedRevision: Int?
    public internal(set) var acceptedInstance: String?
    public internal(set) var settledAt: Date?

    public var slot: CommandSlot { command.slot }
}

public struct CommandTiming: Sendable, Equatable {
    /// In flight this long → `slow`.
    public var slowAfter: TimeInterval
    /// In flight this long → `failed(.timedOut)`.
    public var failAfter: TimeInterval
    /// How long a confirmed command stays visible.
    public var confirmedLinger: TimeInterval
    /// How long a failed command stays visible.
    public var failedLinger: TimeInterval

    public init(slowAfter: TimeInterval = 3, failAfter: TimeInterval = 30, confirmedLinger: TimeInterval = 2, failedLinger: TimeInterval = 6) {
        self.slowAfter = slowAfter
        self.failAfter = failAfter
        self.confirmedLinger = confirmedLinger
        self.failedLinger = failedLinger
    }

    public static let standard = CommandTiming()
}

/// The optimistic command state machine. Pure and clock-free: every event
/// carries its own time, so tests drive it deterministically.
///
/// Rules:
/// - One live command per `CommandSlot`; a newer one silently replaces the older.
/// - Terminal phases ignore later events.
/// - State reconciliation confirms only accepted commands, and only with a
///   state at or after the acceptance revision (the server's acceptance
///   revision already includes the accepted change), or from a new instance.
/// - `confirm` settles any in-flight command directly: a `confirmed` command
///   response, or a command whose result the state cannot show.
public struct CommandPipeline: Sendable, Equatable {
    public private(set) var commands: [PendingCommand] = []
    public var timing: CommandTiming

    public init(timing: CommandTiming = .standard) {
        self.timing = timing
    }

    /// Starts tracking a command. Returns ids of commands it superseded.
    @discardableResult
    public mutating func begin(_ command: RoomCommand, id: CommandID, at now: Date) -> [CommandID] {
        let superseded = commands.filter { $0.slot == command.slot }.map(\.id)
        commands.removeAll { $0.slot == command.slot }
        commands.append(PendingCommand(id: id, command: command, issuedAt: now, phase: .sending))
        return superseded
    }

    public mutating func accept(_ id: CommandID, revision: Int?, instance: String?, at now: Date) {
        update(id) { command in
            guard !command.phase.isTerminal, command.acceptedAt == nil else { return }
            command.acceptedAt = now
            command.acceptedRevision = revision
            command.acceptedInstance = instance
            if command.phase == .sending { command.phase = .waiting }
        }
    }

    /// Explicit confirmation (a `confirmed` response, or acceptance of a
    /// command the state cannot show).
    public mutating func confirm(_ id: CommandID, at now: Date) {
        update(id) { command in
            guard !command.phase.isTerminal else { return }
            command.phase = .confirmed
            command.settledAt = now
        }
    }

    public mutating func fail(_ id: CommandID, _ failure: CommandFailure, at now: Date) {
        update(id) { command in
            guard !command.phase.isTerminal else { return }
            command.phase = .failed(failure)
            command.settledAt = now
        }
    }

    /// Confirms accepted commands that a current-enough state shows as achieved.
    public mutating func reconcile(with snapshot: StateView, at now: Date) {
        for index in commands.indices {
            let command = commands[index]
            guard command.phase == .waiting || command.phase == .slow,
                  command.acceptedAt != nil,
                  Self.isCurrent(snapshot, for: command)
            else { continue }
            if command.command.isSatisfied(by: snapshot) {
                commands[index].phase = .confirmed
                commands[index].settledAt = now
            }
        }
    }

    /// Advances time: marks slow, times out, and prunes settled commands.
    public mutating func tick(_ now: Date) {
        for index in commands.indices {
            let command = commands[index]
            guard !command.phase.isTerminal else { continue }
            let age = now.timeIntervalSince(command.issuedAt)
            if age >= timing.failAfter {
                commands[index].phase = .failed(.timedOut)
                commands[index].settledAt = now
            } else if age >= timing.slowAfter {
                commands[index].phase = .slow
            }
        }
        commands.removeAll { command in
            guard let settledAt = command.settledAt else { return false }
            let linger = command.phase == .confirmed ? timing.confirmedLinger : timing.failedLinger
            return now.timeIntervalSince(settledAt) >= linger
        }
    }

    public func command(_ id: CommandID) -> PendingCommand? {
        commands.first { $0.id == id }
    }

    public func latest(for slot: CommandSlot) -> PendingCommand? {
        commands.last { $0.slot == slot }
    }

    /// Whether anything still needs time-based updates.
    public var needsTicks: Bool { !commands.isEmpty }

    /// The earliest time at which `tick` would change something (slow,
    /// timed out, or pruned), or `nil` when nothing is pending.
    public var nextDeadline: Date? {
        commands.compactMap { command -> Date? in
            if let settledAt = command.settledAt {
                let linger = command.phase == .confirmed ? timing.confirmedLinger : timing.failedLinger
                return settledAt.addingTimeInterval(linger)
            }
            guard !command.phase.isTerminal else { return nil }
            if command.phase != .slow {
                return command.issuedAt.addingTimeInterval(min(timing.slowAfter, timing.failAfter))
            }
            return command.issuedAt.addingTimeInterval(timing.failAfter)
        }.min()
    }

    private mutating func update(_ id: CommandID, _ body: (inout PendingCommand) -> Void) {
        guard let index = commands.firstIndex(where: { $0.id == id }) else { return }
        body(&commands[index])
    }

    private static func isCurrent(_ snapshot: StateView, for command: PendingCommand) -> Bool {
        if let instance = command.acceptedInstance, instance != snapshot.instanceId { return true }
        guard let revision = command.acceptedRevision else { return true }
        return snapshot.revision >= revision
    }
}
