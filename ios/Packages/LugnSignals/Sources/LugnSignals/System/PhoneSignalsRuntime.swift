#if os(iOS)
import CoreLocation
import Foundation
import LugnKit
import Observation
import UIKit

/// The app's single registration point for phone signals.
///
/// Call `PhoneSignalsRuntime.bootstrap()` from the app's `init` (that runs
/// inside `didFinishLaunching`, also on a background launch from a region
/// event): it registers the background refresh task before launch ends,
/// recreates the CLMonitor, and hooks foreground/background through
/// `UIApplication` notifications, so the rest of the app needs no changes.
///
/// A background launch is not a wake by itself: a region event or a
/// background refresh brings its own, and a launch for something else (a
/// visit for Jag) sends nothing.
@MainActor
public final class PhoneSignalsRuntime {
    public private(set) static var shared: PhoneSignalsRuntime?

    public let hub: SignalHub
    public let location: LocationAuthorization
    private var observers: [any NSObjectProtocol] = []

    @discardableResult
    public static func bootstrap(credentials: any CredentialStore = KeychainCredentialStore()) -> PhoneSignalsRuntime {
        if let shared { return shared }
        let runtime = PhoneSignalsRuntime(credentials: credentials)
        shared = runtime
        return runtime
    }

    private init(credentials: any CredentialStore) {
        let link = CredentialServerLink(store: credentials)
        let files = SignalHub.Files.standard
        let hub = SignalHub(files: files, link: link, environment: UIKitDeviceEnvironment(), runner: UIKitBackgroundRunner(), refresh: UIKitRefreshScheduler())
        self.hub = hub
        self.location = LocationAuthorization()

        #if targetEnvironment(simulator)
        // CLMonitor does not support geographic conditions on the Simulator.
        let geofenceSystem: any GeofenceSystem = SimulatorGeofenceSystem()
        #else
        let geofenceSystem: any GeofenceSystem = CoreLocationGeofenceSystem()
        #endif
        let geofence = GeofenceMonitor(
            system: geofenceSystem,
            stateURL: files.state.deletingLastPathComponent().appending(path: "geofence.json")
        )
        let power = PowerMonitor(sensor: UIDevicePowerSensor())
        let network = NetworkMonitor(
            sensor: SystemPathSensor(),
            probe: {
                guard let (server, uploader) = link.current(), server.isLocalNetwork else { return nil }
                return await uploader.answers()
            },
            onReachability: { await hub.handleWake(.reachability) }
        )

        SignalsBackgroundRefresh.register { await hub.handleWake(.backgroundRefresh) }

        Task {
            await hub.register(geofence)
            await hub.register(power)
            await hub.register(network)
            await hub.start()
            await network.activate()
        }

        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { await hub.handleWake(.foreground) }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            Task { await hub.handleWake(.background) }
        })
        location.onChange = { Task { await hub.refresh() } }
    }
}

/// The two-step location flow: When-In-Use first, then Always on its own
/// screen. iOS decides whether it shows the Always prompt again; an app cannot
/// re-ask freely, so a denial sends the user to Settings.
@MainActor
@Observable
public final class LocationAuthorization: NSObject, CLLocationManagerDelegate {
    public private(set) var permission: LocationPermission = .notDetermined
    public private(set) var precise: Bool = true
    /// The most recent one-shot fix, for "Använd nuvarande plats" only.
    public private(set) var currentCoordinate: CLLocationCoordinate2D?
    @ObservationIgnored var onChange: (@MainActor () -> Void)?
    @ObservationIgnored private let manager = CLLocationManager()

    override init() {
        super.init()
        manager.delegate = self
        update()
    }

    public func requestWhenInUse() { manager.requestWhenInUseAuthorization() }
    public func requestAlways() { manager.requestAlwaysAuthorization() }

    /// A single foreground fix (When-In-Use is enough). Never used for events.
    public func requestCurrentLocation() {
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.requestLocation()
    }

    private func update() {
        permission = switch manager.authorizationStatus {
        case .authorizedAlways: .always
        case .authorizedWhenInUse: .whenInUse
        case .denied: .denied
        case .restricted: .restricted
        case .notDetermined: .notDetermined
        @unknown default: .unavailable
        }
        precise = manager.accuracyAuthorization == .fullAccuracy
    }

    public nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        MainActor.assumeIsolated {
            update()
            onChange?()
        }
    }

    public nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let coordinate = locations.last?.coordinate
        MainActor.assumeIsolated { currentCoordinate = coordinate }
    }

    public nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: any Error) {}
}
#endif
