import Foundation
import SwiftUI

/// An sRGB triple kept as numbers so the light field and the contrast rules
/// can do maths on it. Components are 0…1, gamma-encoded sRGB.
public struct RGB: Equatable, Hashable, Sendable, CustomStringConvertible {
    public var r: Double
    public var g: Double
    public var b: Double

    /// From a `0xRRGGBB` literal.
    public init(_ hex: UInt32) {
        r = Double((hex >> 16) & 0xFF) / 255
        g = Double((hex >> 8) & 0xFF) / 255
        b = Double(hex & 0xFF) / 255
    }

    public init(r: Double, g: Double, b: Double) {
        self.r = r
        self.g = g
        self.b = b
    }

    public var color: Color { Color(.sRGB, red: r, green: g, blue: b) }

    public func color(opacity: Double) -> Color { Color(.sRGB, red: r, green: g, blue: b, opacity: opacity) }

    /// Linear interpolation in sRGB, `t` 0 → self, 1 → other.
    public func mix(_ other: RGB, _ t: Double) -> RGB {
        RGB(r: r + (other.r - r) * t, g: g + (other.g - g) * t, b: b + (other.b - b) * t)
    }

    /// `self` drawn at `alpha` over `base` (straight alpha, sRGB).
    public func over(_ base: RGB, alpha: Double) -> RGB { base.mix(self, alpha) }

    /// WCAG 2 relative luminance.
    public var luminance: Double {
        func lin(_ c: Double) -> Double { c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    /// WCAG 2 contrast ratio, 1…21.
    public func contrast(with other: RGB) -> Double {
        Self.contrast(luminance, other.luminance)
    }

    public static func contrast(_ a: Double, _ b: Double) -> Double {
        let (hi, lo) = a > b ? (a, b) : (b, a)
        return (hi + 0.05) / (lo + 0.05)
    }

    /// Keeps `saturation` of the colour's chroma (0 = its own grey).
    public func desaturated(to saturation: Double) -> RGB {
        let grey = 0.2126 * r + 0.7152 * g + 0.0722 * b
        let g0 = RGB(r: grey, g: grey, b: grey)
        return g0.mix(self, saturation)
    }

    public func scaled(_ factor: Double) -> RGB {
        RGB(r: r * factor, g: g * factor, b: b * factor)
    }

    /// Euclidean distance in sRGB.
    public func distance(to other: RGB) -> Double {
        sqrt(pow(r - other.r, 2) + pow(g - other.g, 2) + pow(b - other.b, 2))
    }

    public var hex: UInt32 {
        func c(_ v: Double) -> UInt32 { UInt32((min(max(v, 0), 1) * 255).rounded()) }
        return c(r) << 16 | c(g) << 8 | c(b)
    }

    public var description: String { String(format: "#%06X", hex) }

    /// Hue 0…1 at full saturation and value (HSV), for the colour fader.
    public static func hue(_ h: Double, saturation: Double = 1, value: Double = 1) -> RGB {
        let h6 = (h - floor(h)) * 6
        let i = Int(h6) % 6
        let f = h6 - floor(h6)
        let p = value * (1 - saturation)
        let q = value * (1 - saturation * f)
        let t = value * (1 - saturation * (1 - f))
        switch i {
        case 0: return RGB(r: value, g: t, b: p)
        case 1: return RGB(r: q, g: value, b: p)
        case 2: return RGB(r: p, g: value, b: t)
        case 3: return RGB(r: p, g: q, b: value)
        case 4: return RGB(r: t, g: p, b: value)
        default: return RGB(r: value, g: p, b: q)
        }
    }

    /// HSV hue 0…1 of this colour (0 for greys).
    public var hue: Double {
        let maxC = max(r, g, b), minC = min(r, g, b)
        let d = maxC - minC
        guard d > 0.0001 else { return 0 }
        var h: Double
        if maxC == r { h = (g - b) / d } else if maxC == g { h = 2 + (b - r) / d } else { h = 4 + (r - g) / d }
        h /= 6
        return h < 0 ? h + 1 : h
    }

    /// `[r, g, b]` 0…255 for `lighting.set`.
    public var bytes: [Int] {
        [r, g, b].map { Int((min(max($0, 0), 1) * 255).rounded()) }
    }

    public init(bytes: [Int]) {
        let v = bytes.count == 3 ? bytes : [0, 0, 0]
        self.init(r: Double(v[0]) / 255, g: Double(v[1]) / 255, b: Double(v[2]) / 255)
    }
}

/// The UI-tuned kelvin ramp (DESIGN.md section 3), linear in sRGB between stops.
public enum KelvinRamp {
    public static let stops: [(kelvin: Double, rgb: RGB)] = [
        (2000, RGB(0xFF8C3A)),
        (2200, RGB(0xFFA24F)),
        (2700, RGB(0xFFBE7D)),
        (4000, RGB(0xFFE9CF)),
        (5000, RGB(0xF7F3EE)),
        (6500, RGB(0xDFE9FF)),
    ]

    public static let range: ClosedRange<Double> = 2000...6500

    public static func color(_ kelvin: Double) -> RGB {
        let k = min(max(kelvin, range.lowerBound), range.upperBound)
        for index in 1..<stops.count where k <= stops[index].kelvin {
            let a = stops[index - 1], b = stops[index]
            return a.rgb.mix(b.rgb, (k - a.kelvin) / (b.kelvin - a.kelvin))
        }
        return stops[stops.count - 1].rgb
    }

    /// Swedish name for a temperature, nearest of the design's named stops.
    public enum Name: Sendable, Equatable { case glod, varmt, neutralt, svalt, dagsljus }

    public static func name(_ kelvin: Double) -> Name {
        let named: [(Double, Name)] = [(2000, .glod), (2200, .glod), (2700, .varmt), (3000, .varmt), (4000, .neutralt), (5000, .svalt), (6500, .dagsljus)]
        return named.min { abs($0.0 - kelvin) < abs($1.0 - kelvin) }!.1
    }
}

/// The colour fader's eight named hues (prototype `HUES`, top to bottom reversed
/// so that 0 is the bottom of the track).
public enum HueRamp {
    /// Bottom → top of the track.
    public static let stops: [RGB] = [
        RGB(0xFF5AA8), RGB(0xC267FF), RGB(0x6A7DFF), RGB(0x3CC4FF),
        RGB(0x6FE39A), RGB(0xFFD84D), RGB(0xFF9F43), RGB(0xFF5A6E),
    ]

    /// Index of the named hue at fader position 0…1 (eight equal bands).
    public static func band(_ position: Double) -> Int {
        min(stops.count - 1, max(0, Int(position * Double(stops.count))))
    }

    /// Smooth colour along the track (what the light becomes).
    public static func color(_ position: Double) -> RGB {
        let p = min(max(position, 0), 1) * Double(stops.count - 1)
        let i = min(stops.count - 2, Int(p))
        return stops[i].mix(stops[i + 1], p - Double(i))
    }
}
