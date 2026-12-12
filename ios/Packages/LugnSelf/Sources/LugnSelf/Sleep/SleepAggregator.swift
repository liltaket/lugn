import Foundation

/// Turns raw sleep samples into nights.
///
/// 1. **Sessions.** Samples (any source, in-bed included) closer than
///    `sessionGap` belong to one session.
/// 2. **Night.** A session belongs to the night named by the day it ends in:
///    its asleep midpoint before `dayBoundaryHour` counts for that day, at or
///    after it for the next. Sleep from 01:00 to 09:00 and from 22:00 to 06:00
///    are both "last night" the next morning.
/// 3. **Main sleep and naps.** The longest session of a night is the main
///    sleep. Another session within `mergeGap` of it was a long wake in the
///    night and is merged in; the rest are naps (shorter than `minimumNap`
///    are dropped as noise).
/// 4. **Overlapping sources.** One source decides each instant: sources with
///    measured stages first, then the most coverage. Where the best source
///    has nothing, the next one fills in. Nothing is counted twice.
public struct SleepAggregator: Sendable {
    public var calendar: Calendar
    public var sessionGap: TimeInterval
    public var mergeGap: TimeInterval
    public var dayBoundaryHour: Int
    public var minimumNap: TimeInterval

    public init(
        calendar: Calendar = .current,
        sessionGap: TimeInterval = 90 * 60,
        mergeGap: TimeInterval = 3 * 3600,
        dayBoundaryHour: Int = 18,
        minimumNap: TimeInterval = 10 * 60
    ) {
        self.calendar = calendar
        self.sessionGap = sessionGap
        self.mergeGap = mergeGap
        self.dayBoundaryHour = dayBoundaryHour
        self.minimumNap = minimumNap
    }

    public func nights(from samples: [SleepSample]) -> [SleepNight] {
        let valid = samples.filter { $0.end > $0.start }.sorted { ($0.start, $0.end) < ($1.start, $1.end) }
        guard !valid.isEmpty else { return [] }

        var byDay: [Date: [[SleepSample]]] = [:]
        for session in sessions(valid) {
            let period = Self.period(session)
            byDay[nightDay(for: period), default: []].append(session)
        }

        return byDay.keys.sorted().compactMap { day in
            night(day: day, sessions: byDay[day] ?? [])
        }
    }

    /// The day a sleep period is named after.
    func nightDay(for period: SleepPeriod) -> Date {
        let span = period.asleepSpan ?? DateInterval(start: period.start, end: period.end)
        let mid = span.start.addingTimeInterval(span.duration / 2)
        let startOfDay = calendar.startOfDay(for: mid)
        if calendar.component(.hour, from: mid) >= dayBoundaryHour {
            return calendar.date(byAdding: .day, value: 1, to: startOfDay) ?? startOfDay
        }
        return startOfDay
    }

    private func sessions(_ sorted: [SleepSample]) -> [[SleepSample]] {
        var result: [[SleepSample]] = []
        var current: [SleepSample] = []
        var currentEnd = Date.distantPast
        for sample in sorted {
            if !current.isEmpty, sample.start.timeIntervalSince(currentEnd) > sessionGap {
                result.append(current)
                current = []
            }
            current.append(sample)
            currentEnd = max(current.count == 1 ? sample.end : currentEnd, sample.end)
        }
        if !current.isEmpty { result.append(current) }
        return result
    }

    private func night(day: Date, sessions: [[SleepSample]]) -> SleepNight? {
        var groups = sessions.map { (samples: $0, period: Self.period($0)) }
        guard let mainIndex = groups.indices.max(by: { Self.weight(groups[$0].period) < Self.weight(groups[$1].period) }) else { return nil }
        var main = groups.remove(at: mainIndex)

        // Merge sessions close to the main sleep (a long wake in the night).
        var merged = true
        while merged {
            merged = false
            for index in groups.indices {
                let other = groups[index].period
                let gap = max(other.start.timeIntervalSince(main.period.end), main.period.start.timeIntervalSince(other.end))
                if gap <= mergeGap {
                    let samples = main.samples + groups[index].samples
                    main = (samples, Self.period(samples))
                    groups.remove(at: index)
                    merged = true
                    break
                }
            }
        }

        let naps = groups.map(\.period)
            .filter { $0.asleep >= minimumNap }
            .sorted { $0.start < $1.start }
        return SleepNight(day: day, main: main.period, naps: naps)
    }

