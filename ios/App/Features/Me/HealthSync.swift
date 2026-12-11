import Foundation
import LugnKit
import LugnSelf
import Observation
import OSLog

/// Sends Jag's daily summaries to the paired Lugn server
/// (`POST /api/v1/health/days`), and then, a little per run, the history
/// Health holds before that. Runs when the app becomes active and after Jag
/// reads Health; nothing runs in the background. Never sends demo data, and
/// only to the server the phone is paired with.
@MainActor
@Observable
final class HealthSync {
    static let shared = HealthSync()
    private static let log = Logger(subsystem: "se.lugn.app", category: "health-sync")

    enum Status: Equatable {
        case notPaired
        /// The token predates `health:write`: pair again to send.
        case needsPairing
        case waiting
        case sending
        case failed
    }

    /// Days per request; the server takes up to 62.
    static let chunkDays = 31
    /// History is read this many days at a time, at most `historyChunksPerRun` per run.
    static let historyDays = 60
    static let historyChunksPerRun = 4
    /// History stops after this many empty chunks in a row (or at `historyFloor`).
    static let emptyChunksToStop = 4
    static let historyFloor = Date(timeIntervalSince1970: 1_388_534_400) // 2014-01-01

    var isOn: Bool {
        didSet { defaults.set(isOn, forKey: Keys.enabled) }
    }
    private(set) var status: Status = .waiting
    private(set) var lastSent: Date?
    /// History is sent back to this day; `nil` before it starts.
    private(set) var historyBefore: Date?
    private(set) var historyDone: Bool

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let credentials: any CredentialStore
    @ObservationIgnored private var running = false

    private enum Keys {
        static let enabled = "LugnHealthSync"
        static let lastSent = "LugnHealthSyncLastSent"
        static let sentFetch = "LugnHealthSyncSentFetch"
        static let historyBefore = "LugnHealthSyncHistoryBefore"
        static let historyDone = "LugnHealthSyncHistoryDone"
        static let emptyChunks = "LugnHealthSyncEmptyChunks"
    }

    init(defaults: UserDefaults = .standard, credentials: any CredentialStore = KeychainCredentialStore()) {
        self.defaults = defaults
        self.credentials = credentials
        isOn = defaults.object(forKey: Keys.enabled) as? Bool ?? true
        lastSent = defaults.object(forKey: Keys.lastSent) as? Date
        historyBefore = defaults.object(forKey: Keys.historyBefore) as? Date
        historyDone = defaults.bool(forKey: Keys.historyDone)
    }

    /// Starts the history over, for a new pairing or after turning sending back on.
    func resetHistory() {
        historyBefore = nil
        historyDone = false
        for key in [Keys.historyBefore, Keys.historyDone, Keys.emptyChunks, Keys.sentFetch] {
            defaults.removeObject(forKey: key)
        }
    }

    func run(_ store: SelfStore) async {
        guard isOn, !running else { return }
        guard let stored = credentials.load() else {
            status = .notPaired
            return
        }
        // Invented data goes nowhere, except (Debug only) to a development
        // server on this machine, so the path can be tested in the Simulator.
        if store.isDemo {
            #if DEBUG
            guard ["127.0.0.1", "localhost", "::1"].contains(stored.baseURL.host() ?? "") else { return }
            #else
            return
            #endif
        }
        running = true
        defer { running = false }
        // Reads Health only when Jag's copy is stale (30 min), as the tab does.
        await store.appear()
        guard store.health == .asked else { return }
        status = .sending
        let transport = LiveTransport(configuration: .init(baseURL: stored.baseURL, token: stored.token))
        let calendar = store.calendar

        do {
            // What Jag last read, whenever it changed since the last send.
            if let fetched = store.snapshot.fetchedAt,
               (defaults.object(forKey: Keys.sentFetch) as? Date) != fetched {
                try await send(HealthExport.days(store.snapshot, calendar: calendar), via: transport, calendar: calendar)
                defaults.set(fetched, forKey: Keys.sentFetch)
            }
            // Then the history, oldest last, a few chunks per run.
            var chunks = 0
            while !historyDone, chunks < Self.historyChunksPerRun {
                let today = calendar.startOfDay(for: store.now)
                // Starts at today, overlapping what Jag sent: a resent day
                // only merges, and no day between the two is missed.
                let end = historyBefore ?? today
                let start = calendar.date(byAdding: .day, value: -Self.historyDays, to: end) ?? end
                let days = HealthExport.days(try await store.history(in: DateInterval(start: start, end: end)), calendar: calendar)
                if !days.isEmpty { try await send(days, via: transport, calendar: calendar) }
                let empty = days.isEmpty ? defaults.integer(forKey: Keys.emptyChunks) + 1 : 0
                defaults.set(empty, forKey: Keys.emptyChunks)
                historyBefore = start
                defaults.set(start, forKey: Keys.historyBefore)
                if empty >= Self.emptyChunksToStop || start <= Self.historyFloor {
                    historyDone = true
                    defaults.set(true, forKey: Keys.historyDone)
                }
                chunks += 1
            }
            status = .waiting
        } catch TransportError.forbidden(_) {
            status = .needsPairing
        } catch TransportError.unauthorized {
            status = .notPaired
        } catch {
            // The error only (a status or a transport reason), never data.
            Self.log.error("health sync failed: \(String(describing: error), privacy: .public)")
            status = .failed
        }
    }

