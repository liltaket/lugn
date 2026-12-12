import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// A light as the sky carries it at its horizon: the room's or one lamp's
/// (DESIGN.md section 4's light field, now drawn by `Sky`).
public struct FieldState: Equatable, Sendable {
    /// Three pools per appearance: bed lamp (low left), desk lamp (high
    /// right), wash (middle).
    public var pools: [RGB]
    public var poolsLight: [RGB]
    public var k: Double
    public var kLight: Double
    /// `0.35 + 0.65 × mean brightness of the lamps that are on`.
    public var level: Double
    /// 1 normally, 0.45 confirmed empty, 0.30 presence unknown, 0.55 offline.
    public var dim: Double
    /// Offline or stale: pools at 15 % saturation.
    public var frozen: Bool
    /// Helt släckt.
    public var still: Bool
    /// Full-screen moments: the reading floor starts lower.
    public var tall: Bool
    /// A failed command: return over 0.8 s instead of 1.2 s.
    public var reverting: Bool

    public init(look: SceneLook, level: Double = 1, dim: Double = 1, frozen: Bool = false, still: Bool = false, tall: Bool = false, reverting: Bool = false) {
        pools = look.pools
        poolsLight = look.poolsLight
        k = look.k
        kLight = look.kLight
        self.level = level
        self.dim = dim
        self.frozen = frozen
        self.still = still
        self.tall = tall
        self.reverting = reverting
    }

    public static func level(meanBrightness b: Double?) -> Double {
        0.35 + 0.65 * min(max(b ?? 0, 0), 1)
    }

    public static let dimEmpty = 0.45
    public static let dimUnknown = 0.30
    public static let dimOffline = 0.55

    /// Night with nothing on: the Helt släckt signature.
    public static let night = FieldState(look: .allOff, level: level(meanBrightness: 0), still: true)
}

/// The field's maths, kept pure so the contrast law can be tested with
/// computed ratios.
public enum LightFieldModel {
    public static let columns = 3
    public static let rows = 4

    /// Dark mode cap on any field point. DESIGN.md asks for at most 0.10 and
    /// for `inkField2` to stay at least 5.0 : 1 at the peak; with
    /// `inkField2` = #D3DADE the second rule is the tighter one, so the cap
    /// is the luminance where `inkField2` reaches exactly 5.0 : 1 (≈ 0.0985).
    public static let darkCap: Double = min(0.10, (LugnPalette.dark.inkField2.luminance + 0.05) / 5.0 - 0.05)
    /// Light mode floor on any field point.
    public static let lightFloor: Double = 0.62

    /// Mix weights per vertex (row-major, top row first): `a × 0.35`, `c × 0.50`, …
    static let weights: [(pool: Int, weight: Double)?] = [
        (0, 0.35), (2, 0.50), (1, 1.00),
        (0, 1.00), (2, 0.70), (1, 0.55),
        nil, nil, nil,
        nil, nil, nil,
    ]

    /// `t` in `page.mix(pool, t × w)`: `0.5 × k × level × dim`, capped at
    /// 0.5, halved with Increase Contrast.
    public static func strength(_ state: FieldState, scheme: ColorScheme, increasedContrast: Bool) -> Double {
        let k = scheme == .dark ? state.k : state.kLight
        var t = min(0.5, 0.5 * k * state.level * state.dim)
        if increasedContrast { t /= 2 }
        return t
    }

    /// The twelve mesh colours for an appearance, every one clamped by the
    /// contrast law.
    public static func colors(_ state: FieldState, scheme: ColorScheme, increasedContrast: Bool = false) -> [RGB] {
        let palette = LugnPalette.for(scheme)
        let page = palette.page
        var pools = scheme == .dark ? state.pools : state.poolsLight
        while pools.count < 3 { pools.append(pools.last ?? page) }
        if state.frozen { pools = pools.map { $0.desaturated(to: 0.15) } }
        let t = strength(state, scheme: scheme, increasedContrast: increasedContrast)
        return weights.map { entry in
            guard let entry else { return page }
            return clamp(page.mix(pools[entry.pool], t * entry.weight), page: page, scheme: scheme)
        }
    }

    /// The contrast law: in dark mode, mix toward `page` until the luminance
    /// is at most `darkCap`; in light mode until it is at least `lightFloor`.
    public static func clamp(_ color: RGB, page: RGB, scheme: ColorScheme) -> RGB {
        var c = color
        var guardCount = 0
        if scheme == .dark {
            while c.luminance > darkCap, guardCount < 48 {
                c = c.mix(page, 0.08)
                guardCount += 1
            }
        } else {
            while c.luminance < lightFloor, guardCount < 48 {
                c = c.mix(page, 0.08)
                guardCount += 1
            }
        }
        return c
    }

    /// Row y positions. The tall floor moves row 2 down.
    public static func rowY(tall: Bool) -> [Double] { tall ? [0, 0.26, 0.80, 1] : [0, 0.26, 0.60, 1] }

