import Foundation
import Testing

@testable import LugnSelf

/// Fixed calendar and zone, so nights do not depend on the test machine.
enum Fixed {
    static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Stockholm")!
        return calendar
    }()

    /// 2026-11-<day> <hour>:<minute> in Stockholm.
    static func date(_ day: Int, _ hour: Int, _ minute: Int = 0, month: Int = 11) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: month, day: day, hour: hour, minute: minute))!
    }

    static func day(_ day: Int, month: Int = 11) -> Date { date(day, 0, month: month) }
}

private func stage(_ s: SleepStage, _ start: Date, _ end: Date, source: String = "watch") -> SleepSample {
    SleepSample(start: start, end: end, kind: .stage(s), source: source, sourceName: source)
}

private func inBed(_ start: Date, _ end: Date, source: String = "phone") -> SleepSample {
    SleepSample(start: start, end: end, kind: .inBed, source: source, sourceName: source)
}

private let aggregator = SleepAggregator(calendar: Fixed.calendar)
private let hour: TimeInterval = 3600
private let minute: TimeInterval = 60

@Suite("Sleep nights")
struct SleepAggregatorTests {
    @Test func stagesAreTotalledAndTimeInBedIsTheUnion() throws {
        let samples = [
            inBed(Fixed.date(10, 22, 50), Fixed.date(11, 7, 10)),
            stage(.core, Fixed.date(10, 23, 5), Fixed.date(10, 23, 50)),
            stage(.deep, Fixed.date(10, 23, 50), Fixed.date(11, 1, 0)),
            stage(.rem, Fixed.date(11, 1, 0), Fixed.date(11, 1, 30)),
            stage(.awake, Fixed.date(11, 1, 30), Fixed.date(11, 1, 40)),
            stage(.core, Fixed.date(11, 1, 40), Fixed.date(11, 5, 0)),
            stage(.rem, Fixed.date(11, 5, 0), Fixed.date(11, 7, 0)),
        ]
        let nights = aggregator.nights(from: samples)
        let night = try #require(nights.only)
        #expect(night.day == Fixed.day(11))
        #expect(night.main.totals.core == 45 * minute + 200 * minute)
        #expect(night.main.totals.deep == 70 * minute)
        #expect(night.main.totals.rem == 150 * minute)
        #expect(night.main.totals.awake == 10 * minute)
        #expect(night.main.asleep == 465 * minute)
        #expect(night.main.timeInBed == 8 * hour + 20 * minute)
        #expect(night.main.hasStages)
        #expect(night.main.sourceName == "watch")
        #expect(night.main.asleepSpan == DateInterval(start: Fixed.date(10, 23, 5), end: Fixed.date(11, 7, 0)))
        #expect(night.naps.isEmpty)
    }

