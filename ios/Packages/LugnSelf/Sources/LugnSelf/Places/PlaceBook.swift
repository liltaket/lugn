import Foundation
import Observation

/// The phone's own visit history. Saved in `Application Support/Lugn/Self/`
/// with protection until first unlock, so a visit that wakes the app on a
/// locked phone is still written. Never sent anywhere.
@MainActor
@Observable
public final class PlaceBook {
    public private(set) var history: PlaceHistory
    @ObservationIgnored private let file: SelfFile<PlaceHistory>?
    @ObservationIgnored private let clock: @Sendable () -> Date
    @ObservationIgnored public let calendar: Calendar

    init(history: PlaceHistory? = nil, file: SelfFile<PlaceHistory>?, calendar: Calendar = .current, clock: @escaping @Sendable () -> Date = Date.init) {
        self.file = file
        self.clock = clock
        self.calendar = calendar
        var loaded = history ?? file?.load() ?? PlaceHistory()
        loaded.prune(now: clock())
        self.history = loaded
    }

    public var now: Date { clock() }

    public func record(coordinate: Coordinate, accuracy: Double, arrival: Date?, departure: Date?) {
        history.record(coordinate: coordinate, accuracy: accuracy, arrival: arrival, departure: departure, now: now)
        save()
    }

    public func rename(_ id: UUID, to name: String) {
        history.rename(id, to: name)
        save()
    }

    public func removeAll() {
        history.removeAll()
        file?.delete()
    }

    /// A suggestion for which unnamed place is home.
    public var likelyHome: Place? {
        guard let id = PlaceClustering().likelyHome(visits: history.visits, places: history.places, now: now, calendar: calendar),
              let place = history.place(id), place.name == nil else { return nil }
        return place
    }

    public func day(_ offset: Int = 0) -> DateInterval {
        let start = calendar.date(byAdding: .day, value: -offset, to: calendar.startOfDay(for: now)) ?? now
        let end = calendar.date(byAdding: .day, value: 1, to: start) ?? now
        return DateInterval(start: start, end: end)
    }

    public func lastDays(_ count: Int) -> DateInterval {
        let start = calendar.date(byAdding: .day, value: -(count - 1), to: calendar.startOfDay(for: now)) ?? now
        return DateInterval(start: start, end: now)
    }

    private func save() {
        try? file?.save(history)
    }
}