    private static func weight(_ period: SleepPeriod) -> (TimeInterval, TimeInterval) {
        (period.asleep, period.timeInBed)
    }

    // MARK: One period

    static func period(_ samples: [SleepSample]) -> SleepPeriod {
        let stageSamples: [(sample: SleepSample, stage: SleepStage)] = samples.compactMap {
            if case .stage(let stage) = $0.kind { return ($0, stage) }
            return nil
        }

        // Rank sources: measured stages first, then coverage, then name.
        var coverage: [String: TimeInterval] = [:]
        var staged: Set<String> = []
        for (sample, stage) in stageSamples {
            coverage[sample.source, default: 0] += sample.end.timeIntervalSince(sample.start)
            if stage.isMeasuredStage { staged.insert(sample.source) }
        }
        let ranked = coverage.keys.sorted { a, b in
            let sa = staged.contains(a), sb = staged.contains(b)
            if sa != sb { return sa }
            if coverage[a] != coverage[b] { return coverage[a, default: 0] > coverage[b, default: 0] }
            return a < b
        }
        let rank = Dictionary(uniqueKeysWithValues: ranked.enumerated().map { ($1, $0) })

        // Sweep the elementary intervals; the best covering sample decides.
        let boundaries = Array(Set(stageSamples.flatMap { [$0.sample.start, $0.sample.end] })).sorted()
        var segments: [SleepSegment] = []
        for (a, b) in zip(boundaries, boundaries.dropFirst()) {
            let covering = stageSamples.filter { $0.sample.start <= a && $0.sample.end >= b }
            guard let best = covering.min(by: { lhs, rhs in
                let rl = rank[lhs.sample.source] ?? .max, rr = rank[rhs.sample.source] ?? .max
                if rl != rr { return rl < rr }
                return lhs.stage.depth > rhs.stage.depth
            }) else { continue }
            if var last = segments.last, last.stage == best.stage, last.end == a {
                last.end = b
                segments[segments.count - 1] = last
            } else {
                segments.append(SleepSegment(start: a, end: b, stage: best.stage))
            }
        }

        var totals = StageTotals()
        for segment in segments { totals[segment.stage] += segment.duration }

        // Time in bed: union of in-bed samples and the timeline.
        var intervals = samples.filter { $0.kind == .inBed }.map { ($0.start, $0.end) }
        intervals += segments.map { ($0.start, $0.end) }
        let inBed = unionLength(intervals)

        let start = samples.map(\.start).min() ?? Date.distantPast
        let end = samples.map(\.end).max() ?? Date.distantPast
        let best = ranked.first
        let bestName = best.flatMap { id in samples.first { $0.source == id }?.sourceName }
            ?? samples.first?.sourceName

        return SleepPeriod(
            segments: segments,
            totals: totals,
            timeInBed: inBed,
            start: start,
            end: end,
            sourceName: bestName,
            hasStages: best.map(staged.contains) ?? false
        )
    }

    static func unionLength(_ intervals: [(Date, Date)]) -> TimeInterval {
        let sorted = intervals.filter { $0.1 > $0.0 }.sorted { $0.0 < $1.0 }
        var total: TimeInterval = 0
        var current: (Date, Date)?
        for interval in sorted {
            if let open = current, interval.0 <= open.1 {
                current = (open.0, max(open.1, interval.1))
            } else {
                if let open = current { total += open.1.timeIntervalSince(open.0) }
                current = interval
            }
        }
        if let open = current { total += open.1.timeIntervalSince(open.0) }
        return total
    }
}
