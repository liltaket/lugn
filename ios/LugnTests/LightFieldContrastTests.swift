import LugnDesign
import SwiftUI
import Testing

/// DESIGN.md section 4, "Contrast law", checked with computed WCAG ratios.
@Suite("Light field contrast law")
struct LightFieldContrastTests {
    static let looks: [(String, SceneLook)] = [
        ("Helt släckt", .allOff), ("Mysljus", .softLight), ("Vardagsljus", .everydayLight),
        ("Filmkväll", .movieLight), ("Fokus", .focusLight), ("Party", .party),
        ("Egen, mättad blå", .derived(from: [RGB(0x0030FF), RGB(0x00FFFF), RGB(0xFF00FF)])),
    ]

    /// Every state the field can be in: full, empty, unknown, offline (frozen).
    static func states(_ look: SceneLook) -> [FieldState] {
        [
            FieldState(look: look, level: 1),
            FieldState(look: look, level: FieldState.level(meanBrightness: 0.35)),
            FieldState(look: look, level: 1, dim: FieldState.dimEmpty),
            FieldState(look: look, level: 1, dim: FieldState.dimUnknown),
            FieldState(look: look, level: 1, dim: FieldState.dimOffline, frozen: true),
        ]
    }

    @Test("Dark: no field point exceeds the peak cap, so ink ≥ 6.2 : 1 and inkField2 ≥ 5.0 : 1", arguments: looks)
    func darkPeakCap(name: String, look: SceneLook) {
        let palette = LugnPalette.dark
        for state in Self.states(look) {
            for contrast in [false, true] {
                let colors = LightFieldModel.colors(state, scheme: .dark, increasedContrast: contrast)
                let peak = colors.map(\.luminance).max()!
                #expect(peak <= 0.10, "\(name): peak \(peak)")
                #expect(peak <= LightFieldModel.darkCap + 1e-9, "\(name): peak \(peak)")
                for c in colors {
                    #expect(palette.ink.contrast(with: c) >= 6.2, "\(name): ink on \(c) = \(palette.ink.contrast(with: c))")
                    #expect(palette.inkField2.contrast(with: c) >= 5.0, "\(name): inkField2 on \(c) = \(palette.inkField2.contrast(with: c))")
                }
            }
        }
    }

    @Test("Dark: the cap is where inkField2 reaches exactly 5.0 : 1")
    func capDerivation() {
        let cap = LightFieldModel.darkCap
        #expect(cap > 0.098 && cap < 0.099)
        #expect(abs(RGB.contrast(LugnPalette.dark.inkField2.luminance, cap) - 5.0) < 1e-9)
    }

    @Test("Dark: the pools actually light the field (the clamp is not a blackout)", arguments: looks.filter { $0.0 != "Helt släckt" })
    func darkIsLit(name: String, look: SceneLook) {
        let colors = LightFieldModel.colors(FieldState(look: look), scheme: .dark)
        #expect(colors.map(\.luminance).max()! > LugnPalette.dark.page.luminance * 3, "\(name)")
    }

