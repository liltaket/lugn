import Foundation

// `POST /api/v1/health/days` (scope `health:write`): daily health summaries
// for the owner's own server. Times are whole milliseconds since 1970.

public struct HealthUpload: Codable, Sendable, Equatable {
    /// The phone's IANA time zone; `date` values are local to it.
    public var timeZone: String
    /// 1–62 days.
    public var days: [HealthDayUpload]

    public init(timeZone: String, days: [HealthDayUpload]) {
        self.timeZone = timeZone
        self.days = days
    }
}

public struct HealthDayUpload: Codable, Sendable, Equatable {
    public struct Sleep: Codable, Sendable, Equatable {
        public struct Stages: Codable, Sendable, Equatable {
            public var awake, rem, core, deep, unspecified: Double
            public init(awake: Double, rem: Double, core: Double, deep: Double, unspecified: Double) {
                self.awake = awake; self.rem = rem; self.core = core; self.deep = deep; self.unspecified = unspecified
            }
        }
        public var start: Int64
        public var end: Int64
        public var asleepSeconds: Double
        public var inBedSeconds: Double?
        public var stages: Stages?
        public var napSeconds: Double?
        public var source: String?
        public init(start: Int64, end: Int64, asleepSeconds: Double, inBedSeconds: Double? = nil, stages: Stages? = nil, napSeconds: Double? = nil, source: String? = nil) {
            self.start = start; self.end = end; self.asleepSeconds = asleepSeconds; self.inBedSeconds = inBedSeconds
            self.stages = stages; self.napSeconds = napSeconds; self.source = source
        }
    }

    public struct Activity: Codable, Sendable, Equatable {
        public var steps: Double?
        public var activeEnergyKcal: Double?
        public var distanceMeters: Double?
        /// `health` or `motion`.
        public var source: String?
        public init(steps: Double? = nil, activeEnergyKcal: Double? = nil, distanceMeters: Double? = nil, source: String? = nil) {
            self.steps = steps; self.activeEnergyKcal = activeEnergyKcal; self.distanceMeters = distanceMeters; self.source = source
        }
    }

    public struct Heart: Codable, Sendable, Equatable {
        public var restingBpm: Double?
        public var variabilityMs: Double?
        public var lowBpm: Double?
        public var highBpm: Double?
        public init(restingBpm: Double? = nil, variabilityMs: Double? = nil, lowBpm: Double? = nil, highBpm: Double? = nil) {
            self.restingBpm = restingBpm; self.variabilityMs = variabilityMs; self.lowBpm = lowBpm; self.highBpm = highBpm
        }
    }

    public struct Metric: Codable, Sendable, Equatable {
        public var value: Double
        public var low: Double?
        public var high: Double?
        public init(value: Double, low: Double? = nil, high: Double? = nil) {
            self.value = value; self.low = low; self.high = high
        }
    }

    public struct Workout: Codable, Sendable, Equatable {
        /// Lower-case UUID.
        public var id: String
        public var kind: String
        public var start: Int64
        public var durationSeconds: Double
        public var energyKcal: Double?
        public var distanceMeters: Double?
        public init(id: String, kind: String, start: Int64, durationSeconds: Double, energyKcal: Double? = nil, distanceMeters: Double? = nil) {
            self.id = id; self.kind = kind; self.start = start; self.durationSeconds = durationSeconds
            self.energyKcal = energyKcal; self.distanceMeters = distanceMeters
        }
    }

    /// `YYYY-MM-DD`, local.
    public var date: String
    public var sleep: Sleep?
    public var activity: Activity?
    public var heart: Heart?
    public var metrics: [String: Metric]?
    public var workouts: [Workout]?

    public init(date: String, sleep: Sleep? = nil, activity: Activity? = nil, heart: Heart? = nil, metrics: [String: Metric]? = nil, workouts: [Workout]? = nil) {
        self.date = date; self.sleep = sleep; self.activity = activity; self.heart = heart; self.metrics = metrics; self.workouts = workouts
    }

    public var isEmpty: Bool { sleep == nil && activity == nil && heart == nil && (metrics ?? [:]).isEmpty && (workouts ?? []).isEmpty }
}

public struct HealthUploadResponse: Codable, Sendable, Equatable {
    public var stored: Int
    public var serverTime: Date
}
