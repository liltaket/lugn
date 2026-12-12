import Foundation
import LugnSignals
import Observation

/// Thin main-actor bridge from the `SignalHub` actor to SwiftUI. All logic
/// lives in LugnSignals; this only mirrors status and forwards taps.
@MainActor
@Observable
final class PhoneSignalsModel {
    static let shared = PhoneSignalsModel()

    private(set) var status: HubStatus?
    @ObservationIgnored private var task: Task<Void, Never>?

    private var hub: SignalHub? { PhoneSignalsRuntime.shared?.hub }
    var location: LocationAuthorization? { PhoneSignalsRuntime.shared?.location }

    func start() {
        guard task == nil, let hub else { return }
        task = Task { [weak self] in
            for await status in await hub.statusUpdates() {
                self?.status = status
            }
        }
        Task { await hub.refresh() }
    }

    func setEnabled(_ on: Bool) { send { await $0.setEnabled(on) } }
    func setSignal(_ signal: SignalID, on: Bool) { send { await $0.setSignal(signal, on: on) } }
    func setHome(_ zone: HomeZone?) { send { await $0.setHome(zone) } }
    /// "Skicka nu": a manual wake (snapshots, heartbeat, flush).
    func sendNow() { send { await $0.handleWake(.manual) } }
    func clearLog() { send { await $0.clearLog() } }
    func clearQueue() { send { await $0.clearQueue() } }
    func refresh() { send { await $0.refresh() } }

    private func send(_ action: @escaping @Sendable (SignalHub) async -> Void) {
        guard let hub else { return }
        Task { await action(hub) }
    }
}
