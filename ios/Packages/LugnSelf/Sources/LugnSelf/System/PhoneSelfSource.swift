#if os(iOS)
import CoreMotion
import Foundation
import HealthKit

/// HealthKit (read-only) and the Core Motion pedometer. Every call is one
/// query that returns and stops. HealthKit merges overlapping sources itself
/// in statistics queries (by the user's source priority); sleep is merged by
/// `SleepAggregator`.
///
/// `HKHealthStore` and `CMPedometer` are thread-safe; the class holds no
/// mutable state.
final class PhoneSelfSource: SelfDataSource, @unchecked Sendable {
    private let store = HKHealthStore()
    private let pedometerSensor = CMPedometer()

    static let readTypes: Set<HKObjectType> = {
        var types: Set<HKObjectType> = [
            HKCategoryType(.sleepAnalysis),
            HKQuantityType(.stepCount),
            HKQuantityType(.activeEnergyBurned),
            HKQuantityType(.distanceWalkingRunning),
            HKQuantityType(.restingHeartRate),
            HKQuantityType(.heartRateVariabilitySDNN),
            HKQuantityType(.heartRate),
            HKObjectType.workoutType(),
        ]
        for metric in HealthMetric.allCases { types.insert(read(metric).type) }
        return types
    }()

    private static let bpm = HKUnit.count().unitDivided(by: .minute())

    // MARK: Access

    func healthAccess() async -> HealthAccess {
        guard HKHealthStore.isHealthDataAvailable() else { return .unavailable }
        do {
            return switch try await store.statusForAuthorizationRequest(toShare: [], read: Self.readTypes) {
            case .unnecessary: .asked
            default: .notAsked
            }
        } catch {
            return .notAsked
        }
    }

    func requestHealth() async -> HealthAccess {
        guard HKHealthStore.isHealthDataAvailable() else { return .unavailable }
        try? await store.requestAuthorization(toShare: [], read: Self.readTypes)
        return await healthAccess()
    }

    func motionAccess() async -> MotionAccess {
        guard CMPedometer.isStepCountingAvailable() else { return .unavailable }
        return switch CMPedometer.authorizationStatus() {
        case .authorized: .allowed
        case .denied, .restricted: .denied
        case .notDetermined: .notAsked
        @unknown default: .notAsked
        }
    }

    func requestMotion() async -> MotionAccess {
        guard CMPedometer.isStepCountingAvailable() else { return .unavailable }
        let now = Date()
        _ = try? await count(from: now.addingTimeInterval(-3600), to: now)
        return await motionAccess()
    }

    // MARK: Sleep

    func sleepSamples(in interval: DateInterval) async throws -> [SleepSample] {
        let predicate = HKQuery.predicateForSamples(withStart: interval.start, end: interval.end)
        let descriptor = HKSampleQueryDescriptor(
            predicates: [.categorySample(type: HKCategoryType(.sleepAnalysis), predicate: predicate)],
            sortDescriptors: [SortDescriptor(\.startDate)]
        )
        return try await descriptor.result(for: store).compactMap(Self.sample)
    }

    static func sample(_ sample: HKCategorySample) -> SleepSample? {
        let kind: SleepSample.Kind
        switch HKCategoryValueSleepAnalysis(rawValue: sample.value) {
        case .inBed: kind = .inBed
        case .asleepUnspecified: kind = .stage(.unspecified)
        case .awake: kind = .stage(.awake)
        case .asleepCore: kind = .stage(.core)
        case .asleepDeep: kind = .stage(.deep)
        case .asleepREM: kind = .stage(.rem)
        default: return nil
        }
        let revision = sample.sourceRevision
        // A generic name: the watch's own name usually contains the owner's.
        let name = revision.productType?.hasPrefix("Watch") == true ? "Apple Watch" : revision.source.name
        return SleepSample(start: sample.startDate, end: sample.endDate, kind: kind, source: revision.source.bundleIdentifier, sourceName: name)
    }

    // MARK: Activity and heart

    func activity(in interval: DateInterval, calendar: Calendar) async throws -> [DayActivity] {
        async let steps = daily(.stepCount, .cumulativeSum, unit: .count(), interval: interval, calendar: calendar)
        async let energy = daily(.activeEnergyBurned, .cumulativeSum, unit: .kilocalorie(), interval: interval, calendar: calendar)
        async let distance = daily(.distanceWalkingRunning, .cumulativeSum, unit: .meter(), interval: interval, calendar: calendar)
        let (s, e, d) = try await (steps, energy, distance)
        let days = Set(s.keys).union(e.keys).union(d.keys)
        return days.sorted().map { day in
            DayActivity(day: day, steps: s[day]?.sum, activeEnergy: e[day]?.sum, distance: d[day]?.sum, source: .health)
        }
    }