    @Test("Dark: below the reading floor the field reads as page (< page + 0.022 from 33 %, < page + 0.0053 from 46 %)", arguments: looks)
    func darkFloor(name: String, look: SceneLook) {
        let page = LugnPalette.dark.page
        let colors = LightFieldModel.colors(FieldState(look: look), scheme: .dark)
        for x in stride(from: 0.0, through: 1.0, by: 0.05) {
            for y in stride(from: 0.33, through: 1.0, by: 0.01) {
                let l = LightFieldModel.sample(colors, x: x, y: y, page: page).luminance
                #expect(l < page.luminance + 0.022, "\(name) at \(x),\(y): \(l)")
                if y >= 0.46 { #expect(l < page.luminance + 0.0053, "\(name) at \(x),\(y): \(l)") }
            }
        }
    }

    @Test("Light: every field point stays at least 0.62, so ink ≥ 11 : 1 and inkField2 ≥ 4.5 : 1", arguments: looks)
    func lightFloorLuminance(name: String, look: SceneLook) {
        let palette = LugnPalette.light
        for state in Self.states(look) {
            let colors = LightFieldModel.colors(state, scheme: .light)
            for c in colors {
                #expect(c.luminance >= 0.62, "\(name): \(c) \(c.luminance)")
                #expect(palette.ink.contrast(with: c) >= 11, "\(name)")
                #expect(palette.inkField2.contrast(with: c) >= 4.5, "\(name)")
            }
        }
    }

    @Test("Increase Contrast halves the field strength")
    func increasedContrastHalves() {
        let state = FieldState(look: .softLight)
        let normal = LightFieldModel.strength(state, scheme: .dark, increasedContrast: false)
        let increased = LightFieldModel.strength(state, scheme: .dark, increasedContrast: true)
        #expect(abs(increased - normal / 2) < 1e-12)
        #expect(normal <= 0.5)
    }

    @Test("Frozen pools keep 15 % of their colour")
    func frozenDesaturates() {
        let orange = RGB(0xFF9A45)
        let frozen = orange.desaturated(to: 0.15)
        let grey = orange.desaturated(to: 0)
        #expect(abs(grey.r - grey.g) < 1e-12 && abs(grey.g - grey.b) < 1e-12)
        #expect(abs((frozen.r - grey.r) - 0.15 * (orange.r - grey.r)) < 1e-12)
    }

    /// Dark is the mobile design's graphite palette (#17181E page, #F4F4FA
    /// ink, #A9ADBE muted, lilac #C0B9FF accent); every text token stays
    /// above WCAG AA (4.5 : 1) with room to spare.
    @Test("Text tokens meet the ratios the design states")
    func tokenRatios() {
        let d = LugnPalette.dark, l = LugnPalette.light
        #expect(d.ink.contrast(with: d.page) >= 16.0)
        #expect(d.ink2.contrast(with: d.page) >= 7.9)
        #expect(d.ink3.contrast(with: d.page) >= 5.4)
        #expect(d.ink2.contrast(with: d.raised2) >= 6.4)
        #expect(d.mint.contrast(with: d.page) >= 9.7)
        #expect(d.mintInk.contrast(with: d.mint) >= 9.7)
        #expect(d.warn.contrast(with: d.raised) >= 11.0)
        #expect(d.bad.contrast(with: d.raised) >= 8.0)
        #expect(l.ink.contrast(with: l.page) >= 16.0)
        #expect(l.ink2.contrast(with: l.page) >= 7.2)
        #expect(l.ink3.contrast(with: l.page) >= 4.7)
        #expect(l.mint.contrast(with: l.page) >= 4.5)
        #expect(l.warn.contrast(with: l.raised) >= 6.5)
        #expect(l.bad.contrast(with: l.raised) >= 5.7)
        #expect(RGB(0xC9B8A8).contrast(with: d.page) >= 9.1)
    }

    @Test("Ink on every lit tile fill clears 4.5 : 1", arguments: looks.filter { $0.1.fills })
    func litInk(name: String, look: SceneLook) {
        for stop in look.fill {
            let rgb = stop.color.rgb
            #expect(look.litInk.contrast(with: rgb) >= 4.5, "\(name) on \(rgb): \(look.litInk.contrast(with: rgb))")
        }
    }

    @Test("The mesh is static and covers the screen", arguments: [false, true])
    func staticMesh(tall: Bool) {
        let points = LightFieldModel.points(tall: tall)
        #expect(points.count == LightFieldModel.columns * LightFieldModel.rows)
        #expect(points.first == SIMD2(0, 0))
        #expect(points.last == SIMD2(1, 1))
        #expect(LightFieldModel.points(tall: tall) == points)
    }
}

extension Color {
    /// sRGB components (test helper).
    var rgb: RGB {
        let resolved = resolve(in: EnvironmentValues())
        func enc(_ v: Float) -> Double {
            let c = Double(v)
            return c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1 / 2.4) - 0.055
        }
        return RGB(r: enc(resolved.linearRed), g: enc(resolved.linearGreen), b: enc(resolved.linearBlue))
    }
}
