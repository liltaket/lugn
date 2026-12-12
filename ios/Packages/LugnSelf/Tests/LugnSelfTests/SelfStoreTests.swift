#if DEBUG
import Foundation
import Testing

@testable import LugnSelf

/// Wraps the demo source, records what was asked, and can fail every read.
final class RecordingSource: SelfDataSource, @unchecked Sendable {
    let demo: DemoSelf
    let failing: Bool
    private let lock = NSLock()
    private var starts: [Date] = []
    private var workouts = 0

    init(_ demo: DemoSelf, failing: Bool = false) {
        self.demo = demo
        self.failing = failing
    }

    var activityStarts: [Date] { lock.withLock { starts } }
    var workoutReads: Int { lock.withLock { workouts } }

    struct Locked: Error {}

    func healthAccess() async -> HealthAccess { await demo.healthAccess() }
    func requestHealth() async -> HealthAccess { await demo.requestHealth() }
    func sleepSamples(in interval: DateInterval) async throws -> [SleepSample] {
        if failing { throw Locked() }
        return try await demo.sleepSamples(in: interval)
    }
    func activity(in interval: DateInterval, calendar: Calendar) async throws -> [DayActivity] {
        lock.withLock { starts.append(interval.start) }
        if failing { throw Locked() }
        return try await demo.activity(in: interval, calendar: calendar)
    }
    func heart(in interval: DateInterval, calendar: Calendar) async throws -> [DayHeart] {
        if failing { throw Locked() }
        return try await demo.heart(in: interval, calendar: calendar)
    }
    func heartHours(in interval: DateInterval, calendar: Calendar) async throws -> [HourHeart] {
        if failing { throw Locked() }
        return try await demo.heartHours(in: interval, calendar: calendar)
    }
    func workouts(in interval: DateInterval, limit: Int) async throws -> [WorkoutSummary] {
        lock.withLock { workouts += 1 }
        if failing { throw Locked() }
        return try await demo.workouts(in: interval, limit: limit)
    }
    func metrics(in interval: DateInterval, calendar: Calendar) async throws -> [MetricDay] {
        if failing { throw Locked() }
        return try await demo.metrics(in: interval, calendar: calendar)
    }
    func motionAccess() async -> MotionAccess { await demo.motionAccess() }
    func requestMotion() async -> MotionAccess { await demo.requestMotion() }
    func pedometer(days: [Date], calendar: Calendar) async throws -> [DayActivity] {
        try await demo.pedometer(days: days, calendar: calendar)
    }
}

@MainActor
@Suite("Store")
struct SelfStoreTests {
    /// The demo source has every kind of data, with a clock we choose.
    private func store(at now: Date) -> SelfStore {
        let demo = DemoSelf(now: now, timeZone: Fixed.calendar.timeZone)
        return SelfStore(source: demo, file: nil, isDemo: true, calendar: demo.calendar, clock: { now })
    }

    @Test func appearReadsOnceAndThenUsesTheCache() async {
        let store = store(at: Fixed.date(20, 17, 40))
        #expect(store.isStale)
        await store.appear()
        #expect(!store.isStale)
        #expect(store.health == .asked)
        #expect(store.today?.steps ?? 0 > 0)
        #expect(store.latestHeart?.resting != nil)
        #expect(store.lastNight != nil)
        await store.appear(.full)
        #expect(store.snapshot.nights.count == 14)
    }

    @Test func theOverviewReadsOnlyTheLastWeek() async throws {
        let now = Fixed.date(20, 17, 40)
        let source = RecordingSource(DemoSelf(now: now, timeZone: Fixed.calendar.timeZone))
        let store = SelfStore(source: source, file: nil, isDemo: true, calendar: source.demo.calendar, clock: { now })
        await store.appear()
        let start = try #require(source.activityStarts.first)
        let weekAgo = try #require(store.calendar.date(byAdding: .day, value: -6, to: store.calendar.startOfDay(for: now)))
        #expect(start >= weekAgo, "no month-long query for the overview")
        #expect(source.workoutReads == 0)
        // A detail view asks for the month; the overview keeps it afterwards.
        await store.appear(.full)
        let month = store.snapshot.days.count
        #expect(month > 7)
        await store.load(.overview)
        #expect(store.snapshot.days.count == month)
        #expect(store.snapshot.nights.count == 14)
    }

    @Test func watchMetricsAreReadAndKeptLikeTheRest() async throws {
        let store = store(at: Fixed.date(20, 17, 40))
        await store.appear(.full)
        let month = store.series(.respiratoryRate).count
        #expect(month > 7)
        #expect(store.metricsWithData.contains(.wristTemperature))
        #expect(!store.metricsWithData.contains(.bodyMass), "nothing measured, nothing listed")
        // The overview rereads the week and keeps the older days.
        await store.load(.overview)
        #expect(store.series(.respiratoryRate).count == month)
        let days = store.series(.respiratoryRate).map(\.day)
        #expect(Set(days).count == days.count, "no day twice")
    }

    @Test func aCacheFromBeforeMetricsStillOpens() throws {
        let old = Data(#"{"fetchedAt":1765000000,"nights":[],"days":[],"heart":[],"heartToday":[],"workouts":[]}"#.utf8)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let snapshot = try decoder.decode(SelfSnapshot.self, from: old)
        #expect(snapshot.fetchedAt != nil)
        #expect(snapshot.metrics.isEmpty)
    }

    @Test func aFailedReadIsNotRetriedOnEveryAppear() async {
        let now = Fixed.date(20, 17, 40)
        let source = RecordingSource(DemoSelf(now: now, timeZone: Fixed.calendar.timeZone), failing: true)
        let store = SelfStore(source: source, file: nil, isDemo: true, calendar: source.demo.calendar, clock: { now })
        await store.appear()
        #expect(store.readFailed)
        let reads = source.activityStarts.count
        await store.appear()
        await store.appear(.full)
        #expect(source.activityStarts.count == reads, "cooling down after a failure")
        await store.reload()
        #expect(source.activityStarts.count == reads + 1, "pull to refresh always reads")
    }

    @Test func lastNightIsThisMorningsInTheEvening() async throws {
        let store = store(at: Fixed.date(20, 17, 40))
        await store.appear()
        let night = try #require(store.lastNight)
        #expect(store.calendar.isDate(night.day, inSameDayAs: Fixed.date(20, 12)))
        #expect(night.main.asleep > 6 * 3600)
    }

    @Test func justAfterMidnightTheUnfinishedNightDoesNotReplaceYesterdays() async throws {
        let store = store(at: Fixed.date(20, 0, 30))
        await store.appear()
        let night = try #require(store.lastNight)
        #expect(store.calendar.isDate(night.day, inSameDayAs: Fixed.date(19, 12)))
        #expect(night.main.asleep > 6 * 3600)
    }

    @Test func savedSummariesAreExcludedFromBackup() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "lugn-self-tests/\(UUID().uuidString)")
        // A file written before the exclusion existed.
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: directory.appending(path: "places.json"))
        let file = SelfFile<SelfSnapshot>(url: directory.appending(path: "summaries.json"), protection: .complete)
        try file.save(.empty)
        #expect(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
    }
}
#endif