    func heart(in interval: DateInterval, calendar: Calendar) async throws -> [DayHeart] {
        async let resting = daily(.restingHeartRate, .discreteAverage, unit: Self.bpm, interval: interval, calendar: calendar)
        async let variability = daily(.heartRateVariabilitySDNN, .discreteAverage, unit: .secondUnit(with: .milli), interval: interval, calendar: calendar)
        async let range = daily(.heartRate, [.discreteMin, .discreteMax], unit: Self.bpm, interval: interval, calendar: calendar)
        let (r, v, h) = try await (resting, variability, range)
        let days = Set(r.keys).union(v.keys).union(h.keys)
        return days.sorted().map { day in
            DayHeart(day: day, resting: r[day]?.average, variability: v[day]?.average, low: h[day]?.min, high: h[day]?.max)
        }
    }

    func heartHours(in interval: DateInterval, calendar: Calendar) async throws -> [HourHeart] {
        let values = try await statistics(.heartRate, [.discreteMin, .discreteMax], unit: Self.bpm, interval: interval, step: DateComponents(hour: 1), anchor: calendar.startOfDay(for: interval.start))
        return values.keys.sorted().compactMap { hour in
            guard let low = values[hour]?.min, let high = values[hour]?.max else { return nil }
            return HourHeart(hour: hour, low: low, high: high)
        }
    }

    func workouts(in interval: DateInterval, limit: Int) async throws -> [WorkoutSummary] {
        let predicate = HKQuery.predicateForSamples(withStart: interval.start, end: interval.end)
        let descriptor = HKSampleQueryDescriptor(
            predicates: [.workout(predicate)],
            sortDescriptors: [SortDescriptor(\.startDate, order: .reverse)],
            limit: limit
        )
        return try await descriptor.result(for: store).map { workout in
            let energy = workout.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity()?.doubleValue(for: .kilocalorie())
            let distance = [HKQuantityType(.distanceWalkingRunning), HKQuantityType(.distanceCycling), HKQuantityType(.distanceSwimming)]
                .lazy.compactMap { workout.statistics(for: $0)?.sumQuantity()?.doubleValue(for: .meter()) }.first
            return WorkoutSummary(id: workout.uuid, kind: Self.kind(workout.workoutActivityType), start: workout.startDate, duration: workout.duration, energy: energy, distance: distance)
        }
    }

    static func kind(_ type: HKWorkoutActivityType) -> WorkoutSummary.Kind {
        switch type {
        case .walking: .walking
        case .running: .running
        case .cycling: .cycling
        case .swimming: .swimming
        case .hiking: .hiking
        case .traditionalStrengthTraining, .functionalStrengthTraining: .strength
        case .yoga: .yoga
        case .socialDance, .cardioDance: .dance
        default: .other
        }
    }

    // MARK: Everything else

    /// How one metric is read from HealthKit.
    enum Read {
        /// Daily statistics in `unit`, multiplied by `scale` (0–1 → %).
        case quantity(HKQuantityTypeIdentifier, HKUnit, scale: Double = 1)
        /// Samples per day: their count, or with `minutes` their duration.
        case category(HKCategoryTypeIdentifier, minutes: Bool = false, value: Int? = nil)
        /// Logged moods: the mean valence per day, -1 to 1.
        case stateOfMind

        var type: HKObjectType {
            switch self {
            case .quantity(let id, _, _): HKQuantityType(id)
            case .category(let id, _, _): HKCategoryType(id)
            case .stateOfMind: HKObjectType.stateOfMindType()
            }
        }
    }

