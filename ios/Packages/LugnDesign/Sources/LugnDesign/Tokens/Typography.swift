import SwiftUI
import CoreText
#if canImport(UIKit)
import UIKit
#endif

/// Type. One compact grotesk for everything, as in the approved mobile
/// design: Familjen Grotesk (the web panel's typeface), the variable TTF
/// registered through `UIAppFonts`, weight set on its `wght` axis. SF Pro
/// stands in where the font is not registered (package tests).
public enum LugnType {
    /// The PostScript name of the bundled variable font's default instance.
    public static let familyPostScriptName = "FamiljenGrotesk-Regular"

    /// Whether the bundled Familjen Grotesk is available (registered by the app).
    public static var hasFamilyFont: Bool {
        #if canImport(UIKit)
        UIFont(name: familyPostScriptName, size: 12) != nil
        #else
        false
        #endif
    }
}

/// One text style: font plus the absolute line height and tracking from the
/// scale. Apply with `.lugnStyle(_:)`.
public struct LugnTextStyle: Sendable {
    public var size: CGFloat
    public var lineHeight: CGFloat
    public var tracking: CGFloat
    public var weight: Font.Weight
    public var voiceWeight: CGFloat?
    public var relativeTo: Font.TextStyle
    public var maxScale: CGFloat
    public var monospacedDigits: Bool

    public var isVoice: Bool { voiceWeight != nil }

    public static func voice(_ size: CGFloat, line: CGFloat, tracking: CGFloat, weight: CGFloat = 400, relativeTo: Font.TextStyle = .largeTitle, maxScale: CGFloat = 1.6) -> LugnTextStyle {
        LugnTextStyle(size: size, lineHeight: line, tracking: tracking, weight: .regular, voiceWeight: weight, relativeTo: relativeTo, maxScale: maxScale, monospacedDigits: false)
    }

    public static func ui(_ size: CGFloat, line: CGFloat, tracking: CGFloat, weight: Font.Weight = .regular, relativeTo: Font.TextStyle, digits: Bool = false) -> LugnTextStyle {
        LugnTextStyle(size: size, lineHeight: line, tracking: tracking, weight: weight, voiceWeight: nil, relativeTo: relativeTo, maxScale: 3.2, monospacedDigits: digits)
    }

    public func weight(_ weight: Font.Weight) -> LugnTextStyle {
        var copy = self
        copy.weight = weight
        return copy
    }

    // MARK: Voice (headlines: Familjen Grotesk, heavier and tighter)

    public static let voiceTime = voice(92, line: 96, tracking: -3.5, weight: 300)
    public static let voiceMoment = voice(44, line: 48, tracking: -1.0)
    public static let voiceHero = voice(38, line: 42, tracking: -0.75)
    public static let voiceState = voice(34, line: 38, tracking: -0.6)
    public static let voiceTitle = voice(32, line: 36, tracking: -0.5, weight: 500, relativeTo: .title)
    public static let voiceSheet = voice(26, line: 30, tracking: -0.4, weight: 500, relativeTo: .title2)
    public static let voiceLine = voice(19, line: 25, tracking: -0.15, relativeTo: .body, maxScale: 2.2)
    public static let voiceNote = voice(16, line: 22, tracking: -0.05, relativeTo: .callout, maxScale: 2.2)

    // MARK: Controls (SF Pro)

    public static let readout = ui(30, line: 34, tracking: -0.9, weight: .medium, relativeTo: .title, digits: true)
    public static let instrument = ui(21, line: 25, tracking: -0.5, weight: .medium, relativeTo: .title3, digits: true)
    public static let tileName = ui(17, line: 21, tracking: -0.35, weight: .semibold, relativeTo: .headline)
    public static let body = ui(17, line: 22, tracking: -0.3, relativeTo: .body)
    public static let rowTitle = ui(16, line: 21, tracking: -0.25, weight: .medium, relativeTo: .callout)
    public static let label = ui(15, line: 20, tracking: -0.15, relativeTo: .subheadline)
    public static let status = ui(13, line: 18, tracking: 0, relativeTo: .footnote, digits: true)
    public static let caption = ui(12, line: 16, tracking: 0, relativeTo: .caption)
    public static let tab = ui(10, line: 12, tracking: 0.1, weight: .medium, relativeTo: .caption2)
}

#if canImport(UIKit)
extension LugnTextStyle {
    /// The scaled `UIFont` (Dynamic Type applied), for line-height maths.
    public func uiFont(compatibleWith traits: UITraitCollection? = nil) -> UIFont {
        let metrics = UIFontMetrics(forTextStyle: relativeTo.uiTextStyle)
        let base = Self.familjen(size: size, weight: familyWeight)
            ?? UIFont.systemFont(ofSize: size, weight: isVoice ? .semibold : weight.uiWeight)
        return metrics.scaledFont(for: base, maximumPointSize: size * maxScale, compatibleWith: traits)
    }