    @Test func napIsSeparateFromTheNight() throws {
        let samples = [
            stage(.unspecified, Fixed.date(10, 23, 0), Fixed.date(11, 7, 0)),
            stage(.core, Fixed.date(11, 14, 10), Fixed.date(11, 14, 40)),
            // Too short to count: a 4-minute doze, apart from the nap.
            stage(.core, Fixed.date(11, 17, 0), Fixed.date(11, 17, 4)),
        ]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.day == Fixed.day(11))
        #expect(night.main.asleep == 8 * hour)
        #expect(night.naps.count == 1)
        #expect(night.naps.first?.asleep == 30 * minute)
    }

    @Test func napBeforeTheEveningBoundaryBelongsToThatDay() {
        let samples = [
            stage(.core, Fixed.date(10, 15, 0), Fixed.date(10, 15, 40)),
            stage(.unspecified, Fixed.date(10, 23, 0), Fixed.date(11, 7, 0)),
        ]
        let nights = aggregator.nights(from: samples)
        #expect(nights.map(\.day) == [Fixed.day(10), Fixed.day(11)])
        #expect(nights.first?.main.asleep == 40 * minute)
        #expect(nights.last?.main.asleep == 8 * hour)
    }

    @Test func nightsAcrossAndAfterMidnightAreNamedByTheMorning() {
        let samples = [
            // Before midnight to morning: night of the 11th.
            stage(.unspecified, Fixed.date(10, 22, 0), Fixed.date(11, 6, 0)),
            // Entirely after midnight: still the night of the 12th.
            stage(.unspecified, Fixed.date(12, 1, 30), Fixed.date(12, 9, 30)),
            // Early evening start (19:00) to 03:00: the 13th.
            stage(.unspecified, Fixed.date(12, 19, 0), Fixed.date(13, 3, 0)),
        ]
        let nights = aggregator.nights(from: samples)
        #expect(nights.map(\.day) == [Fixed.day(11), Fixed.day(12), Fixed.day(13)])
        #expect(nights.allSatisfy { $0.main.asleep == 8 * hour })
    }

    @Test func longWakeInTheNightIsMergedNotANap() throws {
        let samples = [
            stage(.unspecified, Fixed.date(10, 23, 0), Fixed.date(11, 2, 0)),
            // 2 h 15 min awake with nothing recorded, then back to sleep.
            stage(.unspecified, Fixed.date(11, 4, 15), Fixed.date(11, 7, 15)),
        ]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.naps.isEmpty)
        #expect(night.main.asleep == 6 * hour)
        #expect(night.main.start == Fixed.date(10, 23, 0))
        #expect(night.main.end == Fixed.date(11, 7, 15))
    }

    @Test func overlappingSourcesAreNotCountedTwice() throws {
        let samples = [
            // Apple Watch with stages.
            stage(.core, Fixed.date(10, 23, 0), Fixed.date(11, 3, 0), source: "watch"),
            stage(.deep, Fixed.date(11, 3, 0), Fixed.date(11, 4, 0), source: "watch"),
            stage(.rem, Fixed.date(11, 4, 0), Fixed.date(11, 7, 0), source: "watch"),
            // A sleep app saying "asleep" over the same night, a bit wider.
            stage(.unspecified, Fixed.date(10, 22, 30), Fixed.date(11, 7, 30), source: "app"),
            // The same app again (a duplicate write).
            stage(.unspecified, Fixed.date(10, 22, 30), Fixed.date(11, 7, 30), source: "app"),
        ]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.main.sourceName == "watch")
        #expect(night.main.hasStages)
        // The watch decides where it has data; the app fills only the edges.
        #expect(night.main.totals.core == 4 * hour)
        #expect(night.main.totals.deep == 1 * hour)
        #expect(night.main.totals.rem == 3 * hour)
        #expect(night.main.totals.unspecified == 1 * hour)
        #expect(night.main.asleep == 9 * hour)
        #expect(night.main.timeInBed == 9 * hour)
        #expect(night.main.segments.first?.stage == .unspecified)
        #expect(night.main.segments.last?.stage == .unspecified)
    }

    @Test func gapInTheBestSourceIsFilledByTheNext() throws {
        let samples = [
            // The watch ran out at 03:00.
            stage(.core, Fixed.date(10, 23, 0), Fixed.date(11, 3, 0), source: "watch"),
            stage(.unspecified, Fixed.date(10, 23, 30), Fixed.date(11, 7, 0), source: "app"),
        ]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.main.totals.core == 4 * hour)
        #expect(night.main.totals.unspecified == 4 * hour)
        #expect(night.main.asleep == 8 * hour)
    }

    @Test func awakeFromTheBestSourceWinsOverAsleepFromAnother() throws {
        let samples = [
            stage(.core, Fixed.date(10, 23, 0), Fixed.date(11, 2, 0), source: "watch"),
            stage(.awake, Fixed.date(11, 2, 0), Fixed.date(11, 2, 30), source: "watch"),
            stage(.core, Fixed.date(11, 2, 30), Fixed.date(11, 7, 0), source: "watch"),
            stage(.unspecified, Fixed.date(10, 23, 0), Fixed.date(11, 7, 0), source: "app"),
        ]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.main.totals.awake == 30 * minute)
        #expect(night.main.asleep == 7 * hour + 30 * minute)
    }

    @Test func inBedOnlyIsTimeInBedWithoutSleep() throws {
        let night = try #require(aggregator.nights(from: [inBed(Fixed.date(10, 23, 0), Fixed.date(11, 7, 0))]).only)
        #expect(night.main.asleep == 0)
        #expect(night.main.timeInBed == 8 * hour)
        #expect(night.main.asleepSpan == nil)
        #expect(!night.main.hasStages)
    }

    @Test func daylightSavingNightCountsRealTime() throws {
        // Clocks go back 03:00 → 02:00 on 25 October 2026 in Stockholm.
        let samples = [stage(.unspecified, Fixed.date(24, 23, 0, month: 10), Fixed.date(25, 7, 0, month: 10))]
        let night = try #require(aggregator.nights(from: samples).only)
        #expect(night.day == Fixed.day(25, month: 10))
        #expect(night.main.asleep == 9 * hour)
    }

    @Test func emptyAndInvalidSamplesGiveNoNights() {
        #expect(aggregator.nights(from: []).isEmpty)
        #expect(aggregator.nights(from: [stage(.core, Fixed.date(11, 2, 0), Fixed.date(11, 2, 0))]).isEmpty)
    }
}

extension Array {
    var only: Element? { count == 1 ? first : nil }
}
