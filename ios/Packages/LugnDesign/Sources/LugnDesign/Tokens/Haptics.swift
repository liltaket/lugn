import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Every haptic moment in the app (DESIGN.md section 9). One place owns the
/// map; nothing else picks a `SensoryFeedback`.
///
/// Haptics answer the finger and confirm the room. They never announce
/// something the user did not cause: no haptic on presence changes,
/// automatic scene changes, incoming Varför entries, reconnects, scrolling
/// or tab changes.
public enum HapticEvent: String, CaseIterable, Sendable {
    /// Touch down on a scene tile.
    case tileDown
    /// Lamps confirmed the user's scene (only within 5 s, app frontmost).
    case confirmed
    case failed
    /// Tap while offline, with the `nej` motion.
    case refused
    /// Hold recognised at 0.38 s, sheet opens.
    case holdOpened
    /// Brightness fader, every 5 %.
    case faderStep
    /// Brightness 1/25/50/75 %, warmth stops, lamp-row detents.
    case faderDetent
    /// End stops 0 and 100 %.
    case faderEnd
    /// Colour fader entering a named colour.
    case hueBand
    /// Volume, every 5 points; volume handed to Lugn or taken back.
    case volumeStep
    /// Play, pause, source.
    case transport
    /// Scope chip, filter chip, radio choice.
    case choice
    /// Count correction tap.
    case countTap
    /// Sensor acknowledged the count.
    case countAcknowledged
    /// Count at its limit.
    case countLimit
    /// Wake time, each 5 minutes.
    case wakeStep
    /// Wake time, each full hour.
    case hourDetent
    /// Godnatt started. The last haptic of the day.
    case bedtimeStart
    /// Saved into a scene, pairing succeeded.
    case saved

    public var feedback: SensoryFeedback {
        switch self {
        case .tileDown: .impact(flexibility: .soft, intensity: 0.5)
        case .confirmed, .countAcknowledged: .impact(flexibility: .soft, intensity: 0.4)
        case .failed: .error
        case .refused: .warning
        case .holdOpened: .impact(weight: .medium)
        case .faderStep, .hueBand: .impact(flexibility: .soft, intensity: 0.35)
        case .faderDetent, .volumeStep, .choice, .wakeStep: .selection
        case .faderEnd, .countLimit: .impact(flexibility: .rigid, intensity: 0.7)
        case .hourDetent: .impact(flexibility: .rigid, intensity: 0.6)
        case .transport, .countTap: .impact(weight: .light)
        case .bedtimeStart: .impact(weight: .heavy, intensity: 0.6)
        case .saved: .success
        }
    }

    /// The direct UIKit generator for events fired many times a second from
    /// a gesture (faders). `prepare()` at touch down keeps the first tick on time.
    public var generator: FeedbackGenerator {
        switch self {
        case .faderStep, .hueBand: .impact(.soft, intensity: 0.35)
        case .faderEnd, .countLimit: .impact(.rigid, intensity: 0.7)
        case .hourDetent: .impact(.rigid, intensity: 0.6)
        case .tileDown: .impact(.soft, intensity: 0.5)
        case .confirmed, .countAcknowledged: .impact(.soft, intensity: 0.4)
        case .holdOpened: .impact(.medium, intensity: 1)
        case .transport, .countTap: .impact(.light, intensity: 1)
        case .bedtimeStart: .impact(.heavy, intensity: 0.6)
        case .faderDetent, .volumeStep, .choice, .wakeStep: .selection
        case .failed: .notification(.error)
        case .refused: .notification(.warning)
        case .saved: .notification(.success)
        }
    }
}

/// A UIKit generator description, kept as data so the map can be tested.
public enum FeedbackGenerator: Equatable, Sendable {
    public enum Impact: Equatable, Sendable { case light, medium, heavy, soft, rigid }
    public enum Notification: Equatable, Sendable { case success, warning, error }

    case impact(Impact, intensity: Double)
    case selection
    case notification(Notification)
}

