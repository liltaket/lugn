import Foundation
import Testing

@testable import LugnSelf

/// Invented coordinates around a public square; offsets in metres.
private let origin = Coordinate(latitude: 59.3293, longitude: 18.0686)

private func near(north: Double = 0, east: Double = 0) -> Coordinate {
    Coordinate(
        latitude: origin.latitude + north / 111_320,
        longitude: origin.longitude + east / (111_320 * cos(origin.latitude * .pi / 180))
    )
}

@Suite("Place clustering")
struct PlaceClusteringTests {
    let clustering = PlaceClustering()

    @Test func distanceIsInMetres() {
        #expect(abs(origin.distance(to: near(north: 500)) - 500) < 1)
        #expect(abs(origin.distance(to: near(east: 300)) - 300) < 1)
    }

    @Test func nearbyVisitsJoinOnePlaceAndFarOnesStartAnother() {
        var places: [Place] = []
        let a = clustering.assign(Visit(coordinate: origin, accuracy: 30, arrival: nil, departure: nil), to: &places)
        let b = clustering.assign(Visit(coordinate: near(north: 80), accuracy: 30, arrival: nil, departure: nil), to: &places)
        let c = clustering.assign(Visit(coordinate: near(north: 600), accuracy: 30, arrival: nil, departure: nil), to: &places)
        #expect(a == b)
        #expect(a != c)
        #expect(places.count == 2)
        // The centre is the mean of the two visits.
        #expect(abs(places[0].center.distance(to: near(north: 40))) < 1)
        #expect(places[0].weight == 2)
    }

    @Test func poorAccuracyWidensTheRadiusUpToTheCap() {
        #expect(clustering.radius(for: 20) == 150)
        #expect(clustering.radius(for: 220) == 220)
        #expect(clustering.radius(for: 2_000) == 300)

        var places: [Place] = []
        let a = clustering.assign(Visit(coordinate: origin, accuracy: 30, arrival: nil, departure: nil), to: &places)
        let b = clustering.assign(Visit(coordinate: near(east: 250), accuracy: 400, arrival: nil, departure: nil), to: &places)
        #expect(a == b)
    }

    @Test func visitJoinsTheNearestOfTwoPlaces() {
        var places = [Place(center: origin), Place(center: near(north: 250))]
        let id = clustering.assign(Visit(coordinate: near(north: 140), accuracy: 30, arrival: nil, departure: nil), to: &places)
        #expect(id == places[1].id)
    }

    @Test func likelyHomeIsWhereTheNightsAre() throws {
        var history = PlaceHistory()
        let now = Fixed.date(15, 12)
        for day in 10...14 {
            // Nights at the origin, days 2 km away.
            history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(day - 1, 18), departure: Fixed.date(day, 8), now: now, clustering: clustering)
            history.record(coordinate: near(north: 2_000), accuracy: 30, arrival: Fixed.date(day, 9), departure: Fixed.date(day, 17), now: now, clustering: clustering)
        }
        let home = try #require(clustering.likelyHome(visits: history.visits, places: history.places, now: now, calendar: Fixed.calendar))
        #expect(history.place(home)?.center.distance(to: origin) ?? .infinity < 1)
    }

    @Test func noHomeSuggestionFromTooFewNights() {
        var history = PlaceHistory()
        let now = Fixed.date(15, 12)
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(13, 18), departure: Fixed.date(14, 8), now: now)
        #expect(clustering.likelyHome(visits: history.visits, places: history.places, now: now, calendar: Fixed.calendar) == nil)
    }
}

@Suite("Place history")
struct PlaceHistoryTests {
    let now = Fixed.date(20, 12)

