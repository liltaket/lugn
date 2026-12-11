import Foundation

// The top-level `wake` section (docs/IOS-API.md § Wake) and the schedule
// arithmetic the server does, so the app can show an edit at once and the
// mock server can play the part. Dates follow Stockholm civil time, like
// `src/core/wake.ts`.

/// The wake settings as `settings.wake` sends them (no `skipDates`).
public struct WakeSettings: Codable, Sendable, Equatable {
    public struct Schedule: Codable, Sendable, Equatable {
        public var enabled: Bool
        /// Monday first; `"HH:MM"` or `nil` (no wake that day). Always seven.
        public var days: [String?]

        public init(enabled: Bool, days: [String?]) {
            self.enabled = enabled
            self.days = days
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(enabled, forKey: .enabled)
            var list = container.nestedUnkeyedContainer(forKey: .days)
            for day in days {
                if let day { try list.encode(day) } else { try list.encodeNil() }
            }
        }

        enum CodingKeys: String, CodingKey { case enabled, days }
    }

    /// `auto` runs the sunrise; `button` only offers God morgon.
    public enum Mode: String, LenientEnum, CaseIterable {
        case auto, button
        public static let fallback = Mode.auto
    }

    /// `reach`: full light at the wake time. `start`: the sunrise starts then.
    public enum Timing: String, LenientEnum, CaseIterable {
        case reach, start
        public static let fallback = Timing.reach
    }

    public struct Light: Codable, Sendable, Equatable {
        /// `nil`: the evening lights (`WakeView.defaultTargets`).
        public var targets: [String]?
        public var brightness: Int
        public var colorTemperature: Int
        public var sunriseMinutes: Int
        public var timing: Timing

        public init(targets: [String]? = nil, brightness: Int, colorTemperature: Int, sunriseMinutes: Int, timing: Timing) {
            self.targets = targets
            self.brightness = brightness
            self.colorTemperature = colorTemperature
            self.sunriseMinutes = sunriseMinutes
            self.timing = timing
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(targets, forKey: .targets)
            try container.encode(brightness, forKey: .brightness)
            try container.encode(colorTemperature, forKey: .colorTemperature)
            try container.encode(sunriseMinutes, forKey: .sunriseMinutes)
            try container.encode(timing, forKey: .timing)
        }

        enum CodingKeys: String, CodingKey { case targets, brightness, colorTemperature, sunriseMinutes, timing }
    }

    /// `sunrise`: music starts with the light. `wake`: at the wake time plus the offset.
    public enum MusicStart: String, LenientEnum, CaseIterable {
        case sunrise, wake
        public static let fallback = MusicStart.wake
    }

    public struct Music: Codable, Sendable, Equatable {
        public var enabled: Bool
        public var at: MusicStart
        public var offsetMinutes: Int
        /// 0.02–1; `nil` keeps the player's volume.
        public var volume: Double?

        public init(enabled: Bool, at: MusicStart, offsetMinutes: Int, volume: Double?) {
            self.enabled = enabled
            self.at = at
            self.offsetMinutes = offsetMinutes
            self.volume = volume
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(enabled, forKey: .enabled)
            try container.encode(at, forKey: .at)
            try container.encode(offsetMinutes, forKey: .offsetMinutes)
            try container.encode(volume, forKey: .volume)
        }

        enum CodingKeys: String, CodingKey { case enabled, at, offsetMinutes, volume }
    }

    public struct Rules: Codable, Sendable, Equatable {
        /// Start only with someone in the room.
        public var requireOccupied: Bool
        /// A start missed by a restart still runs this many minutes late.
        public var graceMinutes: Int

        public init(requireOccupied: Bool, graceMinutes: Int) {
            self.requireOccupied = requireOccupied
            self.graceMinutes = graceMinutes
        }
    }

    public struct Night: Codable, Sendable, Equatable {
        /// Length of the Godnatt fade.
        public var fadeMinutes: Int

        public init(fadeMinutes: Int) { self.fadeMinutes = fadeMinutes }
    }

    public var schedule: Schedule
    public var mode: Mode
    public var light: Light
    public var music: Music
    public var rules: Rules
    public var night: Night

    public init(schedule: Schedule, mode: Mode, light: Light, music: Music, rules: Rules, night: Night) {
        self.schedule = schedule
        self.mode = mode
        self.light = light
        self.music = music
        self.rules = rules
        self.night = night
    }

