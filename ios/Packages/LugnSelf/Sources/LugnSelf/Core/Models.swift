import Foundation

/// Namespace for the on-device "Jag" data: health, sleep, activity and places.
public enum LugnSelf {}

// MARK: Access

/// What the app may know about Health. HealthKit never says whether *read*
/// access was granted: after the sheet has been shown the answer is "asked",
/// and an empty result can mean denied, no data or no Apple Watch.
public enum HealthAccess: String, Codable, Sendable, Equatable {
    /// No Health on this device (iPad without Health, some managed devices).
    case unavailable
    /// The permission sheet has not been shown for every type we read.
    case notAsked
    /// The sheet was shown. Granted or denied is unknowable for reads.
    case asked
}

/// Core Motion pedometer permission.
public enum MotionAccess: String, Codable, Sendable, Equatable {
    case unavailable, notAsked, denied, allowed
}

/// Location permission as visits need it.
public enum PlacesAccess: String, Codable, Sendable, Equatable {
    case unavailable, notAsked, denied
    /// While-in-use: visits arrive only while the app runs.
    case whileUsing
    case always
}

// MARK: Activity

public struct DayActivity: Codable, Sendable, Equatable, Identifiable {
    public enum Source: String, Codable, Sendable { case health, motion }

    public var id: Date { day }
    /// Start of the local day.
    public var day: Date
    public var steps: Double?
    /// Kilocalories.
    public var activeEnergy: Double?
    /// Metres walked or run.
    public var distance: Double?
    public var source: Source

    public init(day: Date, steps: Double? = nil, activeEnergy: Double? = nil, distance: Double? = nil, source: Source) {
        self.day = day
        self.steps = steps
        self.activeEnergy = activeEnergy
        self.distance = distance
        self.source = source
    }

    public var isEmpty: Bool { (steps ?? 0) == 0 && (activeEnergy ?? 0) == 0 && (distance ?? 0) == 0 }
}

// MARK: Heart

public struct DayHeart: Codable, Sendable, Equatable, Identifiable {
    public var id: Date { day }
    public var day: Date
    /// Resting heart rate, beats per minute.
    public var resting: Double?
    /// Heart rate variability (SDNN), milliseconds.
    public var variability: Double?
    public var low: Double?
    public var high: Double?

    public init(day: Date, resting: Double? = nil, variability: Double? = nil, low: Double? = nil, high: Double? = nil) {
        self.day = day
        self.resting = resting
        self.variability = variability
        self.low = low
        self.high = high
    }

    public var isEmpty: Bool { resting == nil && variability == nil && low == nil && high == nil }
}

/// Lowest and highest heart rate within one hour.
public struct HourHeart: Codable, Sendable, Equatable, Identifiable {
    public var id: Date { hour }
    public var hour: Date
    public var low: Double
    public var high: Double

    public init(hour: Date, low: Double, high: Double) {
        self.hour = hour
        self.low = low
        self.high = high
    }
}

// MARK: Workouts

public struct WorkoutSummary: Codable, Sendable, Equatable, Identifiable {
    public enum Kind: String, Codable, Sendable, CaseIterable {
        case walking, running, cycling, swimming, hiking, strength, yoga, dance, other
    }

    public var id: UUID
    public var kind: Kind
    public var start: Date
    public var duration: TimeInterval
    /// Kilocalories.
    public var energy: Double?
    /// Metres.
    public var distance: Double?

    public init(id: UUID = UUID(), kind: Kind, start: Date, duration: TimeInterval, energy: Double? = nil, distance: Double? = nil) {
        self.id = id
        self.kind = kind
        self.start = start
        self.duration = duration
        self.energy = energy
        self.distance = distance
    }
}

// MARK: Snapshot

/// Everything the Jag tab shows from Health and Motion, as last read. Cached
/// on the phone so the tab opens with content and Health is read at most
/// every `SelfStore.freshFor`.
public struct SelfSnapshot: Codable, Sendable, Equatable {
    /// The newest read, recent days or full.
    public var fetchedAt: Date?
    /// The newest full read (30 days, workouts, today's heart): what the
    /// detail views need. The overview reads only the last week.
    public var fullFetchedAt: Date?
    public var nights: [SleepNight]
    public var days: [DayActivity]
    public var heart: [DayHeart]
    public var heartToday: [HourHeart]
    public var workouts: [WorkoutSummary]
    /// Everything else Health has, one value per metric and day.
    public var metrics: [MetricDay]

    public init(fetchedAt: Date? = nil, fullFetchedAt: Date? = nil, nights: [SleepNight] = [], days: [DayActivity] = [], heart: [DayHeart] = [], heartToday: [HourHeart] = [], workouts: [WorkoutSummary] = [], metrics: [MetricDay] = []) {
        self.fetchedAt = fetchedAt
        self.fullFetchedAt = fullFetchedAt
        self.nights = nights
        self.days = days
        self.heart = heart
        self.heartToday = heartToday
        self.workouts = workouts
        self.metrics = metrics
    }

    private enum CodingKeys: String, CodingKey {
        case fetchedAt, fullFetchedAt, nights, days, heart, heartToday, workouts, metrics
    }

    /// A cache written before a field existed still opens.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        fetchedAt = try c.decodeIfPresent(Date.self, forKey: .fetchedAt)
        fullFetchedAt = try c.decodeIfPresent(Date.self, forKey: .fullFetchedAt)
        nights = try c.decodeIfPresent([SleepNight].self, forKey: .nights) ?? []
        days = try c.decodeIfPresent([DayActivity].self, forKey: .days) ?? []
        heart = try c.decodeIfPresent([DayHeart].self, forKey: .heart) ?? []
        heartToday = try c.decodeIfPresent([HourHeart].self, forKey: .heartToday) ?? []
        workouts = try c.decodeIfPresent([WorkoutSummary].self, forKey: .workouts) ?? []
        metrics = try c.decodeIfPresent([MetricDay].self, forKey: .metrics) ?? []
    }

    public static let empty = SelfSnapshot()
}