    static func read(_ metric: HealthMetric) -> Read {
        let perMinute = HKUnit.count().unitDivided(by: .minute())
        let metresPerSecond = HKUnit.meter().unitDivided(by: .second())
        return switch metric {
        case .walkingHeartRate: .quantity(.walkingHeartRateAverage, perMinute)
        case .heartRateRecovery: .quantity(.heartRateRecoveryOneMinute, perMinute)
        case .cardioFitness: .quantity(.vo2Max, HKUnit(from: "ml/kg*min"))
        case .bloodOxygen: .quantity(.oxygenSaturation, .percent(), scale: 100)
        case .respiratoryRate: .quantity(.respiratoryRate, perMinute)
        case .wristTemperature: .quantity(.appleSleepingWristTemperature, .degreeCelsius())
        case .breathingDisturbances: .quantity(.appleSleepingBreathingDisturbances, .count())
        case .afibBurden: .quantity(.atrialFibrillationBurden, .percent(), scale: 100)
        case .exerciseMinutes: .quantity(.appleExerciseTime, .minute())
        case .standHours: .category(.appleStandHour, value: HKCategoryValueAppleStandHour.stood.rawValue)
        case .standMinutes: .quantity(.appleStandTime, .minute())
        case .moveMinutes: .quantity(.appleMoveTime, .minute())
        case .daylight: .quantity(.timeInDaylight, .minute())
        case .flightsClimbed: .quantity(.flightsClimbed, .count())
        case .restingEnergy: .quantity(.basalEnergyBurned, .kilocalorie())
        case .effort: .quantity(.physicalEffort, HKUnit(from: "kcal/hr*kg"))
        case .mindfulMinutes: .category(.mindfulSession, minutes: true)
        case .walkingSpeed: .quantity(.walkingSpeed, metresPerSecond)
        case .stepLength: .quantity(.walkingStepLength, .meter())
        case .walkingAsymmetry: .quantity(.walkingAsymmetryPercentage, .percent(), scale: 100)
        case .doubleSupport: .quantity(.walkingDoubleSupportPercentage, .percent(), scale: 100)
        case .walkingSteadiness: .quantity(.appleWalkingSteadiness, .percent(), scale: 100)
        case .stairAscent: .quantity(.stairAscentSpeed, metresPerSecond)
        case .stairDescent: .quantity(.stairDescentSpeed, metresPerSecond)
        case .sixMinuteWalk: .quantity(.sixMinuteWalkTestDistance, .meter())
        case .runningSpeed: .quantity(.runningSpeed, metresPerSecond)
        case .runningPower: .quantity(.runningPower, .watt())
        case .runningStride: .quantity(.runningStrideLength, .meter())
        case .verticalOscillation: .quantity(.runningVerticalOscillation, .meterUnit(with: .centi))
        case .groundContact: .quantity(.runningGroundContactTime, .secondUnit(with: .milli))
        case .cyclingDistance: .quantity(.distanceCycling, .meter())
        case .swimmingDistance: .quantity(.distanceSwimming, .meter())
        case .environmentalSound: .quantity(.environmentalAudioExposure, .decibelAWeightedSoundPressureLevel())
        case .headphoneSound: .quantity(.headphoneAudioExposure, .decibelAWeightedSoundPressureLevel())
        case .loudEnvironment: .category(.environmentalAudioExposureEvent)
        case .loudHeadphones: .category(.headphoneAudioExposureEvent)
        case .highHeartRate: .category(.highHeartRateEvent)
        case .lowHeartRate: .category(.lowHeartRateEvent)
        case .irregularRhythm: .category(.irregularHeartRhythmEvent)
        case .breathingNotification: .category(.sleepApneaEvent)
        case .lowCardioFitness: .category(.lowCardioFitnessEvent)
        case .stateOfMind: .stateOfMind
        case .bodyMass: .quantity(.bodyMass, .gramUnit(with: .kilo))
        }
    }

    func metrics(in interval: DateInterval, calendar: Calendar) async throws -> [MetricDay] {
        // One query per metric, all at once. A metric that fails (or that
        // Health has nothing for) is left out; only all failing throws.
        let results = await withTaskGroup(of: [MetricDay]?.self) { group in
            for metric in HealthMetric.allCases {
                group.addTask { try? await self.metric(metric, in: interval, calendar: calendar) }
            }
            var out: [[MetricDay]?] = []
            for await result in group { out.append(result) }
            return out
        }
        guard results.contains(where: { $0 != nil }) else { throw CocoaError(.fileReadNoPermission) }
        return results.compactMap { $0 }.flatMap { $0 }.sorted { ($0.day, $0.metric.rawValue) < ($1.day, $1.metric.rawValue) }
    }

