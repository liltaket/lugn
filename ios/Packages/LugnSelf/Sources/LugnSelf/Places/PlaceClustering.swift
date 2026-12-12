import Foundation

/// Groups visits into places.
///
/// A visit joins the nearest place within `radius(for:)`; otherwise it starts
/// a new place. A place's centre is the running mean of its visits, so it
/// settles where you actually stay. Place ids never change, so a name given
/// to a place stays with it as new visits arrive.
public struct PlaceClustering: Sendable {
    /// Minimum join distance, metres.
    public var baseRadius: Double
    /// iOS's accuracy widens the radius up to this, metres.
    public var maximumRadius: Double

    public init(baseRadius: Double = 150, maximumRadius: Double = 300) {
        self.baseRadius = baseRadius
        self.maximumRadius = maximumRadius
    }

    public func radius(for accuracy: Double) -> Double {
        min(max(baseRadius, accuracy), maximumRadius)
    }

    /// Assigns `visit` to a place in `places` (updating its centre) or adds a
    /// new one. Returns the place id.
    @discardableResult
    public func assign(_ visit: Visit, to places: inout [Place]) -> UUID {
        let radius = radius(for: visit.accuracy)
        let nearest = places.indices
            .map { ($0, places[$0].center.distance(to: visit.coordinate)) }
            .filter { $0.1 <= radius }
            .min { $0.1 < $1.1 }
        if let (index, _) = nearest {
            var place = places[index]
            let w = Double(place.weight)
            place.center = Coordinate(
                latitude: (place.center.latitude * w + visit.coordinate.latitude) / (w + 1),
                longitude: (place.center.longitude * w + visit.coordinate.longitude) / (w + 1)
            )
            place.weight += 1
            places[index] = place
            return place.id
        }
        let place = Place(center: visit.coordinate)
        places.append(place)
        return place.id
    }

    /// The place you most likely sleep at: the most time between 00:00 and
    /// 05:00 over `days`, and at least 3 such nights. A suggestion only; the
    /// user names it.
    public func likelyHome(visits: [Visit], places: [Place], now: Date, days: Int = 14, calendar: Calendar = .current) -> UUID? {
        var seconds: [UUID: TimeInterval] = [:]
        var nights: [UUID: Set<Date>] = [:]
        let today = calendar.startOfDay(for: now)
        for offset in 0..<days {
            guard let day = calendar.date(byAdding: .day, value: -offset, to: today),
                  let end = calendar.date(byAdding: .hour, value: 5, to: day) else { continue }
            let window = DateInterval(start: day, end: end)
            for visit in visits {
                guard let id = visit.placeID else { continue }
                let overlap = visit.overlap(with: window, now: now)
                if overlap > 0 {
                    seconds[id, default: 0] += overlap
                    if overlap >= 3600 { nights[id, default: []].insert(day) }
                }
            }
        }
        let known = Set(places.map(\.id))
        return seconds
            .filter { known.contains($0.key) && (nights[$0.key]?.count ?? 0) >= 3 }
            .max { $0.value < $1.value }?
            .key
    }
}
