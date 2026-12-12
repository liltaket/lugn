#if DEBUG
import Foundation

/// Invented data for screenshots and review (`-LugnSelfDemo YES`, Debug
/// builds only). Nothing here is anyone's real data: the numbers come from a
/// fixed seed, and the places are public squares and parks in central
/// Stockholm, not homes.
struct DemoSelf: SelfDataSource {
    let now: Date
    let calendar: Calendar

    /// The demo's clock stands still at 17:40 today, so screenshots look
    /// the same whenever they are taken.
    init(now: Date? = nil, timeZone: TimeZone = .current) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "sv_SE")
        calendar.timeZone = timeZone
        calendar.firstWeekday = 2
        self.calendar = calendar
        self.now = now ?? calendar.date(byAdding: .minute, value: 17 * 60 + 40, to: calendar.startOfDay(for: Date())) ?? Date()
    }

    private var today: Date { calendar.startOfDay(for: now) }

    private func day(_ offset: Int) -> Date {
        calendar.date(byAdding: .day, value: -offset, to: today) ?? today
    }

    private func at(_ day: Date, _ hour: Int, _ minute: Int = 0) -> Date {
        calendar.date(byAdding: .minute, value: hour * 60 + minute, to: day) ?? day
    }

    // MARK: Access

    func healthAccess() async -> HealthAccess { .asked }
    func requestHealth() async -> HealthAccess { .asked }
    func motionAccess() async -> MotionAccess { .allowed }
    func requestMotion() async -> MotionAccess { .allowed }

    // MARK: Sleep

    func sleepSamples(in interval: DateInterval) async throws -> [SleepSample] {
        var rng = DemoRandom(seed: 7)
        var samples: [SleepSample] = []
        for offset in 0..<15 {
            let wakeDay = day(offset)
            let evening = calendar.date(byAdding: .day, value: -1, to: wakeDay) ?? wakeDay
            let bedtime = at(evening, 22, 50 + rng.int(0...45))
            let asleepAt = bedtime.addingTimeInterval(Double(8 + rng.int(0...14)) * 60)
            let wake = at(wakeDay, 6, 35 + rng.int(0...40))
            samples.append(SleepSample(start: bedtime, end: wake.addingTimeInterval(9 * 60), kind: .inBed, source: "demo.phone", sourceName: "iPhone"))
            samples += cycles(from: asleepAt, to: wake, rng: &rng)
        }
        // One afternoon nap.
        let napDay = day(2)
        samples.append(SleepSample(start: at(napDay, 14, 12), end: at(napDay, 14, 38), kind: .stage(.core), source: "demo.watch", sourceName: "Apple Watch"))
        return samples.filter { interval.contains($0.start) && $0.end <= now }
    }

    private func cycles(from start: Date, to end: Date, rng: inout DemoRandom) -> [SleepSample] {
        var samples: [SleepSample] = []
        var t = start
        var cycle = 0
        func add(_ stage: SleepStage, _ minutes: Int) {
            let stop = min(t.addingTimeInterval(Double(minutes) * 60), end)
            guard stop > t else { return }
            samples.append(SleepSample(start: t, end: stop, kind: .stage(stage), source: "demo.watch", sourceName: "Apple Watch"))
            t = stop
        }
        while t < end {
            let deep = max(4, 38 - cycle * 9 + rng.int(-4...4))
            let rem = 12 + cycle * 6 + rng.int(-3...5)
            add(.core, 18 + rng.int(0...10))
            add(.deep, deep)
            add(.core, 14 + rng.int(0...8))
            add(.rem, rem)
            if rng.int(0...3) == 0 { add(.awake, 2 + rng.int(0...6)) }
            cycle += 1
        }
        add(.awake, 4)
        return samples
    }

    // MARK: Activity and heart

    func activity(in interval: DateInterval, calendar: Calendar) async throws -> [DayActivity] {
        var rng = DemoRandom(seed: 11)
        let todayFraction = min(1, now.timeIntervalSince(today) / (20 * 3600))
        return (0..<30).reversed().map { offset in
            let weekend = calendar.isDateInWeekend(day(offset))
            var steps = Double(rng.int(weekend ? 3_200...13_500 : 5_600...11_800))
            if offset == 0 { steps = (steps * todayFraction).rounded() }
            return DayActivity(day: day(offset), steps: steps, activeEnergy: (steps * 0.046).rounded(), distance: steps * 0.74, source: .health)
        }
    }

    func heart(in interval: DateInterval, calendar: Calendar) async throws -> [DayHeart] {
        var rng = DemoRandom(seed: 23)
        // Slow random walks: day-to-day noise without jumps.
        var resting = 56, variability = 48
        return (0..<30).reversed().map { offset in
            resting = min(60, max(52, resting + rng.int(-1...1)))
            variability = min(64, max(36, variability + rng.int(-4...4)))
            return DayHeart(
                day: day(offset),
                resting: Double(resting),
                variability: Double(variability),
                low: Double(46 + rng.int(0...5)),
                high: Double(118 + rng.int(0...38))
            )
        }
    }

    func heartHours(in interval: DateInterval, calendar: Calendar) async throws -> [HourHeart] {
        var rng = DemoRandom(seed: 31)
        let hours = calendar.component(.hour, from: now)
        return (0...hours).map { hour in
            let asleep = hour < 7
            let base = asleep ? 50 + rng.int(0...5) : 62 + rng.int(0...14)
            let spread = asleep ? 6 + rng.int(0...6) : 14 + rng.int(0...(hour == 18 ? 60 : 26))
            return HourHeart(hour: at(today, hour), low: Double(base), high: Double(base + spread))
        }
    }

    func workouts(in interval: DateInterval, limit: Int) async throws -> [WorkoutSummary] {
        let plan: [(Int, WorkoutSummary.Kind, Int, Int, Double, Double?)] = [
            (1, .running, 18, 32, 340, 5_400),
            (3, .strength, 18, 55, 290, nil),
            (4, .walking, 12, 46, 160, 3_900),
            (6, .cycling, 10, 71, 520, 24_600),
            (8, .running, 18, 28, 300, 4_800),
            (10, .yoga, 7, 30, 95, nil),
            (13, .strength, 18, 50, 270, nil),
        ]
        return plan.prefix(limit).map { offset, kind, hour, minutes, energy, distance in
            WorkoutSummary(
                id: UUID(uuidString: String(format: "00000000-0000-0000-0000-%012d", offset)) ?? UUID(),
                kind: kind, start: at(day(offset), hour, 5), duration: Double(minutes) * 60, energy: energy, distance: distance
            )
        }
    }

    func pedometer(days: [Date], calendar: Calendar) async throws -> [DayActivity] { [] }

    /// A plausible spread of watch metrics; the rest are left out, as Health
    /// leaves out what nothing measured.
    func metrics(in interval: DateInterval, calendar: Calendar) async throws -> [MetricDay] {
        var rng = DemoRandom(seed: 53)
        // (metric, centre, day-to-day spread, scale of the spread, every n-th day)
        let plan: [(HealthMetric, Double, Int, Double, Int)] = [
            (.walkingHeartRate, 96, 6, 1, 1),
            (.heartRateRecovery, 27, 4, 1, 4),
            (.cardioFitness, 44.6, 6, 0.1, 6),
            (.bloodOxygen, 97, 2, 0.5, 1),
            (.respiratoryRate, 14.2, 8, 0.1, 1),
            (.wristTemperature, 35.6, 4, 0.05, 1),
            (.breathingDisturbances, 3.1, 8, 0.1, 1),
            (.exerciseMinutes, 34, 18, 1, 1),
            (.standHours, 11, 3, 1, 1),
            (.standMinutes, 96, 30, 1, 1),
            (.daylight, 42, 30, 1, 1),
            (.flightsClimbed, 9, 6, 1, 1),
            (.restingEnergy, 1_780, 20, 1, 1),
            (.effort, 2.4, 6, 0.1, 1),
            (.mindfulMinutes, 8, 4, 1, 3),
            (.walkingSpeed, 1.42, 6, 0.01, 1),
            (.stepLength, 0.74, 3, 0.01, 1),
            (.walkingAsymmetry, 2, 2, 1, 2),
            (.doubleSupport, 26.5, 6, 0.2, 1),
            (.walkingSteadiness, 96, 2, 1, 7),
            (.stairAscent, 0.48, 5, 0.01, 2),
            (.stairDescent, 0.53, 5, 0.01, 2),
            (.runningSpeed, 2.95, 8, 0.02, 4),
            (.runningPower, 238, 12, 1, 4),
            (.environmentalSound, 62, 6, 1, 1),
            (.headphoneSound, 71, 5, 1, 1),
            (.stateOfMind, 0.35, 6, 0.08, 2),
        ]
        var out: [MetricDay] = []
        for (metric, centre, spread, scale, every) in plan {
            var value = centre
            for offset in (0..<30).reversed() where offset % every == 0 {
                value = centre + (value - centre) * 0.6 + Double(rng.int(-spread...spread)) * scale
                let d = day(offset)
                guard interval.contains(d) || d == calendar.startOfDay(for: interval.start) else { continue }
                if metric == .stateOfMind { value = min(1, max(-1, value)) }
                let rounded = (value / scale).rounded() * scale
                let spreadAbout = metric.kind == .average ? Double(spread) * scale : nil
                out.append(MetricDay(metric: metric, day: d, value: rounded, low: spreadAbout.map { rounded - $0 }, high: spreadAbout.map { rounded + $0 }))
            }
        }
        out.append(MetricDay(metric: .loudEnvironment, day: day(5), value: 1))
        return out
    }

    // MARK: Places

    /// Public places in central Stockholm, invented use.
    enum Spot {
        static let home = Coordinate(latitude: 59.3418, longitude: 18.0446) // Vasaparken
        static let work = Coordinate(latitude: 59.3349, longitude: 18.0634) // Hötorget
        static let gym = Coordinate(latitude: 59.3143, longitude: 18.0735) // Medborgarplatsen
        static let cafe = Coordinate(latitude: 59.3170, longitude: 18.0632) // Mariatorget
        static let park = Coordinate(latitude: 59.3262, longitude: 18.1146) // Djurgården
    }

    func places() -> PlaceHistory {
        var history = PlaceHistory()
        var rng = DemoRandom(seed: 41)
        func jitter(_ c: Coordinate) -> Coordinate {
            Coordinate(latitude: c.latitude + Double(rng.int(-30...30)) / 100_000, longitude: c.longitude + Double(rng.int(-30...30)) / 100_000)
        }
        var stays: [(Coordinate, Date, Date)] = []
        for offset in (0..<14).reversed() {
            let d = day(offset)
            let weekday = calendar.component(.weekday, from: d) // 1 = Sunday
            let weekend = weekday == 1 || weekday == 7
            if weekend {
                stays.append((Spot.home, at(d, 0), at(d, 10, 40)))
                if weekday == 7 {
                    stays.append((Spot.cafe, at(d, 11, 5), at(d, 12, 30)))
                } else {
                    stays.append((Spot.park, at(d, 11, 30), at(d, 14, 10)))
                }
                stays.append((Spot.home, at(d, 15), at(d, 24)))
            } else {
                stays.append((Spot.home, at(d, 0), at(d, 8, 5 + rng.int(0...15))))
                stays.append((Spot.work, at(d, 8, 40), at(d, 16, 50 + rng.int(0...30))))
                if weekday == 3 || weekday == 5 {
                    stays.append((Spot.gym, at(d, 17, 55), at(d, 19, 5)))
                    stays.append((Spot.home, at(d, 19, 30), at(d, 24)))
                } else {
                    stays.append((Spot.home, at(d, 17, 30), at(d, 24)))
                }
            }
        }
        // Merge the midnight split of home stays, then replay as iOS reports.
        var merged: [(Coordinate, Date, Date)] = []
        for stay in stays {
            if let last = merged.last, last.0 == stay.0, last.2 == stay.1 {
                merged[merged.count - 1].2 = stay.2
            } else {
                merged.append(stay)
            }
        }
        for (spot, arrival, departure) in merged where arrival < now {
            let coordinate = jitter(spot)
            history.record(coordinate: coordinate, accuracy: 40, arrival: arrival, departure: nil, now: now)
            if departure < now {
                history.record(coordinate: coordinate, accuracy: 40, arrival: arrival, departure: departure, now: now)
            }
        }
        for (spot, name) in [(Spot.home, "Hem"), (Spot.work, "Jobbet"), (Spot.gym, "Gymmet")] {
            if let place = history.places.min(by: { $0.center.distance(to: spot) < $1.center.distance(to: spot) }) {
                history.rename(place.id, to: name)
            }
        }
        return history
    }
}

/// A tiny deterministic generator, so demo screenshots are repeatable.
struct DemoRandom {
    private var state: UInt64

    init(seed: UInt64) { state = seed &* 0x9E37_79B9_7F4A_7C15 | 1 }

    mutating func next() -> UInt64 {
        state ^= state << 13
        state ^= state >> 7
        state ^= state << 17
        return state
    }

    mutating func int(_ range: ClosedRange<Int>) -> Int {
        range.lowerBound + Int(next() % UInt64(range.upperBound - range.lowerBound + 1))
    }
}
#endif
