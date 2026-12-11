import Foundation
import LugnKit

/// What runs next, from the room view only: the weekly wake (or Godnatt's
/// planned morning on an older server) and the server's coming routine
/// runs. Nothing is invented: a server without routines gives no rows.
enum RoutineAgenda {
    struct Item: Equatable, Identifiable {
        enum Kind: Equatable {
            case wake
            case morning
            case routine(RoutineKind)
        }

        var id: String
        var name: String
        var kind: Kind
        var at: Date
        /// "HH:mm" as the server wrote it, else formatted from `at`.
        var time: String
        var skipped: Bool
        var running: Bool
        var route: DeviceRoute
    }

    static func items(_ room: StateView) -> [Item] {
        var items: [Item] = []
        if let wake = room.wake, let next = wake.next {
            items.append(Item(id: "wake", name: String(localized: "Väckning"), kind: .wake, at: next.wakeAt, time: next.time, skipped: next.skipped, running: false, route: .wake))
            if next.skipped, let after = wake.afterSkip {
                items.append(Item(id: "wake-after", name: String(localized: "Väckning"), kind: .wake, at: after.wakeAt, time: after.time, skipped: after.skipped, running: false, route: .wake))
            }
        } else if room.wake == nil, let plan = room.routines?.bedtime?.plan {
            items.append(Item(id: "morning", name: String(localized: "God morgon"), kind: .morning, at: plan.at, time: plan.time, skipped: false, running: false, route: .routine(.bedtimeNight)))
        }
        if let routines = room.routines {
            for run in routines.next where run.routineId != .bedtimeNight && run.routineId != .bedtimeMorning {
                guard !items.contains(where: { $0.id == run.routineId.rawValue }) else { continue }
                let running = routines.running.contains { $0.routineId == run.routineId }
                items.append(Item(id: run.routineId.rawValue, name: run.name, kind: .routine(run.kind), at: run.at, time: LugnFormat.clock(run.at), skipped: false, running: running, route: .routine(run.routineId)))
            }
        }
        return items.sorted { $0.at < $1.at }
    }

    /// The first coming run that will happen.
    static func next(_ room: StateView) -> Item? {
        items(room).first { !$0.skipped }
    }

    /// "I kväll", "I morgon", "Lördag": the day a run belongs to.
    static func day(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) {
            return calendar.component(.hour, from: date) >= 17 ? String(localized: "I kväll") : String(localized: "I dag")
        }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) {
            return String(localized: "I morgon")
        }
        return date.formatted(.dateTime.weekday(.wide).locale(LugnFormat.locale)).capitalized(with: LugnFormat.locale)
    }

    /// "I kväll 22:30", or "Nästa gång hoppas över".
    static func when(_ item: Item, now: Date = Date()) -> String {
        if item.running { return String(localized: "Pågår") }
        if item.skipped { return String(localized: "Nästa gång hoppas över") }
        return "\(day(item.at, now: now)) \(item.time)"
    }

    static func symbol(_ item: Item) -> String {
        switch item.kind {
        case .wake, .morning: "sunrise"
        case .routine(.goodNight): "moon"
        case .routine(.goodMorning): "sun.max"
        case .routine: "clock.arrow.circlepath"
        }
    }
}

extension LugnFormat {
    /// "07:15": the design's schedule times, always two-digit hours.
    static func clock(_ date: Date) -> String {
        date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).locale(LugnFormat.locale))
    }

    /// "2 700 K": kelvin with a thin space between thousands, as in the design.
    static func kelvin(_ kelvin: Int) -> String {
        guard kelvin >= 1000 else { return "\(kelvin) K" }
        return "\(kelvin / 1000)\u{202F}\(String(format: "%03d", kelvin % 1000)) K"
    }
}
