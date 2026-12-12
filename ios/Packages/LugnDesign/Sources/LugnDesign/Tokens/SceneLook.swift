import SwiftUI

/// A scene's light signature (DESIGN.md section 3): the pools it puts in the
/// light field, its lit tile fill, the ink on that fill and its ember.
public struct SceneLook: Sendable, Equatable {
    /// Bed lamp, desk lamp, wash (dark appearance).
    public var pools: [RGB]
    public var poolsLight: [RGB]
    /// Field strength.
    public var k: Double
    public var kLight: Double
    /// Lit tile fill stops. Empty: the tile never fills (Helt släckt).
    public var fill: [Gradient.Stop]
    /// Direction of the fill in CSS degrees (0 = up, 90 = right).
    public var fillAngle: Double
    /// Light-appearance fill override (Fokus lit is white).
    public var fillLight: [Gradient.Stop]?
    public var litInk: RGB
    public var ember: RGB
    public var emberLight: RGB
    /// The pictogram, when the scene has a known meaning.
    public var pictogram: Pictogram?

    public init(pools: [RGB], poolsLight: [RGB], k: Double, kLight: Double, fill: [Gradient.Stop], fillAngle: Double = 165, fillLight: [Gradient.Stop]? = nil, litInk: RGB, ember: RGB, emberLight: RGB, pictogram: Pictogram?) {
        self.pools = pools
        self.poolsLight = poolsLight
        self.k = k
        self.kLight = kLight
        self.fill = fill
        self.fillAngle = fillAngle
        self.fillLight = fillLight
        self.litInk = litInk
        self.ember = ember
        self.emberLight = emberLight
        self.pictogram = pictogram
    }

    public var fills: Bool { !fill.isEmpty }

    public func ember(_ scheme: ColorScheme) -> RGB { scheme == .dark ? ember : emberLight }
    public func pools(_ scheme: ColorScheme) -> [RGB] { scheme == .dark ? pools : poolsLight }
    public func k(_ scheme: ColorScheme) -> Double { scheme == .dark ? k : kLight }

    /// Unit points for a CSS `linear-gradient(<angle>deg, …)` on a box.
    public var fillPoints: (start: UnitPoint, end: UnitPoint) {
        let radians = fillAngle * .pi / 180
        let dx = sin(radians) / 2, dy = -cos(radians) / 2
        return (UnitPoint(x: 0.5 - dx, y: 0.5 - dy), UnitPoint(x: 0.5 + dx, y: 0.5 + dy))
    }

    private static func stops(_ pairs: (UInt32, Double)...) -> [Gradient.Stop] {
        pairs.map { Gradient.Stop(color: RGB($0.0).color, location: $0.1) }
    }

    // MARK: The six known scenes

    public static let allOff = SceneLook(
        pools: [RGB(0x16263A), RGB(0x0E1A2A), RGB(0x0A121C)],
        poolsLight: [RGB(0xC9D6DE), RGB(0xD6DFE4), RGB(0xDFE6E8)],
        k: 0.55, kLight: 0.50, fill: [],
        litInk: RGB(0xECF0F2), ember: RGB(0xAAB5BE), emberLight: RGB(0x43514C), pictogram: .power
    )
    public static let softLight = SceneLook(
        pools: [RGB(0xFF9A45), RGB(0xFFB066), RGB(0xC85F2A)],
        poolsLight: [RGB(0xFFC48A), RGB(0xFFD3A6), RGB(0xFFE1C2)],
        k: 0.90, kLight: 0.95, fill: stops((0xFFB873, 0), (0xF0934A, 1)),
        litInk: RGB(0x2B1505), ember: RGB(0xFFA95C), emberLight: RGB(0xB85A12), pictogram: .moon
    )
    public static let everydayLight = SceneLook(
        pools: [RGB(0xFFC07C), RGB(0xFFD29C), RGB(0xF0A45C)],
        poolsLight: [RGB(0xFFD9AE), RGB(0xFFE6C8), RGB(0xFFF0DC)],
        k: 0.80, kLight: 0.90, fill: stops((0xFFE0B8, 0), (0xFFC88C, 1)),
        litInk: RGB(0x2A1A08), ember: RGB(0xFFCF9A), emberLight: RGB(0xA86A14), pictogram: .sun
    )
    public static let movieLight = SceneLook(
        pools: [RGB(0xC9542A), RGB(0x3F5BF0), RGB(0x7A2F22)],
        poolsLight: [RGB(0xF2B89C), RGB(0xB9C6FF), RGB(0xF3D6C8)],
        // CSS stops 0 %, 52 %, 135 % along 150°: rescaled to 0…1 with the
        // colour at 100 % interpolated, so the visible part is identical.
        k: 0.80, kLight: 0.80, fill: [
            .init(color: RGB(0xA94A22).color, location: 0),
            .init(color: RGB(0x7A3224).color, location: 0.52),
            .init(color: RGB(0x7A3224).mix(RGB(0x2B3F9E), 0.48 / 0.83).color, location: 1),
        ], fillAngle: 150,
        litInk: RGB(0xFFF3EA), ember: RGB(0xE8743C), emberLight: RGB(0xA8421A), pictogram: .film
    )
    public static let focusLight = SceneLook(
        pools: [RGB(0xF6ECDC), RGB(0xDFE9F4), RGB(0xFFF3DF)],
        poolsLight: [RGB(0xFFFFFF), RGB(0xD6E4F5), RGB(0xFFF1D6)],
        k: 0.76, kLight: 1.00, fill: stops((0xFFFAF2, 0), (0xECEFEE, 1)),
        fillLight: stops((0xFFFFFF, 0), (0xFFFFFF, 1)),
        litInk: RGB(0x14181A), ember: RGB(0xF3EDE2), emberLight: RGB(0x4D5A56), pictogram: .deskLamp
    )
    public static let party = SceneLook(
        pools: [RGB(0xFF3F9A), RGB(0x3CC4FF), RGB(0x7A4CFF)],
        poolsLight: [RGB(0xFFB3D8), RGB(0xB3E6FF), RGB(0xD2C2FF)],
        // 0 %, 55 %, 120 % along 135°, rescaled like Filmkväll.
        k: 0.95, kLight: 0.90, fill: [
            .init(color: RGB(0xD81F84).color, location: 0),
            .init(color: RGB(0x7438EA).color, location: 0.55),
            .init(color: RGB(0x7438EA).mix(RGB(0x1487C9), 0.45 / 0.65).color, location: 1),
        ], fillAngle: 135,
        litInk: RGB(0xFFFFFF), ember: RGB(0xFF6FB5), emberLight: RGB(0xB8257A), pictogram: .discoBall
    )