    /// Mesh points. The mesh is static: the field never moves on its own
    /// (docs/ios/APP.md, "nothing animates while nothing changes").
    public static func points(tall: Bool) -> [SIMD2<Float>] {
        let ys = rowY(tall: tall)
        var points: [SIMD2<Float>] = []
        for row in 0..<rows {
            for col in 0..<columns {
                points.append(SIMD2(Float(Double(col) / 2), Float(ys[row])))
            }
        }
        return points
    }

    /// The reading floor: `page` mixed over the field, by screen height.
    public static func floorStops(tall: Bool) -> [(location: Double, alpha: Double)] {
        tall
            ? [(0, 0), (0.52, 0), (0.76, 0.80), (0.92, 1), (1, 1)]
            : [(0, 0), (0.20, 0), (0.33, 0.62), (0.46, 0.90), (0.60, 1), (1, 1)]
    }

    static func floorAlpha(at y: Double, tall: Bool) -> Double {
        let stops = floorStops(tall: tall)
        for i in 1..<stops.count where y <= stops[i].location {
            let a = stops[i - 1], b = stops[i]
            return a.alpha + (b.alpha - a.alpha) * (y - a.location) / max(b.location - a.location, 0.0001)
        }
        return 1
    }

    /// An approximation of the rendered field at (x, y) in unit space:
    /// bilinear between the (undrifted) vertices, then the reading floor.
    /// `MeshGradient` interpolates more smoothly, never beyond its vertices.
    public static func sample(_ colors: [RGB], x: Double, y: Double, page: RGB, tall: Bool = false) -> RGB {
        let ys = rowY(tall: tall)
        var row = 0
        while row < rows - 2, y > ys[row + 1] { row += 1 }
        let ty = (y - ys[row]) / (ys[row + 1] - ys[row])
        let cx = min(max(x, 0), 1) * 2
        let col = min(1, Int(cx))
        let tx = cx - Double(col)
        func at(_ r: Int, _ c: Int) -> RGB { colors[r * columns + c] }
        let top = at(row, col).mix(at(row, col + 1), tx)
        let bottom = at(row + 1, col).mix(at(row + 1, col + 1), tx)
        let field = top.mix(bottom, min(max(ty, 0), 1))
        return field.mix(page, floorAlpha(at: y, tall: tall))
    }
}

/// A colour change in progress: eased per vertex in sRGB. Mixing two
/// clamped colours never exceeds the cap (luminance is convex in sRGB).
struct FieldTransition: Equatable {
    var from: [RGB] = []
    var to: [RGB] = []
    var start: Date = .distantPast
    var duration: Double = 0
    var isRunning = false

    mutating func settle(at colors: [RGB]) {
        from = colors
        to = colors
        isRunning = false
    }

    mutating func begin(from: [RGB], to: [RGB], duration: Double, at now: Date) {
        self.from = from
        self.to = to
        self.start = now
        self.duration = duration
        isRunning = true
    }

    mutating func finishIfDone(at now: Date) {
        if now.timeIntervalSince(start) >= duration { isRunning = false }
    }

    func current(at now: Date) -> [RGB]? {
        guard !to.isEmpty else { return nil }
        guard isRunning, from.count == to.count else { return to }
        let p = min(max(now.timeIntervalSince(start) / max(duration, 0.001), 0), 1)
        let eased = p < 0.5 ? 2 * p * p : 1 - pow(-2 * p + 2, 2) / 2
        return zip(from, to).map { $0.mix($1, eased) }
    }
}

/// `page` mixed over the field down the screen (DESIGN.md "reading floor").
struct ReadingFloor: View {
    let page: RGB
    let tall: Bool

    var body: some View {
        LinearGradient(
            stops: LightFieldModel.floorStops(tall: tall).map { .init(color: page.color(opacity: $0.alpha), location: $0.location) },
            startPoint: .top,
            endPoint: .bottom
        )
    }
}

/// Monochrome grain: hides OLED banding and makes the light read as light on
/// a wall. One 128 px tile, generated once.
struct Grain: View {
    var body: some View {
        #if canImport(UIKit)
        if let image = GrainTile.image {
            Rectangle().fill(ImagePaint(image: Image(uiImage: image), scale: 0.5))
        }
        #endif
    }
}

#if canImport(UIKit)
enum GrainTile {
    static let image: UIImage? = {
        let size = 128
        var bytes = [UInt8](repeating: 0, count: size * size)
        var seed: UInt64 = 0x9E37_79B9_7F4A_7C15
        for i in bytes.indices {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            bytes[i] = UInt8(truncatingIfNeeded: 96 + Int((seed >> 33) % 64))
        }
        guard let provider = CGDataProvider(data: Data(bytes) as CFData),
              let cg = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: size,
                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
                               provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { return nil }
        return UIImage(cgImage: cg)
    }()
}
#endif

