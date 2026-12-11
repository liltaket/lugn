import Foundation

/// Visit history and places. A value type, so every rule is testable; the
/// app holds it in `PlaceBook`, which saves it on the phone.
public struct PlaceHistory: Codable, Sendable, Equatable {
    public var visits: [Visit] = []
    public var places: [Place] = []

    /// Visits older than this are forgotten.
    public static let retention: TimeInterval = 60 * 86_400

    public init(visits: [Visit] = [], places: [Place] = []) {
        self.visits = visits
        self.places = places
    }

    /// Records a visit report from iOS.
    ///
    /// - The departure report of a visit replaces its arrival report (same
    ///   arrival time, same spot).
    /// - A new arrival closes any other visit still open: iOS sometimes never
    ///   sends the departure (phone off, app removed from memory too long).
    /// - Reports without an arrival time say nothing about time spent and
    ///   are ignored.
    public mutating func record(
        coordinate: Coordinate,
        accuracy: Double,
        arrival: Date?,
        departure: Date?,
        now: Date,
        clustering: PlaceClustering = PlaceClustering()
    ) {
        guard let arrival else { return }
        let departure = departure.flatMap { $0 > arrival ? $0 : nil }

        if let index = visits.firstIndex(where: {
            guard let a = $0.arrival else { return false }
            return abs(a.timeIntervalSince(arrival)) < 60 && $0.coordinate.distance(to: coordinate) < 200
        }) {
            if let departure { visits[index].departure = departure }
            prune(now: now)
            return
        }

        for index in visits.indices where visits[index].isOpen {
            if let open = visits[index].arrival, open < arrival { visits[index].departure = arrival }
        }

        var visit = Visit(coordinate: coordinate, accuracy: accuracy, arrival: arrival, departure: departure)
        visit.placeID = clustering.assign(visit, to: &places)
        visits.append(visit)
        visits.sort { ($0.arrival ?? .distantPast) < ($1.arrival ?? .distantPast) }
        prune(now: now)
    }

    /// Drops visits past `retention` and unnamed places left without visits.
    public mutating func prune(now: Date) {
        let cutoff = now.addingTimeInterval(-Self.retention)
        visits.removeAll { ($0.departure ?? now) < cutoff }
        let used = Set(visits.compactMap(\.placeID))
        places.removeAll { $0.name == nil && !used.contains($0.id) }
    }

    /// Names a place. Blank clears the name.
    public mutating func rename(_ id: UUID, to name: String) {
        guard let index = places.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        places[index].name = trimmed.isEmpty ? nil : String(trimmed.prefix(40))
    }

    public mutating func removeAll() {
        visits = []
        places = []
    }

    public func place(_ id: UUID?) -> Place? {
        guard let id else { return nil }
        return places.first { $0.id == id }
    }

    /// Where you are now: the open visit, if any.
    public var current: Visit? { visits.last(where: \.isOpen) }

    /// Seconds per place inside `interval`, longest first.
    public func time(in interval: DateInterval, now: Date) -> [(place: Place, seconds: TimeInterval)] {
        var seconds: [UUID: TimeInterval] = [:]
        for visit in visits {
            guard let id = visit.placeID else { continue }
            let overlap = visit.overlap(with: interval, now: now)
            if overlap > 0 { seconds[id, default: 0] += overlap }
        }
        return seconds.compactMap { id, value in place(id).map { ($0, value) } }
            .sorted { $0.seconds > $1.seconds }
    }

    /// Visits overlapping `interval`, newest first.
    public func visits(in interval: DateInterval, now: Date) -> [Visit] {
        visits.filter { $0.overlap(with: interval, now: now) > 0 }.reversed()
    }
}
