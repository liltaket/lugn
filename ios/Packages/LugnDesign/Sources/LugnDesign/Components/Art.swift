import SwiftUI

// Pictures and gauges: the cover of what is playing and a job's progress.
// Both are drawn once per value; nothing here animates on its own.

// MARK: Cover art

/// The cover of what is playing. The real picture when there is one; else a
/// still cover drawn from the album's name, so each album keeps its own
/// colours and no two look alike.
public struct CoverArt: View {
    private let seed: String
    private let image: Image?
    private let size: CGFloat
    private let dimmed: Bool

    /// - Parameters:
    ///   - seed: what the cover is of (album, else title). Empty draws the
    ///     quiet "nothing playing" cover.
    ///   - dimmed: paused or stopped.
    public init(seed: String, image: Image? = nil, size: CGFloat = 52, dimmed: Bool = false) {
        self.seed = seed
        self.image = image
        self.size = size
        self.dimmed = dimmed
    }

    @Environment(\.colorScheme) private var scheme

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
        ZStack {
            if let image {
                image.resizable().scaledToFill()
            } else if seed.isEmpty {
                LugnPalette.for(scheme).raised3.color
                Image(systemName: "music.note").lugnIcon(size * 0.36)
                    .foregroundStyle(LugnPalette.for(scheme).ink3.color)
            } else {
                let colours = CoverArt.colours(seed)
                MeshGradient(width: 3, height: 3, points: CoverArt.points(seed), colors: colours.map(\.color))
            }
        }
        .frame(width: size, height: size)
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.white.opacity(scheme == .dark ? 0.10 : 0), lineWidth: 1) }
        .saturation(dimmed ? 0.55 : 1)
        .opacity(dimmed ? 0.8 : 1)
        .accessibilityHidden(true)
    }

    /// The cover's main colour, for a tint beside it.
    nonisolated public static func tint(_ seed: String) -> RGB { colours(seed)[4] }

    // MARK: Drawing from a name

    /// FNV-1a, so a name gives the same cover on every launch (`hashValue`
    /// is seeded per process).
    nonisolated static func hash(_ text: String) -> UInt64 {
        var h: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in text.utf8 {
            h ^= UInt64(byte)
            h &*= 0x0000_0100_0000_01B3
        }
        return h
    }

    nonisolated private static func unit(_ h: UInt64, _ shift: UInt64) -> Double { Double((h >> shift) & 0xFF) / 255 }

    /// Nine colours around two hues the name picks: a deep corner, a bright
    /// one and the steps between.
    nonisolated static func colours(_ seed: String) -> [RGB] {
        let h = hash(seed)
        let hueA = unit(h, 0)
        // The second hue sits 40–140° away: related, never the same.
        let hueB = (hueA + 0.11 + 0.28 * unit(h, 8)).truncatingRemainder(dividingBy: 1)
        let deep = RGB(hue: hueA, saturation: 0.55 + 0.25 * unit(h, 16), brightness: 0.30)
        let mid = RGB(hue: hueA, saturation: 0.50 + 0.20 * unit(h, 24), brightness: 0.62)
        let bright = RGB(hue: hueB, saturation: 0.38 + 0.22 * unit(h, 32), brightness: 0.92)
        let other = RGB(hue: hueB, saturation: 0.55, brightness: 0.55)
        return [
            deep, deep.mix(mid, 0.5), other,
            deep.mix(mid, 0.7), mid, mid.mix(bright, 0.6),
            other.mix(deep, 0.4), mid.mix(bright, 0.5), bright,
        ]
    }

    /// The mesh, with its middle point moved by the name.
    nonisolated static func points(_ seed: String) -> [SIMD2<Float>] {
        let h = hash(seed)
        let cx = Float(0.32 + 0.36 * unit(h, 40))
        let cy = Float(0.32 + 0.36 * unit(h, 48))
        return [
            [0, 0], [0.5, 0], [1, 0],
            [0, 0.5], [cx, cy], [1, 0.5],
            [0, 1], [0.5, 1], [1, 1],
        ]
    }
}

extension RGB {
    /// From hue, saturation and brightness, each 0–1.
    public init(hue: Double, saturation: Double, brightness: Double) {
        let h = (hue - floor(hue)) * 6
        let c = brightness * saturation
        let x = c * (1 - abs(h.truncatingRemainder(dividingBy: 2) - 1))
        let m = brightness - c
        let (r, g, b): (Double, Double, Double) = switch Int(h) {
        case 0: (c, x, 0)
        case 1: (x, c, 0)
        case 2: (0, c, x)
        case 3: (0, x, c)
        case 4: (x, 0, c)
        default: (c, 0, x)
        }
        self.init(r: r + m, g: g + m, b: b + m)
    }
}

// MARK: Progress ring

/// How far a job has come, as a ring: an optional glyph or number inside.
public struct ProgressRing<Centre: View>: View {
    private let fraction: Double
    private let colour: Color
    private let size: CGFloat
    private let lineWidth: CGFloat
    private let centre: Centre

    /// - Parameter fraction: 0–1.
    public init(fraction: Double, colour: Color, size: CGFloat = 44, lineWidth: CGFloat = 4, @ViewBuilder centre: () -> Centre) {
        self.fraction = fraction
        self.colour = colour
        self.size = size
        self.lineWidth = lineWidth
        self.centre = centre()
    }

    public var body: some View {
        ZStack {
            Circle().stroke(LugnColor.inkWash, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(colour, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
            centre
        }
        .padding(lineWidth / 2)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