    /// Looks by scene id (`docs/api/fixtures/state.json`), then by pictogram
    /// when the id is not one of the six (the Party id is not fixed).
    public static func known(id: String, icon: Pictogram?) -> SceneLook? {
        switch id {
        case "scene.all_off": return .allOff
        case "scene.soft_light": return .softLight
        case "scene.everyday_light": return .everydayLight
        case "scene.movie_light": return .movieLight
        case "scene.focus_light": return .focusLight
        case "scene.party": return .party
        default: break
        }
        switch icon {
        case .power?: return .allOff
        case .moon?: return .softLight
        case .sun?: return .everydayLight
        case .film?: return .movieLight
        case .deskLamp?: return .focusLight
        case .discoBall?: return .party
        // These take their light from the lamps.
        case .sparkles?, .music?, .sleep?, nil: return nil
        }
    }

    /// A user scene's signature from its lamps (DESIGN.md section 3): the three
    /// most different lamp colours become the pools, the brightest the fill,
    /// and the ink is `#14181A` or `#FFFFFF`, whichever clears 4.5 : 1.
    public static func derived(from lampColours: [RGB]) -> SceneLook {
        let colours = lampColours.isEmpty ? [KelvinRamp.color(2700)] : lampColours
        var pools: [RGB] = [colours.max { $0.luminance < $1.luminance }!]
        while pools.count < 3 {
            let next = colours.max { a, b in distance(a, to: pools) < distance(b, to: pools) }!
            pools.append(next)
        }
        let fillTop = pools[0]
        let fillBottom = fillTop.mix(RGB(0x000000), 0.08)
        let dark = RGB(0x14181A), white = RGB(0xFFFFFF)
        let ink = fillBottom.contrast(with: dark) >= 4.5 ? dark : white
        let lightPools = pools.map { $0.mix(RGB(0xFFFFFF), 0.55) }
        return SceneLook(
            pools: pools, poolsLight: lightPools, k: 0.8, kLight: 0.85,
            fill: [.init(color: fillTop.color, location: 0), .init(color: fillBottom.color, location: 1)],
            litInk: ink, ember: fillTop, emberLight: fillTop.mix(RGB(0x000000), 0.45), pictogram: nil
        )
    }

    private static func distance(_ c: RGB, to set: [RGB]) -> Double {
        set.map { d in pow(c.r - d.r, 2) + pow(c.g - d.g, 2) + pow(c.b - d.b, 2) }.min() ?? 0
    }

    /// Gradient for the lit tile in an appearance.
    public func fillGradient(_ scheme: ColorScheme) -> LinearGradient {
        let points = fillPoints
        let stops = scheme == .light ? (fillLight ?? fill) : fill
        return LinearGradient(stops: stops, startPoint: points.start, endPoint: points.end)
    }
}
