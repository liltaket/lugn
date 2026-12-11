import Foundation
import Observation

/// What the Jag tab shows from Health and Motion.
///
/// Cache first: `init` reads the last snapshot from disk, so the tab opens
/// with content. `appear()` reads Health only when that snapshot is older
/// than `freshFor` or from another day, and not again within
/// `retryAfterFailure` of a read that failed (a locked phone). The overview
/// reads the last week; a detail view asks for the full 30 days. There are
/// no observer queries, no background delivery and no timers.
@MainActor
@Observable
public final class SelfStore {
    public static let freshFor: TimeInterval = 30 * 60
    public static let retryAfterFailure: TimeInterval = 5 * 60
    /// Days the overview reads: the steps card's week.
    static let recentDays = 7

    public enum Scope: Sendable {
        /// Last night, this week's steps, the latest heart values.
        case overview
        /// Everything the detail views chart: 30 days, workouts, today's heart.
        case full
    }

    public private(set) var snapshot: SelfSnapshot
    public private(set) var health: HealthAccess
    public private(set) var motion: MotionAccess
    public private(set) var isLoading = false
    /// The last read failed (a locked phone cannot read Health). The cache stays.
    public private(set) var readFailed = false
    public let isDemo: Bool

    @ObservationIgnored private let source: any SelfDataSource
    @ObservationIgnored private let file: SelfFile<SelfSnapshot>?
    @ObservationIgnored public let calendar: Calendar
    @ObservationIgnored private let clock: @Sendable () -> Date
    @ObservationIgnored private var accessChecked = false
    @ObservationIgnored private var failedAt: Date?

    init(source: any SelfDataSource, file: SelfFile<SelfSnapshot>?, isDemo: Bool, calendar: Calendar = .current, clock: @escaping @Sendable () -> Date = Date.init) {
        self.source = source
        self.file = file
        self.isDemo = isDemo
        self.calendar = calendar
        self.clock = clock
        let cached = file?.load() ?? .empty
        self.snapshot = cached
        // Until checked, assume the state the cache implies: content means asked.
        self.health = cached.fetchedAt != nil ? .asked : .notAsked
        self.motion = .notAsked
    }

    public var now: Date { clock() }

    /// Called when the tab (`.overview`) or a detail view (`.full`) appears.
    public func appear(_ scope: Scope = .overview) async {
        if !accessChecked {
            health = await source.healthAccess()
            motion = await source.motionAccess()
            accessChecked = true
        }
        if isStale(scope), !isCoolingDown { await load(scope) }
    }

    /// Pull to refresh: reads now, also after a failure.
    public func reload() async {
        health = await source.healthAccess()
        motion = await source.motionAccess()
        await load(.full)
    }

    public func requestHealth() async {
        health = await source.requestHealth()
        await load(.overview)
    }

    public func requestMotion() async {
        motion = await source.requestMotion()
        await load(.overview)
    }

    /// Forgets the cached summaries. Health itself is untouched.
    public func clearCache() {
        snapshot = .empty
        file?.delete()
    }

    var isStale: Bool { isStale(.overview) }

    func isStale(_ scope: Scope) -> Bool {
        let fetched = switch scope {
        case .overview: snapshot.fetchedAt
        case .full: snapshot.fullFetchedAt
        }
        guard let fetched else { return true }
        return !calendar.isDate(fetched, inSameDayAs: now) || now.timeIntervalSince(fetched) > Self.freshFor
    }

    /// A read failed a moment ago; appearing again does not retry yet.
    var isCoolingDown: Bool {
        guard let failedAt else { return false }
        return now.timeIntervalSince(failedAt) < Self.retryAfterFailure
    }

    // MARK: Reading