    private func send(_ days: [HealthDayUpload], via transport: LiveTransport, calendar: Calendar) async throws {
        var rest = days[...]
        while !rest.isEmpty {
            let chunk = Array(rest.prefix(Self.chunkDays))
            rest = rest.dropFirst(Self.chunkDays)
            _ = try await transport.postHealthDays(HealthUpload(timeZone: calendar.timeZone.identifier, days: chunk))
            lastSent = Date()
            defaults.set(lastSent, forKey: Keys.lastSent)
        }
    }
}

/// Jag's models as the server's daily summaries. Pure, so it is testable.
enum HealthExport {
    static func days(_ snapshot: SelfSnapshot, calendar: Calendar) -> [HealthDayUpload] {
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        var byDay: [Date: HealthDayUpload] = [:]
        func edit(_ date: Date, _ change: (inout HealthDayUpload) -> Void) {
            let day = calendar.startOfDay(for: date)
            var value = byDay[day] ?? HealthDayUpload(date: formatter.string(from: day))
            change(&value)
            byDay[day] = value
        }
        func ms(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded()) }

        for night in snapshot.nights {
            let main = night.main
            let t = main.totals
            edit(night.day) {
                $0.sleep = .init(
                    start: ms(main.start), end: ms(main.end), asleepSeconds: main.asleep,
                    inBedSeconds: main.timeInBed > 0 ? main.timeInBed : nil,
                    stages: main.hasStages ? .init(awake: t.awake, rem: t.rem, core: t.core, deep: t.deep, unspecified: t.unspecified) : nil,
                    napSeconds: night.naps.isEmpty ? nil : night.naps.map(\.asleep).reduce(0, +),
                    source: main.sourceName
                )
            }
        }
        for day in snapshot.days where !day.isEmpty {
            edit(day.day) {
                $0.activity = .init(steps: day.steps, activeEnergyKcal: day.activeEnergy, distanceMeters: day.distance, source: day.source.rawValue)
            }
        }
        for heart in snapshot.heart where !heart.isEmpty {
            edit(heart.day) {
                $0.heart = .init(restingBpm: heart.resting, variabilityMs: heart.variability, lowBpm: heart.low, highBpm: heart.high)
            }
        }
        for metric in snapshot.metrics where metric.value.isFinite {
            edit(metric.day) {
                var metrics = $0.metrics ?? [:]
                metrics[metric.metric.rawValue] = .init(value: metric.value, low: metric.low, high: metric.high)
                $0.metrics = metrics
            }
        }
        for workout in snapshot.workouts {
            edit(workout.start) {
                var list = $0.workouts ?? []
                guard list.count < 24 else { return }
                list.append(.init(id: workout.id.uuidString.lowercased(), kind: workout.kind.rawValue, start: ms(workout.start), durationSeconds: workout.duration, energyKcal: workout.energy, distanceMeters: workout.distance))
                $0.workouts = list
            }
        }
        return byDay.keys.sorted().compactMap { byDay[$0] }.filter { !$0.isEmpty }
    }
}
