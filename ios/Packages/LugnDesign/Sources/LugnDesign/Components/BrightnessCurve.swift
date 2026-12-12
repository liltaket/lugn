import Foundation

/// How a brightness control maps the finger to a lamp level. The eye sees
/// brightness roughly as a power of the level, so a linear bar spends almost
/// all of its travel on levels that look alike and hides the dim end in the
/// first few points. A quadratic curve gives 1–10 % about a third of the
/// travel. The far left is the floor (1 %): dragging never turns a lamp off,
/// only the power control does.
public struct BrightnessCurve: Sendable, Equatable {
    /// The lowest level a drag can reach, in percent.
    public var floor: Double
    /// The curve's exponent: position = level^(1/gamma).
    public var gamma: Double

    public init(floor: Double = 1, gamma: Double = 2) {
        self.floor = floor
        self.gamma = gamma
    }

    /// A lamp: 1–100 %, quadratic.
    public static let lamp = BrightnessCurve()

    /// The level, a whole percent in `floor...100`, for a position 0–1 along
    /// the bar.
    public func percent(at position: Double) -> Int {
        let p = min(max(position, 0), 1)
        let level = floor + (100 - floor) * pow(p, gamma)
        return Int(min(max(level.rounded(), floor), 100))
    }

    /// The position 0–1 that shows `percent`. Off (0) and the floor both sit
    /// at the far left.
    public func position(of percent: Double) -> Double {
        let level = min(max(percent, floor), 100)
        return pow((level - floor) / (100 - floor), 1 / gamma)
    }

    /// A level kept inside `floor...100`: what a drag, a chip or a step may
    /// send. Use the power control for off.
    public func clamped(_ percent: Double) -> Int {
        Int(min(max(percent.rounded(), floor), 100))
    }

    /// One whole percent up or down from `percent`, inside the range.
    public func step(_ percent: Double, by delta: Int) -> Int {
        clamped(percent.rounded() + Double(delta))
    }

    /// The levels a VoiceOver swipe walks through: fine at the dim end,
    /// where a few percent are a big change, coarse at the top.
    public static let stops: [Int] = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90, 100]

    /// The next stop above or below `percent`; off counts as below the floor.
    public func adjusted(_ percent: Double, up: Bool) -> Int {
        let stops = Self.stops.filter { Double($0) >= floor }
        if up {
            return stops.first { Double($0) > percent + 0.5 } ?? 100
        }
        return stops.last { Double($0) < percent - 0.5 } ?? clamped(floor)
    }
}

extension FaderSpec {
    /// A brightness bar on `BrightnessCurve.lamp`, in position units 0–100:
    /// a wall at 1 % and at 100 %, a detent at 25 % and 50 %.
    public static let lampCurve = FaderSpec(
        range: 0...100,
        detents: [0, BrightnessCurve.lamp.position(of: 25) * 100, BrightnessCurve.lamp.position(of: 50) * 100, 100],
        magnet: 1.5,
        step: nil
    )
}
