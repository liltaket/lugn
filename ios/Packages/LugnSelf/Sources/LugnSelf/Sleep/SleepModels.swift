import Foundation

/// A sleep stage as Health records it. `unspecified` is "asleep" from a
/// source that does not measure stages (an iPhone sleep app, older watches).
public enum SleepStage: String, Codable, Sendable, CaseIterable {
    case awake, rem, core, deep, unspecified

    public var isAsleep: Bool { self != .awake }

    /// Tie-break inside one source when its own samples overlap.
    var depth: Int {
        switch self {
        case .deep: 4
        case .rem: 3
        case .core: 2
        case .unspecified: 1
        case .awake: 0
        }
    }

    var isMeasuredStage: Bool { self == .rem || self == .core || self == .deep }
}

/// One raw sample, independent of HealthKit so aggregation is testable.
public struct SleepSample: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        /// Time in bed (sleep schedule, some apps). Not sleep by itself.
        case inBed
        case stage(SleepStage)
    }

    public var start: Date
    public var end: Date
    public var kind: Kind
    /// Stable source identity (bundle identifier).
    public var source: String
    /// What the user would call the source ("Apple Watch", an app name).
    public var sourceName: String

    public init(start: Date, end: Date, kind: Kind, source: String, sourceName: String? = nil) {
        self.start = start
        self.end = end
        self.kind = kind
        self.source = source
        self.sourceName = sourceName ?? source
    }
}

/// A run of one stage in the merged timeline.
public struct SleepSegment: Codable, Sendable, Equatable {
    public var start: Date
    public var end: Date
    public var stage: SleepStage

    public init(start: Date, end: Date, stage: SleepStage) {
        self.start = start
        self.end = end
        self.stage = stage
    }

    public var duration: TimeInterval { end.timeIntervalSince(start) }
}

/// Seconds per stage.
public struct StageTotals: Codable, Sendable, Equatable {
    public var awake: TimeInterval = 0
    public var rem: TimeInterval = 0
    public var core: TimeInterval = 0
    public var deep: TimeInterval = 0
    public var unspecified: TimeInterval = 0

    public init(awake: TimeInterval = 0, rem: TimeInterval = 0, core: TimeInterval = 0, deep: TimeInterval = 0, unspecified: TimeInterval = 0) {
        self.awake = awake
        self.rem = rem
        self.core = core
        self.deep = deep
        self.unspecified = unspecified
    }

    public subscript(stage: SleepStage) -> TimeInterval {
        get {
            switch stage {
            case .awake: awake
            case .rem: rem
            case .core: core
            case .deep: deep
            case .unspecified: unspecified
            }
        }
        set {
            switch stage {
            case .awake: awake = newValue
            case .rem: rem = newValue
            case .core: core = newValue
            case .deep: deep = newValue
            case .unspecified: unspecified = newValue
            }
        }
    }

    public var asleep: TimeInterval { rem + core + deep + unspecified }
}

/// One continuous sleep: the night's main sleep or a nap.
public struct SleepPeriod: Codable, Sendable, Equatable {
    /// The merged timeline, one source per instant.
    public var segments: [SleepSegment]
    public var totals: StageTotals
    /// Union of in-bed samples and the timeline. Never counts an overlap twice.
    public var timeInBed: TimeInterval
    /// First and last moment of anything recorded.
    public var start: Date
    public var end: Date
    /// The best source (the one with stages, else the most coverage).
    public var sourceName: String?
    /// The best source measured REM, core and deep.
    public var hasStages: Bool

    public var asleep: TimeInterval { totals.asleep }
    /// First and last asleep moment, `nil` with in-bed data only.
    public var asleepSpan: DateInterval? {
        guard let first = segments.first(where: { $0.stage.isAsleep }),
              let last = segments.last(where: { $0.stage.isAsleep }) else { return nil }
        return DateInterval(start: first.start, end: last.end)
    }
}

/// A night, named by the day you woke up. Naps are the day's daytime sleep.
public struct SleepNight: Codable, Sendable, Equatable, Identifiable {
    public var id: Date { day }
    /// Start of the local day the sleep ended in.
    public var day: Date
    public var main: SleepPeriod
    public var naps: [SleepPeriod]

    public init(day: Date, main: SleepPeriod, naps: [SleepPeriod] = []) {
        self.day = day
        self.main = main
        self.naps = naps
    }
}
