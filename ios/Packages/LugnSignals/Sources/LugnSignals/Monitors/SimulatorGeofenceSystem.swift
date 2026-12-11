#if os(iOS) && targetEnvironment(simulator)
import CoreLocation
import Foundation

/// Simulator stand-in for `CoreLocationGeofenceSystem`.
///
/// On the iOS 27.2 Simulator, CLMonitor answers every
/// `CircularGeographicCondition` with `.unmonitored` and the
/// `conditionUnsupported` diagnostic, with When-In-Use and with Always
/// (observed 2026-11-17). This system derives the same events from location
/// updates (distance to the zone centre), so a GPX route or
/// `xcrun simctl location <udid> set` can drive the rest of the pipeline:
/// mapping, dedupe, queue, upload and the server. Every event carries the
/// `simulatorFallback` diagnostic, which the settings screen shows. It is
/// compiled only for the Simulator; devices always use CLMonitor.
public actor SimulatorGeofenceSystem: GeofenceSystem {
    private let tracker: LocationTracker
    private let stream: AsyncStream<GeofenceSystemEvent>
    private let continuation: AsyncStream<GeofenceSystemEvent>.Continuation

    @MainActor
    public init() {
        let (stream, continuation) = AsyncStream.makeStream(of: GeofenceSystemEvent.self)
        self.stream = stream
        self.continuation = continuation
        self.tracker = LocationTracker(continuation: continuation)
    }

    public func events() async -> AsyncStream<GeofenceSystemEvent> { stream }

    public func monitor(_ zone: HomeZone?) async {
        await MainActor.run { tracker.zone = zone }
    }

    public func setActive(_ active: Bool) async {
        await MainActor.run { tracker.setActive(active) }
    }
}

@MainActor
private final class LocationTracker: NSObject, CLLocationManagerDelegate {
    /// Persisted like CLMonitor's conditions, so a relaunch keeps monitoring
    /// without re-adding (GeofenceMonitor only re-adds when the zone changes).
    var zone: HomeZone? {
        didSet {
            last = nil
            UserDefaults.standard.set(zone.flatMap { try? JSONEncoder().encode($0) }, forKey: Self.zoneKey)
            if let location = manager.location { evaluate(location) }
        }
    }

    private static let zoneKey = "LugnSimulatorGeofenceZone"

    private let manager = CLLocationManager()
    private let continuation: AsyncStream<GeofenceSystemEvent>.Continuation
    private var last: GeofenceSystemEvent.State?

    init(continuation: AsyncStream<GeofenceSystemEvent>.Continuation) {
        self.continuation = continuation
        super.init()
        zone = UserDefaults.standard.data(forKey: Self.zoneKey).flatMap { try? JSONDecoder().decode(HomeZone.self, from: $0) }
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.distanceFilter = 10
    }

    func setActive(_ active: Bool) {
        if active { manager.startUpdatingLocation() } else { manager.stopUpdatingLocation() }
    }

    private func evaluate(_ location: CLLocation) {
        guard let zone else { return }
        let center = CLLocation(latitude: zone.latitude, longitude: zone.longitude)
        let state: GeofenceSystemEvent.State = location.distance(from: center) <= zone.radius ? .satisfied : .unsatisfied
        guard state != last else { return }
        last = state
        continuation.yield(GeofenceSystemEvent(identifier: zone.id, state: state, date: location.timestamp, diagnostics: ["simulatorFallback"]))
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        MainActor.assumeIsolated { evaluate(location) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}
}
#endif
