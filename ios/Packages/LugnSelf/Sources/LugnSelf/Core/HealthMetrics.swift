import Foundation

/// The rest of what Health keeps, most of it from an Apple Watch: one value
/// per day for each. Read now so the history is on hand when Lugn has a use
/// for it; the Jag tab lists it under Klockan.
///
/// Values are stored in the units the app shows: percentages as 0–100,
/// times in minutes, speeds in metres per second, lengths in metres unless
/// noted.
public enum HealthMetric: String, Codable, Sendable, CaseIterable, Hashable {
    // Heart and breathing
    case walkingHeartRate, heartRateRecovery, cardioFitness, bloodOxygen
    case respiratoryRate, wristTemperature, breathingDisturbances, afibBurden
    // The day
    case exerciseMinutes, standHours, standMinutes, moveMinutes, daylight
    case flightsClimbed, restingEnergy, effort, mindfulMinutes
    // Walking, running, cycling, swimming
    case walkingSpeed, stepLength, walkingAsymmetry, doubleSupport, walkingSteadiness
    case stairAscent, stairDescent, sixMinuteWalk
    case runningSpeed, runningPower, runningStride, verticalOscillation, groundContact
    case cyclingDistance, swimmingDistance
    // Sound
    case environmentalSound, headphoneSound, loudEnvironment, loudHeadphones
    // Notifications from the watch
    case highHeartRate, lowHeartRate, irregularRhythm, breathingNotification, lowCardioFitness
    // Mind and body
    case stateOfMind, bodyMass

    public enum Group: String, Sendable, CaseIterable {
        case heart, day, movement, sound, alerts, mind
    }

    /// How a day's samples become one value.
    public enum Kind: Sendable {
        /// The day's sum (minutes, steps, events).
        case total
        /// The day's mean, with its lowest and highest sample.
        case average
    }

    public var group: Group {
        switch self {
        case .walkingHeartRate, .heartRateRecovery, .cardioFitness, .bloodOxygen,
             .respiratoryRate, .wristTemperature, .breathingDisturbances, .afibBurden: .heart
        case .exerciseMinutes, .standHours, .standMinutes, .moveMinutes, .daylight,
             .flightsClimbed, .restingEnergy, .effort, .mindfulMinutes: .day
        case .walkingSpeed, .stepLength, .walkingAsymmetry, .doubleSupport, .walkingSteadiness,
             .stairAscent, .stairDescent, .sixMinuteWalk, .runningSpeed, .runningPower,
             .runningStride, .verticalOscillation, .groundContact, .cyclingDistance, .swimmingDistance: .movement
        case .environmentalSound, .headphoneSound, .loudEnvironment, .loudHeadphones: .sound
        case .highHeartRate, .lowHeartRate, .irregularRhythm, .breathingNotification, .lowCardioFitness: .alerts
        case .stateOfMind, .bodyMass: .mind
        }
    }

    public var kind: Kind {
        switch self {
        case .exerciseMinutes, .standHours, .standMinutes, .moveMinutes, .daylight,
             .flightsClimbed, .restingEnergy, .mindfulMinutes, .cyclingDistance, .swimmingDistance,
             .loudEnvironment, .loudHeadphones, .highHeartRate, .lowHeartRate, .irregularRhythm,
             .breathingNotification, .lowCardioFitness: .total
        default: .average
        }
    }

    /// Notifications are counted, not measured: a day without one has none.
    public var isEvent: Bool { group == .alerts || self == .loudEnvironment || self == .loudHeadphones }
}

/// One metric on one day.
public struct MetricDay: Codable, Sendable, Equatable {
    public var metric: HealthMetric
    /// Start of the local day.
    public var day: Date
    /// The sum for a total, the mean for an average.
    public var value: Double
    public var low: Double?
    public var high: Double?

    public init(metric: HealthMetric, day: Date, value: Double, low: Double? = nil, high: Double? = nil) {
        self.metric = metric
        self.day = day
        self.value = value
        self.low = low
        self.high = high
    }
}
