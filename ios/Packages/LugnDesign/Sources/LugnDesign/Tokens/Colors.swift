import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Raw token values for one appearance (DESIGN.md section 3). Pure numbers,
/// so the light field and the contrast tests can compute with them.
public struct LugnPalette: Sendable, Equatable {
    public var page: RGB
    public var raised: RGB
    public var raised2: RGB
    public var raised3: RGB
    public var ink: RGB
    public var ink2: RGB
    public var ink3: RGB
    public var inkField2: RGB
    public var mint: RGB
    public var mintInk: RGB
    public var warn: RGB
    public var bad: RGB
    /// Hairline colour and its opacity.
    public var lineBase: RGB
    public var lineAlpha: Double
    public var lineStrongAlpha: Double
    public var mintWash: Double
    public var warnWash: (RGB, Double)
    public var badWash: Double

    public static func == (a: LugnPalette, b: LugnPalette) -> Bool { a.page == b.page && a.ink == b.ink }

    /// Natt, as in the approved mobile design: a cool graphite page, soft
    /// raised fills, near-white ink and a lilac accent. The app is always dark.
    public static let dark = LugnPalette(
        page: RGB(0x17181E), raised: RGB(0x1F2027), raised2: RGB(0x282931), raised3: RGB(0x30313A),
        ink: RGB(0xF4F4FA), ink2: RGB(0xA9ADBE), ink3: RGB(0x8A8EA0), inkField2: RGB(0xD3DADE),
        mint: RGB(0xC0B9FF), mintInk: RGB(0x17181E), warn: RGB(0xF2D38C), bad: RGB(0xFF9D94),
        lineBase: RGB(0x4A4C5C), lineAlpha: 0.62, lineStrongAlpha: 0.95,
        mintWash: 0.16, warnWash: (RGB(0xF2D38C), 0.12), badWash: 0.12
    )

    /// Dimma: north-window daylight, deliberately not cream.
    public static let light = LugnPalette(
        page: RGB(0xEDF1F0), raised: RGB(0xF8FAF9), raised2: RGB(0xFFFFFF), raised3: RGB(0xE3E9E7),
        ink: RGB(0x0C1613), ink2: RGB(0x43514C), ink3: RGB(0x5F6C67), inkField2: RGB(0x43514C),
        mint: RGB(0x0B7A55), mintInk: RGB(0xFFFFFF), warn: RGB(0x7A5200), bad: RGB(0xB3362B),
        lineBase: RGB(0x0C1613), lineAlpha: 0.09, lineStrongAlpha: 0.18,
        mintWash: 0.10, warnWash: (RGB(0xC48C14), 0.14), badWash: 0.09
    )

    public static func `for`(_ scheme: ColorScheme) -> LugnPalette { scheme == .dark ? .dark : .light }
}

/// Colour tokens. Every token resolves per appearance (dark / light).
///
/// Ember is the tint; lit controls take the room's light colour. Mint is the
/// brand mark (the app icon) and the "Lugn did this" dot. Warn and bad are
/// for state, never decoration.
public enum LugnColor {
    public static let page = dynamic(\.page)
    public static let raised = dynamic(\.raised)
    public static let raised2 = dynamic(\.raised2)
    public static let raised3 = dynamic(\.raised3)
    public static let ink = dynamic(\.ink)
    public static let ink2 = dynamic(\.ink2)
    public static let ink3 = dynamic(\.ink3)
    /// Secondary text on the light field. `ink2`/`ink3` never sit on the field.
    public static let inkField2 = dynamic(\.inkField2)
    public static let mint = dynamic(\.mint)
    /// The app's tint: tab selection, switches, text buttons. The warm ember
    /// of Mysljus, so system controls read as the same light as the room.
    /// Lit room controls take the room's own colour instead.
    public static let ember = dynamic(dark: RGB(0xC0B9FF).color, light: RGB(0x5342C6).color)
    /// Text on an ember fill.
    public static let emberInk = dynamic(dark: RGB(0x17181E).color, light: Color.white)
    /// The lilac accent of the mobile design (selected tab, links, Manuellt).
    public static let lilac = RGB(0xC0B9FF).color
    /// The accent's wash: behind the selected tab and a selected scene.
    public static let tint = RGB(0x3A335E).color
    /// Soft fills: lamp discs that are off, segmented tracks, secondary buttons.
    public static let soft = RGB(0x282931).color
    public static let mintInk = dynamic(\.mintInk)
    public static let warn = dynamic(\.warn)
    public static let bad = dynamic(\.bad)
    public static let line = dynamic { $0.lineBase.color(opacity: $0.lineAlpha) }
    public static let lineStrong = dynamic { $0.lineBase.color(opacity: $0.lineStrongAlpha) }
    public static let mintWash = dynamic { $0.mint.color(opacity: $0.mintWash) }
    public static let warnWash = dynamic { $0.warnWash.0.color(opacity: $0.warnWash.1) }
    public static let badWash = dynamic { $0.bad.color(opacity: $0.badWash) }
    /// `ink` at 9 %: presence chip, round buttons, notice icon circle.
    public static let inkWash = dynamic { $0.ink.color(opacity: 0.09) }
    /// Nattbläck: text from the start of Godnatt until morning (10.4 : 1 on page).
    public static let nightInk = RGB(0xC9B8A8).color

    // Foundation names, kept for screens the design pass has not reached yet.
    public static let raisedStrong = raised2
    public static let inkMuted = ink2
    public static let inkSubtle = ink3
    public static let accent = mint
    public static let accentInk = mintInk
    public static let good = mint
    public static let focus = Color(hex: 0xB8F5D9)

    /// Settings-row icon hues from the web panel (`data-hue`).
    public enum Hue {
        public static let mint = Color(red: 143 / 255, green: 240 / 255, blue: 196 / 255)
        public static let violet = Color(red: 190 / 255, green: 165 / 255, blue: 255 / 255)
        public static let blue = Color(red: 130 / 255, green: 185 / 255, blue: 255 / 255)
        public static let amber = Color(red: 242 / 255, green: 200 / 255, blue: 120 / 255)
        public static let green = Color(red: 150 / 255, green: 225 / 255, blue: 140 / 255)
        public static let slate = Color(red: 175 / 255, green: 190 / 255, blue: 205 / 255)
    }

    private static func dynamic(_ key: KeyPath<LugnPalette, RGB>) -> Color {
        dynamic(dark: LugnPalette.dark[keyPath: key].color, light: LugnPalette.light[keyPath: key].color)
    }

    private static func dynamic(_ make: (LugnPalette) -> Color) -> Color {
        dynamic(dark: make(.dark), light: make(.light))
    }

    private static func dynamic(dark darkColor: Color, light lightColor: Color) -> Color {
        #if canImport(UIKit)
        let dark = UIColor(darkColor)
        let light = UIColor(lightColor)
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .light ? light : dark })
        #else
        return darkColor
        #endif
    }
}

/// Semantic tone for state colouring.
public enum LugnTone: Sendable, Hashable {
    case neutral, accent, good, warn, bad

    public var color: Color {
        switch self {
        case .neutral: LugnColor.ink2
        case .accent: LugnColor.mint
        case .good: LugnColor.mint
        case .warn: LugnColor.warn
        case .bad: LugnColor.bad
        }
    }
}

extension Color {
    /// sRGB colour from a 0xRRGGBB literal.
    public init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}
