import Foundation
import Network

/// Reports a usable network path that differs from the last one (wifi back,
/// wifi ↔ cellular), so a waiting reconnect can try at once instead of at the
/// end of its backoff. Runs only while the app is in front.
@MainActor
final class PathWatch {
    private var monitor: NWPathMonitor?
    private var last: (status: NWPath.Status, interfaces: [NWInterface.InterfaceType])?

    func start(onChange: @escaping @MainActor () -> Void) {
        guard monitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let status = path.status
            let interfaces = path.availableInterfaces.map(\.type)
            MainActor.assumeIsolated {
                guard let self else { return }
                let previous = self.last
                self.last = (status, interfaces)
                // The first update only describes the current path.
                guard let previous, status == .satisfied,
                      previous.status != status || previous.interfaces != interfaces
                else { return }
                onChange()
            }
        }
        monitor.start(queue: .main)
        self.monitor = monitor
    }

    func stop() {
        monitor?.cancel()
        monitor = nil
        last = nil
    }
}
