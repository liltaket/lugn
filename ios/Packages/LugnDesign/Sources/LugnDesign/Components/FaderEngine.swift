import Foundation

/// How a fader feels: detents that grab, soft ticks, walls at the ends.
public struct FaderSpec: Sendable, Equatable {
    public var range: ClosedRange<Double>
    /// Values that hold the finger inside `magnet`.
    public var detents: [Double]
    /// Snap zone, ± units.
    public var magnet: Double
    /// Soft tick spacing in units; `nil` for none.
    public var step: Double?
    /// The haptic for a soft tick.
    public var stepEvent: HapticEvent
    /// The haptic for a detent that is not a range end.
    public var detentEvent: HapticEvent
    /// Above this speed (percent of the range per second) detents do not grab.
    public var releaseSpeed: Double
    /// Above this speed soft ticks are muted.
    public var quietSpeed: Double

    public init(range: ClosedRange<Double>, detents: [Double], magnet: Double, step: Double?, stepEvent: HapticEvent = .faderStep, detentEvent: HapticEvent = .faderDetent, releaseSpeed: Double = 220, quietSpeed: Double = 160) {
        self.range = range
        self.detents = detents
        self.magnet = magnet
        self.step = step
        self.stepEvent = stepEvent
        self.detentEvent = detentEvent
        self.releaseSpeed = releaseSpeed
        self.quietSpeed = quietSpeed
    }

    public var span: Double { range.upperBound - range.lowerBound }

    // MARK: Presets (IMPLEMENTATION-BRIEF.md section 5)

    /// 0–100 %, detents 0, 1, 25, 50, 75, 100, ticks every 5 %.
    public static let brightness = FaderSpec(range: 0...100, detents: [0, 1, 25, 50, 75, 100], magnet: 2.5, step: 5)
    /// 2000–6500 K, stops at 2200, 2700, 4000, 6500.
    public static let warmth = FaderSpec(range: 2000...6500, detents: [2200, 2700, 4000, 6500], magnet: 135, step: nil)
    /// Hue 0–1, a soft tick entering each of the eight named hues.
    public static let hue = FaderSpec(range: 0...1, detents: [], magnet: 0, step: 0.125, stepEvent: .hueBand)
    /// A lamp row: 0, 25, 50, 75, 100, rigid at the ends.
    public static let lampRow = FaderSpec(range: 0...100, detents: [0, 25, 50, 75, 100], magnet: 3, step: nil)
    /// Volume 0–100, a selection tick every 5.
    public static let volume = FaderSpec(range: 0...100, detents: Array(stride(from: 0.0, through: 100, by: 5)), magnet: 1.2, step: nil, detentEvent: .volumeStep)
}

/// The fader's per-sample logic, pure and clock-free (IMPLEMENTATION-BRIEF.md
/// section 5, steps 1–7). The view feeds it the finger's raw value and time;
/// it returns the value to show and the haptic to play, if any.
public struct FaderEngine: Sendable, Equatable {
    public let spec: FaderSpec
    public private(set) var value: Double
    private var lastDetent: Double?
    private var lastStepIndex: Int?
    private var lastRaw: Double?
    private var lastTime: TimeInterval?
    /// Units per second over the last sample, as a percentage of the range.
    public private(set) var speed: Double = 0

    public init(spec: FaderSpec, value: Double) {
        self.spec = spec
        self.value = min(max(value, spec.range.lowerBound), spec.range.upperBound)
    }

    /// Touch down at `raw`. Primes detent/tick memory without a haptic, so a
    /// press on a detent does not click.
    public mutating func begin(raw: Double, at time: TimeInterval) {
        let clamped = clamp(raw)
        lastRaw = clamped
        lastTime = time
        speed = 0
        lastDetent = detent(near: clamped)
        lastStepIndex = stepIndex(clamped)
    }

    /// One drag sample. Returns the haptic for this sample.
    @discardableResult
    public mutating func drag(raw unclamped: Double, at time: TimeInterval) -> HapticEvent? {
        let raw = clamp(unclamped)
        if let lastRaw, let lastTime, time > lastTime {
            speed = abs(raw - lastRaw) / spec.span * 100 / (time - lastTime)
        }
        lastRaw = raw
        lastTime = time

        var d = detent(near: raw)
        value = (d != nil && speed < spec.releaseSpeed) ? d! : raw
        // A wall is felt at the wall: an end that did not grab the value
        // (fast finger) only counts once the finger reaches it.
        if let end = d, isEnd(end), value != end { d = nil }

        var event: HapticEvent?
        if let d, d != lastDetent {
            event = isEnd(d) ? .faderEnd : spec.detentEvent
        } else if d == nil, let index = stepIndex(value), index != lastStepIndex, speed < spec.quietSpeed {
            event = spec.stepEvent
        }
        lastDetent = d
        lastStepIndex = stepIndex(value)
        return event
    }

    /// Release: the value to settle on (a detent inside the magnet), animated
    /// with `reglage` by the view.
    public mutating func end() -> Double {
        if let d = detent(near: value) { value = d }
        lastRaw = nil
        lastTime = nil
        return value
    }

    /// Programmatic change (VoiceOver, state from the server).
    public mutating func set(_ newValue: Double) {
        value = clamp(newValue)
    }

    private func isEnd(_ v: Double) -> Bool { v == spec.range.lowerBound || v == spec.range.upperBound }

    private func clamp(_ v: Double) -> Double { min(max(v, spec.range.lowerBound), spec.range.upperBound) }

    private func detent(near v: Double) -> Double? {
        guard spec.magnet > 0 else { return nil }
        return spec.detents.filter { abs($0 - v) <= spec.magnet }.min { abs($0 - v) < abs($1 - v) }
    }

    private func stepIndex(_ v: Double) -> Int? {
        guard let step = spec.step else { return nil }
        // Hue bands are entered (floor); brightness ticks sit on the step (round).
        return spec.stepEvent == .hueBand ? min(Int((v - spec.range.lowerBound) / step), Int(spec.span / step) - 1) : Int(((v - spec.range.lowerBound) / step).rounded())
    }

    /// Rubber band past the ends: the visual stretch in points for an
    /// overshoot of `overshoot` points on a track of `dimension` points.
    public static func rubberBand(_ overshoot: Double, dimension: Double, coefficient: Double = 0.55) -> Double {
        guard overshoot != 0, dimension > 0 else { return 0 }
        let sign: Double = overshoot < 0 ? -1 : 1
        let x = abs(overshoot)
        return sign * (1 - 1 / (x * coefficient / dimension + 1)) * dimension
    }
}

/// At most one command per `interval` while dragging, always one on release
/// (DESIGN.md section 11).
public struct SendThrottle: Sendable, Equatable {
    public var interval: TimeInterval
    private var lastSent: TimeInterval?
    private var lastValue: Double?

    public init(interval: TimeInterval = 0.12) { self.interval = interval }

    /// Whether to send `value` now, mid-drag.
    public mutating func shouldSend(_ value: Double, at time: TimeInterval) -> Bool {
        if lastValue == value { return false }
        if let lastSent, time - lastSent < interval { return false }
        lastSent = time
        lastValue = value
        return true
    }

    /// Release: send unless the value already went out.
    public mutating func shouldSendFinal(_ value: Double) -> Bool {
        defer { reset() }
        return lastValue != value
    }

    public mutating func reset() {
        lastSent = nil
        lastValue = nil
    }
}
