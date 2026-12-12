import Foundation
import LugnKit
import LugnSelf
import Testing

@testable import Lugn

@Suite("Health export")
struct HealthExportTests {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Stockholm")!
        return calendar
    }

    private func day(_ d: Int, _ hour: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: d, hour: hour))!
    }

    @Test func groupsEverythingByLocalDay() throws {
        let snapshot = SelfSnapshot(
            days: [DayActivity(day: day(6), steps: 8_000, activeEnergy: 300, source: .health), DayActivity(day: day(7), source: .health)],
            heart: [DayHeart(day: day(6), resting: 55, variability: 48)],
            workouts: [WorkoutSummary(id: UUID(), kind: .running, start: day(6, 23), duration: 1_800)],
            metrics: [
                MetricDay(metric: .respiratoryRate, day: day(6), value: 14.2, low: 12, high: 17),
                MetricDay(metric: .daylight, day: day(5), value: 40),
            ]
        )
        let days = HealthExport.days(snapshot, calendar: calendar)
        #expect(days.map(\.date) == ["2026-12-05", "2026-12-06"], "an empty day is not sent")
        let sixth = try #require(days.last)
        #expect(sixth.activity?.steps == 8_000)
        #expect(sixth.heart?.restingBpm == 55)
        #expect(sixth.metrics?["respiratoryRate"] == .init(value: 14.2, low: 12, high: 17))
        #expect(sixth.workouts?.first?.kind == "running", "23:00 local is still the 6th")
    }

    @Test func matchesTheServerFixtures() throws {
        #expect(try roundTripDifference(HealthUpload.self, "api/health-days-request.json") == nil)
        #expect(try roundTripDifference(HealthUploadResponse.self, "api/health-days-response.json") == nil)
    }

    @Test func encodesTheServerShape() throws {
        let upload = HealthUpload(timeZone: "Europe/Stockholm", days: [
            HealthDayUpload(date: "2026-12-06", activity: .init(steps: 1, source: "health"), metrics: ["daylight": .init(value: 40)]),
        ])
        let json = try #require(String(data: JSONEncoder.lugn().encode(upload), encoding: .utf8))
        #expect(json == #"{"days":[{"activity":{"source":"health","steps":1},"date":"2026-12-06","metrics":{"daylight":{"value":40}}}],"timeZone":"Europe/Stockholm"}"#)
    }
}
