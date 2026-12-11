#if os(iOS)
import CoreLocation
import Foundation

/// Production `GeofenceSystem`: one `CLMonitor` named `LugnGeofence` and a
/// `CLServiceSession` that declares the authorization goal.
///
/// The name must be alphanumeric: CLMonitor throws "Monitor name is not
/// valid" (an uncaught NSInternalInconsistencyException) for `lugn.geofence`,
/// the name in docs/ios/PHONE-SIGNALS.md. Observed on the iOS 27.2 Simulator.
///
/// - The monitor persists its conditions across launches; recreating it with
///   the same name at launch (also a background launch from a region event)
///   is what delivers the pending event.
/// - The session asks for `.always` only when the user has already granted
///   Always. With When-In-Use it asks for `.whenInUse`, so it never pops the
///   Always prompt by itself; the two-step flow in the app does that.
public actor CoreLocationGeofenceSystem: GeofenceSystem {
    public static let monitorName = "LugnGeofence"

    private var monitor: CLMonitor?
    private var session: CLServiceSession?
    private var sessionIsAlways = false

    public init() {}

    private func instance() async -> CLMonitor {
        if let monitor { return monitor }
        let created = await CLMonitor(Self.monitorName)
        monitor = created
        return created
    }

    public func events() async -> AsyncStream<GeofenceSystemEvent> {
        let monitor = await instance()
        return AsyncStream { continuation in
            let task = Task {
                do {
                    for try await event in await monitor.events {
                        continuation.yield(Self.map(event))
                    }
                } catch {}
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public func monitor(_ zone: HomeZone?) async {
        let monitor = await instance()
        for identifier in await monitor.identifiers where identifier != zone?.id {
            await monitor.remove(identifier)
        }
        guard let zone else { return }
        let condition = CLMonitor.CircularGeographicCondition(
            center: CLLocationCoordinate2D(latitude: zone.latitude, longitude: zone.longitude),
            radius: zone.radius
        )
        // `.unknown`: the first determination arrives as an event.
        await monitor.add(condition, identifier: zone.id, assuming: .unknown)
    }

    public func setActive(_ active: Bool) async {
        guard active else {
            session?.invalidate()
            session = nil
            return
        }
        let always = await MainActor.run { CLLocationManager().authorizationStatus == .authorizedAlways }
        if session != nil, sessionIsAlways == always { return }
        session?.invalidate()
        session = CLServiceSession(authorization: always ? .always : .whenInUse)
        sessionIsAlways = always
    }

    static func map(_ event: CLMonitor.Event) -> GeofenceSystemEvent {
        let state: GeofenceSystemEvent.State = switch event.state {
        case .satisfied: .satisfied
        case .unsatisfied: .unsatisfied
        case .unmonitored: .unmonitored
        default: .unknown
        }
        var diagnostics: [String] = []
        if event.authorizationDenied { diagnostics.append("authorizationDenied") }
        if event.authorizationDeniedGlobally { diagnostics.append("authorizationDeniedGlobally") }
        if event.authorizationRestricted { diagnostics.append("authorizationRestricted") }
        if event.insufficientlyInUse { diagnostics.append("insufficientlyInUse") }
        if event.accuracyLimited { diagnostics.append("accuracyLimited") }
        if event.conditionLimitExceeded { diagnostics.append("conditionLimitExceeded") }
        if event.conditionUnsupported { diagnostics.append("conditionUnsupported") }
        if event.persistenceUnavailable { diagnostics.append("persistenceUnavailable") }
        if event.serviceSessionRequired { diagnostics.append("serviceSessionRequired") }
        if event.authorizationRequestInProgress { diagnostics.append("authorizationRequestInProgress") }
        return GeofenceSystemEvent(identifier: event.identifier, state: state, date: event.date, diagnostics: diagnostics)
    }
}
#endif