    @Test func departureReportCompletesTheArrival() throws {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(20, 8), departure: nil, now: now)
        #expect(history.current != nil)
        history.record(coordinate: near(north: 20), accuracy: 25, arrival: Fixed.date(20, 8), departure: Fixed.date(20, 11), now: now)
        let visit = try #require(history.visits.only)
        #expect(visit.departure == Fixed.date(20, 11))
        #expect(history.current == nil)
        #expect(history.places.count == 1)
    }

    @Test func newArrivalClosesAVisitWhoseDepartureNeverCame() {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(20, 7), departure: nil, now: now)
        history.record(coordinate: near(north: 3_000), accuracy: 30, arrival: Fixed.date(20, 9), departure: nil, now: now)
        #expect(history.visits.count == 2)
        #expect(history.visits[0].departure == Fixed.date(20, 9))
        #expect(history.current?.arrival == Fixed.date(20, 9))
    }

    @Test func reportsWithoutArrivalAreIgnored() {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: nil, departure: Fixed.date(20, 9), now: now)
        #expect(history.visits.isEmpty)
        #expect(history.places.isEmpty)
    }

    @Test func namesStayWithThePlaceAsVisitsArrive() throws {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(18, 8), departure: Fixed.date(18, 10), now: now)
        let id = try #require(history.places.only?.id)
        history.rename(id, to: "  Hem ")
        history.record(coordinate: near(east: 60), accuracy: 30, arrival: Fixed.date(19, 8), departure: Fixed.date(19, 10), now: now)
        history.record(coordinate: near(north: 1_500), accuracy: 30, arrival: Fixed.date(19, 11), departure: Fixed.date(19, 12), now: now)
        #expect(history.place(id)?.name == "Hem")
        #expect(history.visits.filter { $0.placeID == id }.count == 2)
        #expect(history.places.count == 2)

        history.rename(id, to: "   ")
        #expect(history.place(id)?.name == nil)
    }

    @Test func oldVisitsAndOrphanedUnnamedPlacesArePruned() throws {
        var history = PlaceHistory()
        let old = Fixed.date(1, 8, month: 9)
        history.record(coordinate: near(north: 5_000), accuracy: 30, arrival: old, departure: old.addingTimeInterval(3600), now: old)
        history.record(coordinate: origin, accuracy: 30, arrival: old, departure: old.addingTimeInterval(7200), now: old)
        let named = try #require(history.places.first { $0.center == origin }?.id)
        history.rename(named, to: "Hem")
        history.prune(now: now)
        #expect(history.visits.isEmpty)
        // The named place is kept for when you are back; the unnamed one goes.
        #expect(history.places.map(\.name) == ["Hem"])
    }

    @Test func timePerPlaceIsClippedToTheDayAndOpenVisitsRunToNow() throws {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(19, 18), departure: Fixed.date(20, 8), now: now)
        history.record(coordinate: near(north: 2_000), accuracy: 30, arrival: Fixed.date(20, 9), departure: nil, now: now)
        let day = DateInterval(start: Fixed.day(20), end: Fixed.day(21))
        let times = history.time(in: day, now: now)
        let expected: [TimeInterval] = [8 * 3600, 3 * 3600]
        #expect(times.map(\.seconds) == expected)
        #expect(history.visits(in: day, now: now).first?.isOpen == true)
    }

    @Test func removeAllForgetsEverything() {
        var history = PlaceHistory()
        history.record(coordinate: origin, accuracy: 30, arrival: Fixed.date(20, 8), departure: nil, now: now)
        history.removeAll()
        #expect(history == PlaceHistory())
    }
}

@Suite("Activity merge")
struct ActivityMergeTests {
    @Test func motionFillsDaysHealthLacks() {
        let health = [DayActivity(day: Fixed.day(10), steps: 5_000, activeEnergy: 200, source: .health),
                      DayActivity(day: Fixed.day(11), steps: nil, activeEnergy: 150, source: .health)]
        let motion = [DayActivity(day: Fixed.day(10), steps: 4_000, source: .motion),
                      DayActivity(day: Fixed.day(11), steps: 3_000, distance: 2_100, source: .motion),
                      DayActivity(day: Fixed.day(12), steps: 1_000, source: .motion)]
        let merged = SelfStore.merge(health: health, motion: motion)
        #expect(merged.map(\.steps) == [5_000, 3_000, 1_000])
        #expect(merged.map(\.source) == [.health, .motion, .motion])
        #expect(merged[1].activeEnergy == 150)
    }
}
