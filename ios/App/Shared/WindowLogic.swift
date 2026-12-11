import Foundation
import LugnKit

// The window light and its switches as plain data: clock times and season
// dates in the server's text forms, the animation loop's edits, and a
// switch's timer. The Fönsterljus and switch pages only draw these.

/// `HH:MM` (Stockholm time on the server) ↔ a `Date` for a time picker.
enum ClockTime {
    static func date(_ text: String?, calendar: Calendar = .current, on day: Date = Date()) -> Date? {
        guard let (hour, minute) = parts(text) else { return nil }
        return calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day)
    }

    static func text(_ date: Date, calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    static func parts(_ text: String?) -> (hour: Int, minute: Int)? {
        guard let text else { return nil }
        let pieces = text.split(separator: ":")
        guard pieces.count == 2, let hour = Int(pieces[0]), let minute = Int(pieces[1]),
              (0...23).contains(hour), (0...59).contains(minute) else { return nil }
        return (hour, minute)
    }
}

/// A season date, `MM-DD`.
struct MonthDay: Equatable, Hashable {
    var month: Int
    var day: Int

    init(month: Int, day: Int) {
        self.month = min(max(month, 1), 12)
        self.day = min(max(day, 1), MonthDay.days(in: self.month))
    }

    init?(_ text: String) {
        let pieces = text.split(separator: "-")
        guard pieces.count == 2, let month = Int(pieces[0]), let day = Int(pieces[1]),
              (1...12).contains(month), (1...MonthDay.days(in: month)).contains(day) else { return nil }
        self.month = month
        self.day = day
    }

    var text: String { String(format: "%02d-%02d", month, day) }

    /// February has 29: the season repeats every year.
    static func days(in month: Int) -> Int {
        switch month {
        case 2: 29
        case 4, 6, 9, 11: 30
        default: 31
        }
    }

    /// "25 nov".
    func label(locale: Locale = Locale(identifier: "sv_SE")) -> String {
        "\(day) \(MonthDay.monthName(month, locale: locale))"
    }

    static func monthName(_ month: Int, locale: Locale = Locale(identifier: "sv_SE")) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = locale
        let names = calendar.shortStandaloneMonthSymbols
        return names[min(max(month, 1), 12) - 1].trimmingCharacters(in: CharacterSet(charactersIn: "."))
    }
}

enum WindowText {
    /// "25 nov–10 jan".
    static func seasonDates(_ season: WindowSettings.Season) -> String {
        let from = MonthDay(season.from)?.label() ?? season.from
        let to = MonthDay(season.to)?.label() ?? season.to
        return "\(from)–\(to)"
    }

    /// How often the loop changes animation, in the minutes the page offers.
    static let intervalChoices = [60, 120, 300, 600, 900, 1200, 1800, 2700, 3600]

    /// The choices, with a value set elsewhere (the panel) kept in order.
    static func intervalOptions(current: Int) -> [Int] {
        intervalChoices.contains(current) ? intervalChoices : (intervalChoices + [current]).sorted()
    }

    /// "10 min", "45 s", or "1 min 30 s".
    static func interval(_ seconds: Int) -> String {
        let minutes = seconds / 60, rest = seconds % 60
        if minutes == 0 { return "\(rest) s" }
        return rest == 0 ? "\(minutes) min" : "\(minutes) min \(rest) s"
    }
}

/// Edits to the season's animation loop that the server accepts: 2–16
/// distinct names while the season is on.
enum EffectLoop {
    /// Names the user can still add, in catalogue order.
    static func addable(_ window: WindowSettingsView, effects: [String]) -> [String] {
        guard effects.count < WindowSettings.Season.maximumEffects else { return [] }
        return window.effectsAvailable.filter { !effects.contains($0) }
    }

    static func adding(_ name: String, to effects: [String]) -> [String]? {
        guard !effects.contains(name), effects.count < WindowSettings.Season.maximumEffects else { return nil }
        return effects + [name]
    }

    static func canRemove(from effects: [String], seasonOn: Bool) -> Bool {
        !seasonOn || effects.count > WindowSettings.Season.minimumEffects
    }

    static func removing(at index: Int, from effects: [String], seasonOn: Bool) -> [String]? {
        guard effects.indices.contains(index), canRemove(from: effects, seasonOn: seasonOn) else { return nil }
        var next = effects
        next.remove(at: index)
        return next
    }

    /// Moves one step earlier (`-1`) or later (`+1`).
    static func moving(at index: Int, by offset: Int, in effects: [String]) -> [String]? {
        let target = index + offset
        guard effects.indices.contains(index), effects.indices.contains(target) else { return nil }
        var next = effects
        next.swapAt(index, target)
        return next
    }
}

/// A seasonal switch's timer as the page offers it.
enum SwitchTimer: Hashable, CaseIterable {
    /// On and off with the window light.
    case window
    /// Its own on and off times.
    case times
    /// Not scheduled.
    case off

    init(_ mode: WindowSwitchSetting.Mode) {
        switch mode {
        case .window: self = .window
        case .times: self = .times
        case .off: self = .off
        }
    }

    static let defaultOn = "16:00"
    static let defaultOff = "23:00"

    /// The entry to save when the user picks `self`; times start from the
    /// entry's own, or a plain evening.
    func setting(from current: WindowSwitchSetting) -> WindowSwitchSetting {
        switch self {
        case .window: WindowSwitchSetting(id: current.id, mode: .window)
        case .off: WindowSwitchSetting(id: current.id, mode: .off)
        case .times: WindowSwitchSetting(id: current.id, mode: .times, on: current.on ?? Self.defaultOn, off: current.off ?? Self.defaultOff)
        }
    }

    /// `settings` with the switch's entry replaced, or `nil` when the
    /// server would refuse it (an unknown switch, or the same two times).
    static func settings(_ settings: WindowSettings, with entry: WindowSwitchSetting) -> WindowSettings? {
        guard entry.isValid, settings.season.switchSetting(entry.id) != nil else { return nil }
        var next = settings
        next.season.setSwitch(entry)
        return next
    }
}
