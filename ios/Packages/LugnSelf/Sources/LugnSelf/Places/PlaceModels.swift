import Foundation

/// A coordinate without CoreLocation, so clustering runs and tests anywhere.
public struct Coordinate: Codable, Sendable, Equatable, Hashable {
    public var latitude: Double
    public var longitude: Double

    public init(latitude: Double, longitude: Double) {
        self.latitude = latitude
        self.longitude = longitude
    }

    /// Great-circle distance in metres.
    public func distance(to other: Coordinate) -> Double {
        let r = 6_371_000.0
        let p1 = latitude * .pi / 180, p2 = other.latitude * .pi / 180
        let dp = (other.latitude - latitude) * .pi / 180
        let dl = (other.longitude - longitude) * .pi / 180
        let a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
        return 2 * r * atan2(sqrt(a), sqrt(1 - a))
    }
}

/// One stay, as iOS reported it. An arrival comes first with no departure;
/// the same visit arrives again when you leave.
public struct Visit: Codable, Sendable, Equatable, Identifiable {
    public var id: UUID
    public var coordinate: Coordinate
    /// Metres (iOS's horizontal accuracy).
    public var accuracy: Double
    public var arrival: Date?
    public var departure: Date?
    public var placeID: UUID?

    public init(id: UUID = UUID(), coordinate: Coordinate, accuracy: Double, arrival: Date?, departure: Date?, placeID: UUID? = nil) {
        self.id = id
        self.coordinate = coordinate
        self.accuracy = accuracy
        self.arrival = arrival
        self.departure = departure
        self.placeID = placeID
    }

    /// The part of this visit inside `interval`, an open visit lasting until `now`.
    public func overlap(with interval: DateInterval, now: Date) -> TimeInterval {
        guard let arrival else { return 0 }
        let end = min(departure ?? now, now)
        let start = max(arrival, interval.start)
        let stop = min(end, interval.end)
        return max(0, stop.timeIntervalSince(start))
    }

    public var isOpen: Bool { arrival != nil && departure == nil }
}

/// A place you return to: a cluster of visits, optionally named.
public struct Place: Codable, Sendable, Equatable, Identifiable {
    public var id: UUID
    public var name: String?
    public var center: Coordinate
    /// Number of visits folded into `center`.
    public var weight: Int

    public init(id: UUID = UUID(), name: String? = nil, center: Coordinate, weight: Int = 1) {
        self.id = id
        self.name = name
        self.center = center
        self.weight = weight
    }
}
