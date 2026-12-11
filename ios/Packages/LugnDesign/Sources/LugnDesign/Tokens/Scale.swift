import SwiftUI

// v2 direction (ios/DESIGN-NOTES.md): an 8 pt grid, one radius scale with
// concentric nesting, five type sizes, two weights, one icon family.

/// Spacing on the 8 pt grid. The screen gutter is 20 (the one exception,
/// shared with the system's readable margins).
public enum Space {
    public static let x1: CGFloat = 8
    public static let x2: CGFloat = 16
    public static let x3: CGFloat = 24
    public static let x4: CGFloat = 32
    public static let x6: CGFloat = 48
    public static let gutter: CGFloat = 20
    /// Minimum hit area.
    public static let hit: CGFloat = 44
}

/// One radius scale, by what a shape is, so hierarchy shows in the
/// corners. Nested shapes are concentric: inner = outer − inset.
public enum Radius {
    /// Small parts inside a tile or page: day chips, quick levels, swatches.
    public static let small: CGFloat = 14
    /// One-row surfaces: device tiles, bars, rows, groups.
    public static let row: CGFloat = 20
    /// Tall tiles: a lamp's tiles, scene tiles, Jag's cards.
    public static let tile: CGFloat = 26
    /// Hero cards on a sky: Väckning, Dynamisk, last night.
    public static let hero: CGFloat = 32
    /// Sheets (system, 38 on this device class).
    public static let sheet: CGFloat = 38

    /// The concentric radius for a shape inset `inset` inside `outer`.
    public static func inner(_ outer: CGFloat, inset: CGFloat) -> CGFloat { max(outer - inset, 4) }
}

/// One icon family: SF Symbols, `.medium`, monochrome.
public enum Icon {
    /// Rows, chips, buttons.
    public static let small: CGFloat = 15
    /// Tiles, transport.
    public static let regular: CGFloat = 20
    /// The hero orb.
    public static let large: CGFloat = 28
}

extension LugnTextStyle {
    // MARK: The five sizes

    /// 40 / 44 headline: the one large line on a screen.
    public static let display = voice(40, line: 44, tracking: -0.8, relativeTo: .largeTitle, maxScale: 1.5)
    /// 28 / 32 SF tabular: readouts and the sheet title.
    public static let title = ui(28, line: 32, tracking: -0.6, weight: .semibold, relativeTo: .title, digits: true)
    /// 28 / 32 headline: sheet titles.
    public static let titleVoice = voice(28, line: 32, tracking: -0.4, relativeTo: .title, maxScale: 1.6)
    /// 20 / 25 semibold: section titles in a list of devices.
    public static let section = ui(20, line: 25, tracking: -0.45, weight: .semibold, relativeTo: .title3)
    /// 17 / 24: names, titles.
    public static let name = ui(17, line: 24, tracking: -0.3, weight: .semibold, relativeTo: .headline)
    /// 17 / 24 regular.
    public static let text = ui(17, line: 24, tracking: -0.3, relativeTo: .body)
    /// 15 / 20 tabular: chip values, row values.
    public static let value = ui(15, line: 20, tracking: -0.15, relativeTo: .subheadline, digits: true)
    /// 15 / 20 semibold.
    public static let valueStrong = ui(15, line: 20, tracking: -0.15, weight: .semibold, relativeTo: .subheadline, digits: true)
    /// 12 / 16: units, the smallest text.
    public static let unit = ui(12, line: 16, tracking: 0, relativeTo: .caption, digits: true)
}

extension Image {
    /// An SF Symbol in the app's one weight and rendering mode.
    public func lugnIcon(_ size: CGFloat = Icon.regular, weight: Font.Weight = .medium) -> some View {
        self.font(.system(size: size, weight: weight))
            .symbolRenderingMode(.monochrome)
            .imageScale(.medium)
    }
}