    /// The server's defaults: no schedule, a 20-minute sunrise to 40 % at 3000 K.
    public static let defaults = WakeSettings(
        schedule: Schedule(enabled: false, days: Array(repeating: nil, count: 7)),
        mode: .auto,
        light: Light(brightness: 40, colorTemperature: 3000, sunriseMinutes: 20, timing: .reach),
        music: Music(enabled: false, at: .wake, offsetMinutes: 0, volume: nil),
        rules: Rules(requireOccupied: true, graceMinutes: 10),
        night: Night(fadeMinutes: 15)
    )

    /// Minutes the light starts before the wake time.
    public var leadMinutes: Int { mode == .auto && light.timing == .reach ? light.sunriseMinutes : 0 }

    /// The time on weekday `index` (0 = Monday), or `nil`.
    public func time(on index: Int) -> String? {
        schedule.days.indices.contains(index) ? schedule.days[index] : nil
    }

    /// Sets one day's time, or clears it. Turning a day on turns the schedule on.
    public mutating func set(day index: Int, to time: String?) {
        guard schedule.days.indices.contains(index) else { return }
        schedule.days[index] = time
        if time != nil { schedule.enabled = true }
    }

    /// Whether any day has a time.
    public var hasDays: Bool { schedule.days.contains { $0 != nil } }

    /// The contract's settings object.
    public var json: JSONValue {
        guard let data = try? JSONEncoder().encode(self), let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { return .null }
        return value
    }
}

/// One coming wake.
public struct WakeOccurrence: Codable, Sendable, Equatable {
    public enum Source: String, LenientEnum {
        /// The weekly schedule.
        case scheduled
        /// A one-off from Godnatt.
        case once
        public static let fallback = Source.scheduled
    }

    /// Stockholm date, `YYYY-MM-DD`.
    public var date: String
    /// `HH:MM`.
    public var time: String
    public var wakeAt: Date
    /// When the sunrise starts.
    public var startAt: Date
    public var source: Source
    public var mode: WakeSettings.Mode
    public var music: Bool
    /// The date is skipped: this wake will not run.
    public var skipped: Bool

    public init(date: String, time: String, wakeAt: Date, startAt: Date, source: Source, mode: WakeSettings.Mode, music: Bool, skipped: Bool) {
        self.date = date
        self.time = time
        self.wakeAt = wakeAt
        self.startAt = startAt
        self.source = source
        self.mode = mode
        self.music = music
        self.skipped = skipped
    }
}

/// `StateView.wake`: the weekly wake, from the bedtime controller the Hubs use.
public struct WakeView: Codable, Sendable, Equatable {
    public struct LastWake: Codable, Sendable, Equatable {
        public var startedAt: Date
        public var status: String
        public var reason: String?

        public init(startedAt: Date, status: String, reason: String?) {
            self.startedAt = startedAt
            self.status = status
            self.reason = reason
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(startedAt, forKey: .startedAt)
            try container.encode(status, forKey: .status)
            try container.encode(reason, forKey: .reason)
        }

        enum CodingKeys: String, CodingKey { case startedAt, status, reason }
    }

    /// Send back as `expectedGeneration`.
    public var generation: String
    /// The first coming wake, also when it is skipped.
    public var next: WakeOccurrence?
    /// The wake that runs instead of a skipped `next`.
    public var afterSkip: WakeOccurrence?
    public var skipDates: [String]
    public var settings: WakeSettings
    public var defaultTargets: [String]
    public var musicAvailable: Bool
    public var lastWake: LastWake?

    public init(generation: String, next: WakeOccurrence? = nil, afterSkip: WakeOccurrence? = nil, skipDates: [String] = [], settings: WakeSettings, defaultTargets: [String] = [], musicAvailable: Bool = true, lastWake: LastWake? = nil) {
        self.generation = generation
        self.next = next
        self.afterSkip = afterSkip
        self.skipDates = skipDates
        self.settings = settings
        self.defaultTargets = defaultTargets
        self.musicAvailable = musicAvailable
        self.lastWake = lastWake
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(generation, forKey: .generation)
        try container.encode(next, forKey: .next)
        try container.encode(afterSkip, forKey: .afterSkip)
        try container.encode(skipDates, forKey: .skipDates)
        try container.encode(settings, forKey: .settings)
        try container.encode(defaultTargets, forKey: .defaultTargets)
        try container.encode(musicAvailable, forKey: .musicAvailable)
        try container.encode(lastWake, forKey: .lastWake)
    }

    enum CodingKeys: String, CodingKey { case generation, next, afterSkip, skipDates, settings, defaultTargets, musicAvailable, lastWake }

    /// The wake that will actually run: `next`, or `afterSkip` when `next` is skipped.
    public var upcoming: WakeOccurrence? { next?.skipped == true ? afterSkip : next }

