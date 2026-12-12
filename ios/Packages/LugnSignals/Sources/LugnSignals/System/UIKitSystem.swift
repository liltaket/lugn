#if os(iOS)
import BackgroundTasks
import CoreLocation
import Foundation
import UIKit

/// `beginBackgroundTask` around the work. The assertion is taken before the
/// work starts; on expiry the work is cancelled and the assertion ended at
/// once (iOS kills apps that overstay). Every event is already on disk, so a
/// cancelled send only waits for the next wake.
public struct UIKitBackgroundRunner: BackgroundRunner {
    public init() {}

    public func run(named name: String, _ work: @escaping @Sendable () async -> Void) async {
        let assertion = await BackgroundAssertion.begin(name)
        let task = Task { await work() }
        await assertion.onExpiry { task.cancel() }
        // A caller that is cancelled (an expiring BGTask) cancels the work too.
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        await assertion.end()
    }
}

@MainActor
final class BackgroundAssertion {
    private var identifier: UIBackgroundTaskIdentifier = .invalid
    private var expiry: (@Sendable () -> Void)?

    static func begin(_ name: String) -> BackgroundAssertion {
        let assertion = BackgroundAssertion()
        assertion.identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak assertion] in
            MainActor.assumeIsolated {
                assertion?.expiry?()
                assertion?.end()
            }
        }
        return assertion
    }

    func onExpiry(_ handler: @escaping @Sendable () -> Void) { expiry = handler }

    func end() {
        guard identifier != .invalid else { return }
        UIApplication.shared.endBackgroundTask(identifier)
        identifier = .invalid
    }
}

/// `BGAppRefreshTask` for signals: a periodic chance to snapshot power and
/// network, send a heartbeat and flush. iOS decides when (often hours apart,
/// never with Background App Refresh off or in Low Power Mode). Requested
/// only while signals are collected (`SignalHub` via `RefreshScheduler`).
public enum SignalsBackgroundRefresh {
    public static let identifier = "se.lugn.app.signals.refresh"

    /// Must run before the app finishes launching.
    @MainActor
    @discardableResult
    public static func register(_ handler: @escaping @Sendable () async -> Void) -> Bool {
        // The handler's wake asks for the next refresh, only when signals
        // are still on.
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            let box = TaskBox(task)
            let work = Task {
                await handler()
                box.complete(success: true)
            }
            task.expirationHandler = {
                work.cancel()
                box.complete(success: false)
            }
        }
    }

    /// Asks for the next refresh no earlier than 15 minutes from now. Returns
    /// the error iOS gave (the Simulator answers `unavailable`).
    @discardableResult
    public static func schedule() -> (any Error)? {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
            return nil
        } catch {
            return error
        }
    }

    /// Withdraws a pending request (signals turned off or unpaired).
    public static func cancel() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
    }

    /// `BGTask` is not Sendable; completion is guarded to happen once.
    private final class TaskBox: @unchecked Sendable {
        private let task: BGTask
        private let lock = NSLock()
        private var done = false

        init(_ task: BGTask) { self.task = task }

        func complete(success: Bool) {
            let first = lock.withLock { () -> Bool in
                defer { done = true }
                return !done
            }
            if first { task.setTaskCompleted(success: success) }
        }
    }
}

/// `SignalsBackgroundRefresh` behind the hub's seam.
public struct UIKitRefreshScheduler: RefreshScheduler {
    public init() {}
    public func schedule() { SignalsBackgroundRefresh.schedule() }
    public func cancel() { SignalsBackgroundRefresh.cancel() }
}

/// Reads permissions, versions and power state on every wake.
public struct UIKitDeviceEnvironment: DeviceEnvironment {
    public init() {}

    public func snapshot() async -> EnvironmentSnapshot {
        await MainActor.run { Self.read() }
    }

    @MainActor
    static func read() -> EnvironmentSnapshot {
        let info = Bundle.main.infoDictionary
        let manager = CLLocationManager()
        let location: LocationPermission = switch manager.authorizationStatus {
        case .authorizedAlways: .always
        case .authorizedWhenInUse: .whenInUse
        case .denied: .denied
        case .restricted: .restricted
        case .notDetermined: .notDetermined
        @unknown default: .unavailable
        }
        let precise: Bool? = location == .always || location == .whenInUse ? manager.accuracyAuthorization == .fullAccuracy : nil
        let refresh = switch UIApplication.shared.backgroundRefreshStatus {
        case .available: "available"
        case .denied: "denied"
        case .restricted: "restricted"
        @unknown default: "unknown"
        }
        return EnvironmentSnapshot(
            appVersion: info?["CFBundleShortVersionString"] as? String ?? "?",
            build: info?["CFBundleVersion"] as? String ?? "?",
            os: UIDevice.current.systemVersion,
            location: location,
            preciseLocation: precise,
            backgroundRefresh: refresh,
            lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
            profileExpiresAt: ProvisioningProfile.expirationDate(),
            isForeground: UIApplication.shared.applicationState == .active
        )
    }
}
#endif