    /// The `wght` axis value: headlines at 560 (the design's scene name),
    /// controls by their SF weight.
    var familyWeight: CGFloat {
        if isVoice { return 560 }
        switch weight {
        case .ultraLight, .thin, .light, .regular: return 450
        case .medium: return 520
        case .semibold: return 600
        default: return 680
        }
    }

    /// Familjen Grotesk with `wght` set through `kCTFontVariationAttribute`.
    static func familjen(size: CGFloat, weight: CGFloat) -> UIFont? {
        guard let regular = UIFont(name: LugnType.familyPostScriptName, size: size) else { return nil }
        let axes: [NSNumber: NSNumber] = [
            0x7767_6874: NSNumber(value: Double(min(max(weight, 400), 700))), // 'wght'
        ]
        let key = UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String)
        let descriptor = regular.fontDescriptor.addingAttributes([key: axes])
        return UIFont(descriptor: descriptor, size: size)
    }
}

extension Font.TextStyle {
    var uiTextStyle: UIFont.TextStyle {
        switch self {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .body: .body
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        default: .body
        }
    }
}

extension Font.Weight {
    var uiWeight: UIFont.Weight {
        switch self {
        case .ultraLight: .ultraLight
        case .thin: .thin
        case .light: .light
        case .medium: .medium
        case .semibold: .semibold
        case .bold: .bold
        case .heavy: .heavy
        case .black: .black
        default: .regular
        }
    }
}
#endif

/// Applies a `LugnTextStyle`: font, Dynamic Type scaling, tracking and the
/// absolute line height (the font's default leading is not used).
struct LugnStyleModifier: ViewModifier {
    let style: LugnTextStyle
    @Environment(\.dynamicTypeSize) private var dynamicType

    func body(content: Content) -> some View {
        #if canImport(UIKit)
        let font = LugnFontCache.font(style, dynamicType)
        let scale = font.pointSize / style.size
        var swiftFont = Font(font)
        if style.monospacedDigits { swiftFont = swiftFont.monospacedDigit() }
        return content
            .font(swiftFont)
            .tracking(style.tracking * scale)
            .lineHeight(.exact(points: (style.lineHeight * scale).rounded()))
        #else
        return content.font(.system(size: style.size, weight: style.weight)).tracking(style.tracking)
        #endif
    }
}

#if canImport(UIKit)
/// Scaled fonts are built once per style and Dynamic Type size.
enum LugnFontCache {
    private struct Key: Hashable {
        var size: CGFloat
        var weight: CGFloat
        var voice: Bool
        var text: String
        var category: String
    }

    nonisolated(unsafe) private static var fonts: [Key: UIFont] = [:]
    private static let lock = NSLock()

    static func font(_ style: LugnTextStyle, _ dynamicType: DynamicTypeSize) -> UIFont {
        let category = UIContentSizeCategory(dynamicType)
        let key = Key(size: style.size, weight: style.voiceWeight ?? style.weight.uiWeight.rawValue, voice: style.isVoice, text: "\(style.relativeTo)", category: category.rawValue)
        lock.lock()
        defer { lock.unlock() }
        if let font = fonts[key] { return font }
        let font = style.uiFont(compatibleWith: UITraitCollection(preferredContentSizeCategory: category))
        fonts[key] = font
        return font
    }
}
#endif

#if canImport(UIKit)
extension UIContentSizeCategory {
    init(_ size: DynamicTypeSize) {
        switch size {
        case .xSmall: self = .extraSmall
        case .small: self = .small
        case .medium: self = .medium
        case .large: self = .large
        case .xLarge: self = .extraLarge
        case .xxLarge: self = .extraExtraLarge
        case .xxxLarge: self = .extraExtraExtraLarge
        case .accessibility1: self = .accessibilityMedium
        case .accessibility2: self = .accessibilityLarge
        case .accessibility3: self = .accessibilityExtraLarge
        case .accessibility4: self = .accessibilityExtraExtraLarge
        case .accessibility5: self = .accessibilityExtraExtraExtraLarge
        @unknown default: self = .large
        }
    }
}
#endif

extension View {
    /// Font, tracking and line height from the Lugn type scale.
    public func lugnStyle(_ style: LugnTextStyle) -> some View {
        modifier(LugnStyleModifier(style: style))
    }
}

/// Foundation type names, kept for screens the design pass has not reached.
public enum LugnFont {
    public static let hero = Font.system(.largeTitle, weight: .semibold)
    public static let title = Font.system(.title2, weight: .semibold)
    public static let heading = Font.system(.headline, weight: .semibold)
    public static let metric = Font.system(.title, design: .default, weight: .medium).monospacedDigit()
    public static let body = Font.system(.body)
    public static let label = Font.system(.subheadline, weight: .medium)
    public static let caption = Font.system(.caption)
    public static let eyebrow = Font.system(.footnote, weight: .medium)
}
