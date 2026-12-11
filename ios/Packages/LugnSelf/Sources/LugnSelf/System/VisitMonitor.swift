#if os(iOS)
import CoreLocation
import Foundation
import Observation

/// Visit monitoring: iOS's own low-power detection of places you stay at.
/// No continuous updates and no fix is requested; iOS reports a visit when
/// you arrive and again when you leave, and relaunches a terminated app in
/// the background to do so (Always permission only).
///
/// Coexists with the phone-signals geofence: that is a `CLMonitor` with its
/// own `CLServiceSession`; this is a separate `CLLocationManager` (implicit
/// session, no `NSLocationRequireExplicitServiceSession` in Info.plist). Both
/// share the app's one location permission. Neither starts, stops or
/// removes the other's monitoring.
@MainActor
@Observable
public final class VisitMonitor: NSObject, CLLocationManagerDelegate {
    static let enabledKey = "LugnSelf.places.enabled"

    public private(set) var access: PlacesAccess = .notAsked
    public private(set) var isOn: Bool
    /// Visits recorded since launch, for diagnostics.
    public private(set) var recordedThisLaunch = 0

    @ObservationIgnored private let manager = CLLocationManager()
    @ObservationIgnored private let book: PlaceBook
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var running = false

    init(book: PlaceBook, defaults: UserDefaults = .standard) {
        self.book = book
        self.defaults = defaults
        self.isOn = defaults.bool(forKey: Self.enabledKey)
        super.init()
        // The delegate must be set during launch: on a background relaunch
        // for a visit, that is what delivers the pending visit.
        manager.delegate = self
        updateAccess()
        startIfAllowed()
    }

    /// From the Platser card: turns monitoring on and asks for While Using
    /// if nothing was asked yet.
    public func turnOn() {
        isOn = true
        defaults.set(true, forKey: Self.enabledKey)
        if access == .notAsked {
            manager.requestWhenInUseAuthorization()
        }
        startIfAllowed()
    }

    /// The second step, on the user's tap: iOS shows the Always prompt at
    /// most once per app; after that only Settings can change it.
    public func askForAlways() {
        manager.requestAlwaysAuthorization()
    }

    public func turnOff() {
        isOn = false
        defaults.set(false, forKey: Self.enabledKey)
        manager.stopMonitoringVisits()
        running = false
    }

    private func startIfAllowed() {
        guard isOn, access == .whileUsing || access == .always, !running else { return }
        manager.startMonitoringVisits()
        running = true
    }

    private func updateAccess() {
        access = switch manager.authorizationStatus {
        case .authorizedAlways: .always
        case .authorizedWhenInUse: .whileUsing
        case .denied, .restricted: .denied
        case .notDetermined: .notAsked
        @unknown default: .unavailable
        }
    }

    // MARK: CLLocationManagerDelegate

    public nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        MainActor.assumeIsolated {
            updateAccess()
            if access == .denied { running = false }
            startIfAllowed()
        }
    }

    public nonisolated func locationManager(_ manager: CLLocationManager, didVisit visit: CLVisit) {
        let coordinate = Coordinate(latitude: visit.coordinate.latitude, longitude: visit.coordinate.longitude)
        let accuracy = visit.horizontalAccuracy
        let arrival = visit.arrivalDate == .distantPast ? nil : visit.arrivalDate
        let departure = visit.departureDate == .distantFuture ? nil : visit.departureDate
        MainActor.assumeIsolated {
            guard isOn else { return }
            // Written to disk before returning: a background wake may end soon.
            book.record(coordinate: coordinate, accuracy: accuracy, arrival: arrival, departure: departure)
            recordedThisLaunch += 1
        }
    }

    public nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}
}
#endif
