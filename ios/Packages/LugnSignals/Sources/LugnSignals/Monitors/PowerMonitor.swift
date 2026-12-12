import Foundation
import LugnKit

/// Charging and battery, as the contract carries them: `charging` (or `nil`
/// when unknown) and `batteryLevel` 0–1 (or `nil`).
public struct PowerReading: Sendable, Equatable {
    public var charging: Bool?
    public var level: Double?

    public init(charging: Bool?, level: Double?) {
        self.charging = charging
        self.level = level
    }

    public var isUnknown: Bool { charging == nil && level == nil }
}

public protocol PowerSensor: Sendable {
    func read() async -> PowerReading
    /// Live changes while the process runs (iOS sends no battery
    /// notifications to a suspended app).
    func changes() async -> AsyncStream<PowerReading>
}

/// `power`: a snapshot on every wake plus live changes while running. The
/// queue suppresses unchanged readings (level within 5 points) and keeps
/// charging on/off transitions.
public actor PowerMonitor: SignalSource {
    public nonisolated let signal: SignalID = .power
    private let sensor: any PowerSensor
    private let clock: any SignalClock
    private var listener: Task<Void, Never>?

    public init(sensor: any PowerSensor, clock: any SignalClock = SystemSignalClock()) {
        self.sensor = sensor
        self.clock = clock
    }

    public func start(emit: @escaping @Sendable (SourceOutput) async -> Bool) async {
        listener?.cancel()
        let stream = await sensor.changes()
        let clock = self.clock
        listener = Task {
            for await reading in stream {
                _ = await emit(Self.output(reading, at: clock.now, wake: .live))
            }
        }
    }

    public func stop() async {
        listener?.cancel()
        listener = nil
    }

    public func snapshot(reason: WakeReason) async -> ObservationDraft? {
        let reading = await sensor.read()
        guard !reading.isUnknown else { return nil }
        return ObservationDraft(observedAt: clock.now, payload: .power(charging: reading.charging, batteryLevel: reading.level), wake: reason)
    }

    static func output(_ reading: PowerReading, at date: Date, wake: WakeReason) -> SourceOutput {
        // The Simulator reports `.unknown` and level −1: nothing worth sending.
        guard !reading.isUnknown else {
            return .skipped(SkippedDraft(signal: .power, reason: .unknownState, wake: wake, at: date))
        }
        return .observation(ObservationDraft(observedAt: date, payload: .power(charging: reading.charging, batteryLevel: reading.level), wake: wake))
    }
}

#if os(iOS)
import UIKit

/// `UIDevice` battery state and level. `.full` counts as charging (on the
/// cable).
public final class UIDevicePowerSensor: PowerSensor {
    public init() {}

    @MainActor
    static func current() -> PowerReading {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        let charging: Bool? = switch device.batteryState {
        case .charging, .full: true
        case .unplugged: false
        case .unknown: nil
        @unknown default: nil
        }
        let level = device.batteryLevel
        return PowerReading(charging: charging, level: level >= 0 ? Double((level * 100).rounded() / 100) : nil)
    }

    public func read() async -> PowerReading {
        await MainActor.run { Self.current() }
    }

    public func changes() async -> AsyncStream<PowerReading> {
        let (stream, continuation) = AsyncStream.makeStream(of: PowerReading.self, bufferingPolicy: .bufferingNewest(4))
        let tokens = await MainActor.run {
            UIDevice.current.isBatteryMonitoringEnabled = true
            let names = [UIDevice.batteryStateDidChangeNotification, UIDevice.batteryLevelDidChangeNotification]
            return ObserverTokens(names.map { name in
                NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                    MainActor.assumeIsolated { _ = continuation.yield(Self.current()) }
                }
            })
        }
        continuation.onTermination = { _ in tokens.remove() }
        return stream
    }
}

/// NotificationCenter tokens are not Sendable; they are only handed back to
/// `removeObserver`, which is thread-safe.
private final class ObserverTokens: @unchecked Sendable {
    private let tokens: [any NSObjectProtocol]
    init(_ tokens: [any NSObjectProtocol]) { self.tokens = tokens }
    func remove() { tokens.forEach(NotificationCenter.default.removeObserver) }
}
#endif