    private func metric(_ metric: HealthMetric, in interval: DateInterval, calendar: Calendar) async throws -> [MetricDay] {
        let predicate = HKQuery.predicateForSamples(withStart: interval.start, end: interval.end)
        switch Self.read(metric) {
        case .quantity(let id, let unit, let scale):
            let options: HKStatisticsOptions = metric.kind == .total ? .cumulativeSum : [.discreteAverage, .discreteMin, .discreteMax]
            let values = try await daily(id, options, unit: unit, interval: interval, calendar: calendar)
            return values.compactMap { day, v in
                guard let value = metric.kind == .total ? v.sum : v.average else { return nil }
                return MetricDay(metric: metric, day: day, value: value * scale, low: v.min.map { $0 * scale }, high: v.max.map { $0 * scale })
            }
        case .category(let id, let minutes, let wanted):
            let descriptor = HKSampleQueryDescriptor(predicates: [.categorySample(type: HKCategoryType(id), predicate: predicate)], sortDescriptors: [])
            var byDay: [Date: Double] = [:]
            for sample in try await descriptor.result(for: store) where wanted == nil || sample.value == wanted {
                byDay[calendar.startOfDay(for: sample.startDate), default: 0] += minutes ? sample.endDate.timeIntervalSince(sample.startDate) / 60 : 1
            }
            return byDay.map { MetricDay(metric: metric, day: $0.key, value: $0.value) }
        case .stateOfMind:
            let descriptor = HKSampleQueryDescriptor(predicates: [.stateOfMind(predicate)], sortDescriptors: [])
            let byDay = Dictionary(grouping: try await descriptor.result(for: store)) { calendar.startOfDay(for: $0.startDate) }
            return byDay.map { day, moods in
                let valences = moods.map(\.valence)
                return MetricDay(metric: metric, day: day, value: valences.reduce(0, +) / Double(valences.count), low: valences.min(), high: valences.max())
            }
        }
    }

    struct Value {
        var sum: Double?
        var average: Double?
        var min: Double?
        var max: Double?
    }

    private func daily(_ id: HKQuantityTypeIdentifier, _ options: HKStatisticsOptions, unit: HKUnit, interval: DateInterval, calendar: Calendar) async throws -> [Date: Value] {
        try await statistics(id, options, unit: unit, interval: interval, step: DateComponents(day: 1), anchor: calendar.startOfDay(for: interval.start))
    }

    private func statistics(_ id: HKQuantityTypeIdentifier, _ options: HKStatisticsOptions, unit: HKUnit, interval: DateInterval, step: DateComponents, anchor: Date) async throws -> [Date: Value] {
        let type = HKQuantityType(id)
        let descriptor = HKStatisticsCollectionQueryDescriptor(
            predicate: .quantitySample(type: type, predicate: HKQuery.predicateForSamples(withStart: interval.start, end: interval.end)),
            options: options,
            anchorDate: anchor,
            intervalComponents: step
        )
        let collection = try await descriptor.result(for: store)
        var out: [Date: Value] = [:]
        for stats in collection.statistics() {
            let value = Value(
                sum: stats.sumQuantity()?.doubleValue(for: unit),
                average: stats.averageQuantity()?.doubleValue(for: unit),
                min: stats.minimumQuantity()?.doubleValue(for: unit),
                max: stats.maximumQuantity()?.doubleValue(for: unit)
            )
            if value.sum != nil || value.average != nil || value.min != nil { out[stats.startDate] = value }
        }
        return out
    }

    // MARK: Pedometer

    func pedometer(days: [Date], calendar: Calendar) async throws -> [DayActivity] {
        let now = Date()
        var result: [DayActivity] = []
        for day in days {
            let end = min(calendar.date(byAdding: .day, value: 1, to: day) ?? now, now)
            guard end > day else { continue }
            let (steps, distance) = try await count(from: day, to: end)
            result.append(DayActivity(day: day, steps: steps, distance: distance, source: .motion))
        }
        return result.sorted { $0.day < $1.day }
    }

    private func count(from start: Date, to end: Date) async throws -> (Double, Double?) {
        try await withCheckedThrowingContinuation { continuation in
            pedometerSensor.queryPedometerData(from: start, to: end) { data, error in
                if let data {
                    continuation.resume(returning: (data.numberOfSteps.doubleValue, data.distance?.doubleValue))
                } else {
                    continuation.resume(throwing: error ?? CocoaError(.featureUnsupported))
                }
            }
        }
    }
}
#endif