/// Brief-era names (`Haptics.tileDown` …), backed by the map above.
public enum Haptics {
    public static let tileDown = HapticEvent.tileDown.feedback
    public static let confirmed = HapticEvent.confirmed.feedback
    public static let failed = HapticEvent.failed.feedback
    public static let refused = HapticEvent.refused.feedback
    public static let holdOpened = HapticEvent.holdOpened.feedback
    public static let faderStep = HapticEvent.faderStep.feedback
    public static let faderDetent = HapticEvent.faderDetent.feedback
    public static let faderEnd = HapticEvent.faderEnd.feedback
    public static let hourDetent = HapticEvent.hourDetent.feedback
    public static let choice = HapticEvent.choice.feedback
    public static let transport = HapticEvent.transport.feedback
    public static let bedtimeStart = HapticEvent.bedtimeStart.feedback
    public static let saved = HapticEvent.saved.feedback
}

#if canImport(UIKit)
/// Fires haptics directly from a gesture. Holds one generator per kind and
/// prepares them at touch down.
@MainActor
public final class HapticPlayer {
    private var soft = UIImpactFeedbackGenerator(style: .soft)
    private var rigid = UIImpactFeedbackGenerator(style: .rigid)
    private var selection = UISelectionFeedbackGenerator()
    private var other: [String: UIImpactFeedbackGenerator] = [:]
    private let notification = UINotificationFeedbackGenerator()

    public init() {}

    /// Call at touch down.
    public func prepare() {
        soft.prepare()
        rigid.prepare()
        selection.prepare()
    }

    public func play(_ event: HapticEvent) {
        switch event.generator {
        case let .impact(style, intensity):
            let generator: UIImpactFeedbackGenerator
            switch style {
            case .soft: generator = soft
            case .rigid: generator = rigid
            default:
                let key = "\(style)"
                if let existing = other[key] {
                    generator = existing
                } else {
                    let made = UIImpactFeedbackGenerator(style: style == .light ? .light : style == .medium ? .medium : .heavy)
                    other[key] = made
                    generator = made
                }
            }
            generator.impactOccurred(intensity: intensity)
            generator.prepare()
        case .selection:
            selection.selectionChanged()
            selection.prepare()
        case let .notification(kind):
            notification.notificationOccurred(kind == .success ? .success : kind == .warning ? .warning : .error)
        }
    }
}
#endif

// MARK: Foundation subset (screens not yet redesigned)

/// The foundation's small haptic set, mapped onto the design's events.
public enum LugnHaptic: Sendable, Hashable {
    case tap
    case selection
    case confirmed
    case failed

    var event: HapticEvent {
        switch self {
        case .tap: .transport
        case .selection: .choice
        case .confirmed: .confirmed
        case .failed: .failed
        }
    }
}

extension View {
    /// Plays `haptic(value)` whenever `value` changes; `nil` plays nothing.
    public func lugnHaptic<Value: Equatable>(trigger value: Value, _ haptic: @escaping (Value) -> LugnHaptic?) -> some View {
        sensoryFeedback(trigger: value) { _, new in haptic(new)?.event.feedback }
    }

    /// Plays one haptic every time `value` changes.
    public func lugnHaptic<Value: Equatable>(_ haptic: LugnHaptic, trigger value: Value) -> some View {
        sensoryFeedback(haptic.event.feedback, trigger: value)
    }

    /// Plays `event` every time `value` changes.
    public func haptic<Value: Equatable>(_ event: HapticEvent, trigger value: Value) -> some View {
        sensoryFeedback(event.feedback, trigger: value)
    }

    /// Plays `event(old, new)` when `value` changes; `nil` plays nothing.
    public func haptic<Value: Equatable>(trigger value: Value, _ event: @escaping (Value, Value) -> HapticEvent?) -> some View {
        sensoryFeedback(trigger: value) { old, new in event(old, new)?.feedback }
    }
}