    /// A Godnatt one-off still ahead, which wins its date over the schedule.
    var once: WakeOccurrence? {
        [next, afterSkip].compactMap { $0 }.first { $0.source == .once && !$0.skipped }
    }
}

// MARK: Schedule arithmetic

/// Stockholm civil time, as the server counts wake dates.
public enum WakeCalendar {
    public static let timeZone = TimeZone(identifier: "Europe/Stockholm")!

    public static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        calendar.firstWeekday = 2
        calendar.locale = Locale(identifier: "sv_SE")
        return calendar
    }

    /// 0 for Monday … 6 for Sunday.
    public static func weekday(_ date: Date) -> Int {
        (calendar.component(.weekday, from: date) + 5) % 7
    }

    /// `YYYY-MM-DD` in Stockholm.
    public static func dateString(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// Noon on a `YYYY-MM-DD` date, for naming the day.
    public static func noon(_ date: String) -> Date? {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12))
    }

    /// The instant of `time` on the Stockholm day holding `day`; `nil` inside a DST gap.
    public static func instant(_ time: String, on day: Date) -> Date? {
        let parts = time.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return nil }
        var components = calendar.dateComponents([.year, .month, .day], from: day)
        components.hour = parts[0]
        components.minute = parts[1]
        guard let instant = calendar.date(from: components) else { return nil }
        let check = calendar.dateComponents([.hour, .minute], from: instant)
        return check.hour == parts[0] && check.minute == parts[1] ? instant : nil
    }
}

extension WakeSettings {
    /// The first scheduled wake whose start is after `now`, leaving out
    /// `skipping` dates. Mirrors `nextScheduledWake` on the server.
    public func nextScheduled(after now: Date, skipping: [String], music: Bool) -> WakeOccurrence? {
        guard schedule.enabled else { return nil }
        let calendar = WakeCalendar.calendar
        let today = calendar.startOfDay(for: now)
        for offset in 0..<9 {
            guard let day = calendar.date(byAdding: .day, value: offset, to: today) else { continue }
            guard let time = self.time(on: WakeCalendar.weekday(day)), let wakeAt = WakeCalendar.instant(time, on: day) else { continue }
            let date = WakeCalendar.dateString(wakeAt)
            if skipping.contains(date) { continue }
            let startAt = wakeAt.addingTimeInterval(-Double(leadMinutes) * 60)
            if startAt > now {
                return WakeOccurrence(date: date, time: time, wakeAt: wakeAt, startAt: startAt, source: .scheduled, mode: mode, music: music, skipped: false)
            }
        }
        return nil
    }
}

extension WakeView {
    /// `next` and `afterSkip` worked out again from the settings and skips,
    /// as the server would; a Godnatt one-off ahead keeps its place.
    public func recomputed(now: Date) -> WakeView {
        recomputed(now: now, once: once.flatMap { $0.startAt > now ? $0 : nil })
    }

    private func recomputed(now: Date, once: WakeOccurrence?) -> WakeView {
        var view = self
        let today = WakeCalendar.dateString(now)
        view.skipDates = Array(Set(skipDates.filter { $0 >= today })).sorted()
        let music = settings.music.enabled && musicAvailable
        let runs = once ?? settings.nextScheduled(after: now, skipping: view.skipDates, music: music)
        let earliest = settings.nextScheduled(after: now, skipping: runs.map { [$0.date] } ?? [], music: music)
        if var earliest, view.skipDates.contains(earliest.date), runs.map({ earliest.wakeAt < $0.wakeAt }) ?? true {
            earliest.skipped = true
            view.next = earliest
            view.afterSkip = runs
        } else {
            view.next = runs
            view.afterSkip = nil
        }
        return view
    }

    /// With other settings (skips are kept).
    public func with(_ settings: WakeSettings, now: Date) -> WakeView {
        var view = self
        view.settings = settings
        return view.recomputed(now: now)
    }

    /// After skipping `date` (default: `next`). Skipping a one-off removes it.
    public func skipping(_ date: String? = nil, now: Date) -> WakeView {
        guard let date = date ?? upcoming?.date else { return self }
        var view = self
        view.skipDates = Array(Set(skipDates + [date])).sorted().suffix(14).map { $0 }
        let once = self.once.flatMap { $0.date == date || $0.startAt <= now ? nil : $0 }
        return view.recomputed(now: now, once: once)
    }

    /// After bringing a skipped date back.
    public func unskipping(_ date: String, now: Date) -> WakeView {
        var view = self
        view.skipDates.removeAll { $0 == date }
        return view.recomputed(now: now)
    }
}
