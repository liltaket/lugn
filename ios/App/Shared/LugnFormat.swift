import Foundation
import LugnKit

/// Formatting in Swedish regardless of device region: the UI is Swedish
/// only, and mixed "6:45 PM" next to Swedish copy reads wrong.
enum LugnFormat {
    static let locale = Locale(identifier: "sv_SE")

    /// "18:48"
    static func time(_ date: Date) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(locale))
    }

    /// "18:48" today, "i går 22:10" yesterday, else "14 nov. 22:10".
    static func dayAndTime(_ date: Date, now: Date = Date()) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return time(date) }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return String(localized: "i går \(time(date))")
        }
        let day = date.formatted(Date.FormatStyle().day().month(.abbreviated).locale(locale))
        return "\(day) \(time(date))"
    }

    /// "för 12 min sedan"
    static func relative(_ date: Date, now: Date = Date()) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .short
        formatter.dateTimeStyle = .named
        return formatter.localizedString(for: date, relativeTo: now)
    }

    /// "21,4"
    static func decimal(_ value: Double, digits: Int = 1) -> String {
        value.formatted(.number.precision(.fractionLength(digits)).locale(locale))
    }

    /// "812"
    static func integer(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0)).grouping(.never).locale(locale))
    }

    /// "32" from 0.32
    static func volume(_ level: Double) -> String {
        String(Int((level * 100).rounded()))
    }
}
