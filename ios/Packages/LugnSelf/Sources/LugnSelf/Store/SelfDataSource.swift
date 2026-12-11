import Foundation

/// Where Health and Motion data come from: HealthKit and Core Motion on a
/// phone, invented data in the demo. Read-only; every call is a one-shot
/// query (no observers, no background delivery).
public protocol SelfDataSource: Sendable {
    func healthAccess() async -> HealthAccess
    /// Shows the Health permission sheet once. Returns the new state.
    func requestHealth() async -> HealthAccess

    func sleepSamples(in interval: DateInterval) async throws -> [SleepSample]
    /// One entry per day in `interval`, days without data omitted.
    func activity(in interval: DateInterval, calendar: Calendar) async throws -> [DayActivity]
    func heart(in interval: DateInterval, calendar: Calendar) async throws -> [DayHeart]
    func heartHours(in interval: DateInterval, calendar: Calendar) async throws -> [HourHeart]
    func workouts(in interval: DateInterval, limit: Int) async throws -> [WorkoutSummary]
    /// Every `HealthMetric` per day in `interval`; days without data omitted.
    /// Throws only when no metric could be read at all.
    func metrics(in interval: DateInterval, calendar: Calendar) async throws -> [MetricDay]

    func motionAccess() async -> MotionAccess
    /// Asks for Motion by running a tiny query (that is what prompts).
    func requestMotion() async -> MotionAccess
    /// Step counts per day from the phone's motion coprocessor (kept 7 days).
    func pedometer(days: [Date], calendar: Calendar) async throws -> [DayActivity]
}

/// A small JSON document in `Application Support/Lugn/Self/`, written
/// atomically. The directory is excluded from iCloud and computer backups,
/// which also covers files written before the exclusion.
struct SelfFile<Value: Codable & Sendable>: Sendable {
    enum Protection: Sendable { case complete, untilFirstUnlock }

    let url: URL
    let protection: Protection

    static func standard(_ name: String, protection: Protection) -> SelfFile {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        let file = SelfFile(url: base.appending(path: "Lugn/Self/\(name).json"), protection: protection)
        file.prepareDirectory()
        return file
    }

    /// Creates the directory and keeps it (and so every file in it) out of
    /// backups. Health summaries and visit history never leave the phone.
    func prepareDirectory() {
        var directory = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        if (try? directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true { return }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? directory.setResourceValues(values)
    }

    func load() -> Value? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return try? decoder.decode(Value.self, from: data)
    }

    func save(_ value: Value) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let data = try encoder.encode(value)
        prepareDirectory()
        #if os(iOS)
        let options: Data.WritingOptions = switch protection {
        case .complete: [.atomic, .completeFileProtection]
        case .untilFirstUnlock: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        }
        try data.write(to: url, options: options)
        #else
        try data.write(to: url, options: [.atomic])
        #endif
    }

    func delete() {
        try? FileManager.default.removeItem(at: url)
    }
}