    func load(_ scope: Scope = .full) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }

        let now = self.now
        let today = calendar.startOfDay(for: now)
        let full = scope == .full
        // The overview reads a week and keeps older days from the last full read.
        let firstDay = calendar.date(byAdding: .day, value: full ? -29 : -(Self.recentDays - 1), to: today) ?? today
        let range = DateInterval(start: firstDay, end: now)
        // Nights are named by the morning they end; the evening before starts them.
        let firstNight = full ? (calendar.date(byAdding: .day, value: -13, to: today) ?? today) : (calendar.date(byAdding: .day, value: -1, to: today) ?? today)
        var next = full ? SelfSnapshot(fetchedAt: now, fullFetchedAt: now) : Self.keeping(snapshot, before: firstDay, nightsBefore: firstNight, at: now)
        var failures = 0
        var reads = 0

        if health == .asked {
            let sleepStart = calendar.date(byAdding: .hour, value: -12, to: calendar.date(byAdding: .day, value: -1, to: firstNight) ?? firstNight) ?? firstNight
            let source = self.source
            let calendar = self.calendar
            async let samples = source.sleepSamples(in: DateInterval(start: sleepStart, end: now))
            async let days = source.activity(in: range, calendar: calendar)
            async let heart = source.heart(in: range, calendar: calendar)
            async let metrics = source.metrics(in: range, calendar: calendar)

            reads = 4
            do {
                let nights = SleepAggregator(calendar: calendar).nights(from: try await samples).filter { $0.day >= firstNight }
                next.nights += nights
            } catch { failures += 1 }
            // Only the window read replaces cached days (a source may return more).
            do { next.days += try await days.filter { $0.day >= firstDay } } catch { failures += 1 }
            do { next.heart += try await heart.filter { $0.day >= firstDay } } catch { failures += 1 }
            do { next.metrics += try await metrics.filter { $0.day >= firstDay } } catch { failures += 1 }
            if full {
                reads = 6
                async let hours = source.heartHours(in: DateInterval(start: today, end: now), calendar: calendar)
                async let workouts = source.workouts(in: range, limit: 20)
                do { next.heartToday = try await hours } catch { failures += 1 }
                do { next.workouts = try await workouts } catch { failures += 1 }
            }
        }

        // Motion fills in steps when Health has none for the last week.
        if motion == .allowed {
            let week = (0..<7).compactMap { calendar.date(byAdding: .day, value: -$0, to: today) }
            let healthHasSteps = next.days.contains { $0.day >= (week.last ?? today) && ($0.steps ?? 0) > 0 }
            if !healthHasSteps, let counted = try? await source.pedometer(days: week, calendar: calendar) {
                next.days = Self.merge(health: next.days, motion: counted)
            }
        }

        // Every Health read failed: keep what we had rather than blank the tab.
        if health == .asked, failures == reads {
            readFailed = true
            failedAt = now
            return
        }
        readFailed = failures > 0
        failedAt = failures > 0 ? now : nil
        snapshot = next
        try? file?.save(next)
    }

    /// Reads any past interval straight from Health, leaving the cache alone.
    /// Used to send history to the owner's own server. Throws only when no
    /// part could be read (a locked phone).
    public func history(in interval: DateInterval) async throws -> SelfSnapshot {
        let source = self.source
        let calendar = self.calendar
        let firstNight = calendar.startOfDay(for: interval.start)
        let sleepStart = calendar.date(byAdding: .hour, value: -36, to: firstNight) ?? firstNight
        async let samples = source.sleepSamples(in: DateInterval(start: sleepStart, end: interval.end))
        async let days = source.activity(in: interval, calendar: calendar)
        async let heart = source.heart(in: interval, calendar: calendar)
        async let metrics = source.metrics(in: interval, calendar: calendar)
        async let workouts = source.workouts(in: interval, limit: 500)
        var out = SelfSnapshot(fetchedAt: now)
        var failures = 0
        do {
            out.nights = SleepAggregator(calendar: calendar).nights(from: try await samples)
                .filter { $0.day >= firstNight && $0.day < interval.end }
        } catch { failures += 1 }
        do { out.days = try await days.filter { interval.contains($0.day) } } catch { failures += 1 }
        do { out.heart = try await heart.filter { interval.contains($0.day) } } catch { failures += 1 }
        do { out.metrics = try await metrics.filter { interval.contains($0.day) } } catch { failures += 1 }
        do { out.workouts = try await workouts } catch { failures += 1 }
        if failures == 5 { throw CocoaError(.fileReadNoPermission) }
        return out
    }

    /// The cached data older than the overview's window, under a new read time.
    nonisolated static func keeping(_ old: SelfSnapshot, before firstDay: Date, nightsBefore firstNight: Date, at now: Date) -> SelfSnapshot {
        SelfSnapshot(
            fetchedAt: now,
            fullFetchedAt: old.fullFetchedAt,
            nights: old.nights.filter { $0.day < firstNight },
            days: old.days.filter { $0.day < firstDay },
            heart: old.heart.filter { $0.day < firstDay },
            heartToday: old.heartToday,
            workouts: old.workouts,
            metrics: old.metrics.filter { $0.day < firstDay }
        )
    }

    /// Health's day where it has steps, Motion's otherwise.
    nonisolated static func merge(health: [DayActivity], motion: [DayActivity]) -> [DayActivity] {
        var byDay = Dictionary(health.map { ($0.day, $0) }, uniquingKeysWith: { a, _ in a })
        for day in motion where (byDay[day.day]?.steps ?? 0) == 0 {
            var merged = day
            if let existing = byDay[day.day] {
                merged.activeEnergy = existing.activeEnergy
                if merged.distance == nil { merged.distance = existing.distance }
            }
            byDay[day.day] = merged
        }
        return byDay.values.sorted { $0.day < $1.day }
    }

    // MARK: Derived

    /// The most recent full night: this morning's, or (after midnight,
    /// before this night is over) yesterday's. A night still in progress
    /// (under 3 h so far) does not replace a complete one.
    public var lastNight: SleepNight? {
        let today = calendar.startOfDay(for: now)
        let yesterday = calendar.date(byAdding: .day, value: -1, to: today) ?? today
        let recent = snapshot.nights.filter { $0.day >= yesterday }
        return recent.last { $0.main.asleep >= 3 * 3600 } ?? recent.last
    }

    public var today: DayActivity? {
        let today = calendar.startOfDay(for: now)
        return snapshot.days.first { $0.day == today }
    }

    /// Most recent day with a resting heart rate or HRV.
    public var latestHeart: DayHeart? {
        snapshot.heart.last { $0.resting != nil || $0.variability != nil }
    }

    /// One metric's days, oldest first.
    public func series(_ metric: HealthMetric) -> [MetricDay] {
        snapshot.metrics.filter { $0.metric == metric }.sorted { $0.day < $1.day }
    }

    /// Metrics with at least one value, in `HealthMetric` order.
    public var metricsWithData: [HealthMetric] {
        let present = Set(snapshot.metrics.map(\.metric))
        return HealthMetric.allCases.filter(present.contains)
    }

    /// Health answered, but nothing at all came back: denied, or no data.
    public var healthLooksEmpty: Bool {
        health == .asked && snapshot.fetchedAt != nil && snapshot.nights.isEmpty
            && snapshot.days.allSatisfy(\.isEmpty) && snapshot.heart.allSatisfy(\.isEmpty)
            && snapshot.metrics.isEmpty
    }
}
