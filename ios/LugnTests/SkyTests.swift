import Foundation
@testable import Lugn
import LugnDesign
import SwiftUI
import Testing

/// The sky (docs/ios/APP.md, "Sky"): the phase from the clock, the light
/// mixed into it, the contrast law on every point, and the still fallback.
@Suite("Sky")
struct SkyTests {
    // MARK: Phase from the time

    static let boundaries: [(Int, SkyPhase)] = [
        (0, .night), (269, .night), (270, .dawn), (419, .dawn), (420, .morning), (599, .morning),
        (600, .day), (929, .day), (930, .dusk), (1109, .dusk), (1110, .evening), (1379, .evening),
        (1380, .night), (1439, .night),
    ]

    @Test("A minute of the day falls in the phase that started at or before it", arguments: boundaries)
    func phaseAtMinute(minute: Int, phase: SkyPhase) {
        #expect(SkyPhase.at(minute: minute) == phase)
    }

    @Test("Minutes wrap around midnight")
    func minutesWrap() {
        #expect(SkyPhase.at(minute: 1440 + 300) == .dawn)
        #expect(SkyPhase.at(minute: -60) == .night)
    }

    private static var stockholm: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Stockholm")!
        return calendar
    }

    private static func date(_ day: Int, _ hour: Int, _ minute: Int) -> Date {
        stockholm.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: minute))!
    }

    @Test("A date takes the phase of its local clock")
    func phaseAtDate() {
        #expect(SkyPhase.at(Self.date(9, 21, 30), calendar: Self.stockholm) == .evening)
        #expect(SkyPhase.at(Self.date(9, 6, 45), calendar: Self.stockholm) == .dawn)
        #expect(SkyPhase.at(Self.date(9, 12, 0), calendar: Self.stockholm) == .day)
    }

    @Test("The next change is the next phase start, across midnight too")
    func nextChange() {
        let calendar = Self.stockholm
        #expect(SkyPhase.nextChange(after: Self.date(9, 21, 30), calendar: calendar) == Self.date(9, 23, 0))
        #expect(SkyPhase.nextChange(after: Self.date(9, 23, 30), calendar: calendar) == Self.date(10, 4, 30))
        #expect(SkyPhase.nextChange(after: Self.date(9, 2, 0), calendar: calendar) == Self.date(9, 4, 30))
        // Exactly at a start, the next one is the following start.
        #expect(SkyPhase.nextChange(after: Self.date(9, 7, 0), calendar: calendar) == Self.date(9, 10, 0))
    }

    @Test("Stars: most at night, none in the day")
    func starsByPhase() {
        #expect(SkyPhase.night.stars > SkyPhase.evening.stars)
        #expect(SkyPhase.evening.stars > SkyPhase.dawn.stars)
        #expect(SkyPhase.dawn.stars > SkyPhase.dusk.stars)
        #expect(SkyPhase.dusk.stars > 0)
        #expect(SkyPhase.morning.stars == 0 && SkyPhase.day.stars == 0)
    }

    // MARK: The clock pin (Debug)

    @Test("-LugnSkyTime reads HH:MM and nothing else", arguments: [
        ("21:30", 1290 as Int?), ("7:05", 425), ("00:00", 0), ("23:59", 1439),
        ("24:00", nil), ("12:60", nil), ("12", nil), ("kväll", nil), ("", nil),
    ])
    func clockMinute(text: String, minute: Int?) {
        #expect(SkyClock.minute(text) == minute)
    }

    @Test("A held clock picks the phase; a bad value falls back to the date")
    func heldClock() throws {
        let defaults = try #require(UserDefaults(suiteName: "SkyTests.heldClock"))
        defer { defaults.removePersistentDomain(forName: "SkyTests.heldClock") }
        let noon = Self.date(9, 12, 0)
        defaults.set("06:00", forKey: SkyClock.key)
        #expect(SkyClock.phase(at: noon, defaults: defaults) == .dawn)
        defaults.set("not a time", forKey: SkyClock.key)
        #expect(SkyClock.phase(at: noon, defaults: defaults) == SkyPhase.at(noon))
    }

    // MARK: The light in the sky

    static let looks: [(String, SceneLook)] = [
        ("Helt släckt", .allOff), ("Mysljus", .softLight), ("Vardagsljus", .everydayLight),
        ("Filmkväll", .movieLight), ("Party", .party),
        ("Egen, mättad blå", .derived(from: [RGB(0x0030FF), RGB(0x00FFFF), RGB(0xFF00FF)])),
    ]

    /// Every light a sky can carry: rooms in each state, and lamp pages.
    static func lights() -> [FieldState] {
        looks.flatMap { _, look in
            [
                FieldState(look: look, level: 1),
                FieldState(look: look, level: FieldState.level(meanBrightness: 0.35)),
                FieldState(look: look, level: 1, dim: FieldState.dimEmpty),
                FieldState(look: look, level: 1, dim: FieldState.dimOffline, frozen: true),
            ]
        } + [
            .lamp(RGB(0xFFFFFF), level: 1),
            .lamp(RGB(0xFF8A3D), level: 1),
            .lamp([RGB(0xFFF1E0), RGB(0x2F5BFF)], level: 1),
        ]
    }

    static let shares = [SkyState.calm, 1, SkyState.lamp]

    @Test("Without light the sky is the phase alone, whatever the share", arguments: SkyPhase.allCases)
    func bareSky(phase: SkyPhase) {
        let bare = SkyModel.colors(SkyState(phase: phase), scheme: .dark)
        let unlit = SkyModel.colors(SkyState(phase: phase, light: .lamp(RGB(0xFF8A3D), level: 1), lightShare: 0), scheme: .dark)
        #expect(bare == unlit)
        #expect(SkyModel.lightStrength(SkyState(phase: phase, lightShare: 2), scheme: .dark, increasedContrast: false) == 0)
    }

    @Test("The brighter the lamp, the closer the horizon comes to its colour", arguments: SkyPhase.allCases)
    func horizonFollowsLevel(phase: SkyPhase) {
        let lamp = RGB(0xFF8A3D)
        // Low left at the horizon: pool 0 at full weight.
        func horizon(_ level: Double) -> RGB {
            SkyModel.colors(SkyState(phase: phase, light: .lamp(lamp, level: level), lightShare: SkyState.lamp), scheme: .dark)[2 * SkyModel.columns]
        }
        let warmth = [0.0, 0.5, 1.0].map { level in horizon(level).r - horizon(level).b }
        #expect(warmth[0] < warmth[1] && warmth[1] < warmth[2], "\(phase): \(warmth)")
    }

    @Test("The share scales the light: calm < room < a lamp's page, never past the cap")
    func shareScales() {
        let light = FieldState(look: .softLight)
        func strength(_ share: Double) -> Double {
            SkyModel.lightStrength(SkyState(phase: .evening, light: light, lightShare: share), scheme: .dark, increasedContrast: false)
        }
        let room = strength(1)
        #expect(room > 0)
        #expect(abs(strength(SkyState.calm) - SkyState.calm * room) < 1e-12)
        #expect(strength(SkyState.lamp) > room)
        #expect(strength(9) <= SkyModel.maxLight)
        #expect(strength(9) == strength(2))
        #expect(strength(-1) == 0)
    }

    @Test("Increase Contrast halves the light in the sky too")
    func increasedContrastHalves() {
        let state = SkyState(phase: .dusk, light: FieldState(look: .softLight))
        let normal = SkyModel.lightStrength(state, scheme: .dark, increasedContrast: false)
        let increased = SkyModel.lightStrength(state, scheme: .dark, increasedContrast: true)
        #expect(abs(increased - normal / 2) < 1e-12)
    }

    // MARK: Contrast law

    // The day skies reach the cap itself, where ink is 6.16 : 1 (the light
    // field's own test can ask 6.2 because its pools never get there).
    @Test("Dark: every sky point stays under the cap, so ink ≥ 6.1 : 1 and inkField2 ≥ 5.0 : 1", arguments: SkyPhase.allCases)
    func darkCap(phase: SkyPhase) {
        let palette = LugnPalette.dark
        let states = [SkyState(phase: phase)] + Self.lights().flatMap { light in Self.shares.map { SkyState(phase: phase, light: light, lightShare: $0) } }
        for state in states {
            for increased in [false, true] {
                for c in SkyModel.colors(state, scheme: .dark, increasedContrast: increased) {
                    #expect(c.luminance <= LightFieldModel.darkCap + 1e-9, "\(phase): \(c)")
                    #expect(palette.ink.contrast(with: c) >= 6.1)
                    #expect(palette.inkField2.contrast(with: c) >= 5.0)
                }
            }
        }
    }

    @Test("Light: every sky point stays at least 0.62, so ink ≥ 11 : 1 and inkField2 ≥ 4.5 : 1", arguments: SkyPhase.allCases)
    func lightFloor(phase: SkyPhase) {
        let palette = LugnPalette.light
        let states = [SkyState(phase: phase)] + Self.lights().flatMap { light in Self.shares.map { SkyState(phase: phase, light: light, lightShare: $0) } }
        for state in states {
            for c in SkyModel.colors(state, scheme: .light) {
                #expect(c.luminance >= LightFieldModel.lightFloor - 1e-9, "\(phase): \(c)")
                #expect(palette.ink.contrast(with: c) >= 11)
                #expect(palette.inkField2.contrast(with: c) >= 4.5)
            }
        }
    }

    @Test("The phases are different skies, and the light shows in them")
    func phasesDiffer() {
        let skies = SkyPhase.allCases.map { SkyModel.colors(SkyState(phase: $0), scheme: .dark) }
        #expect(Set(skies.map { $0.map(\.hex) }).count == SkyPhase.allCases.count)
        let lit = SkyModel.colors(SkyState(phase: .evening, light: FieldState(look: .softLight)), scheme: .dark)
        #expect(lit != skies[SkyPhase.allCases.firstIndex(of: .evening)!])
    }

    @Test("Stars: none in light mode or with Increase Contrast", arguments: SkyPhase.allCases)
    func starsOnlyWhenDark(phase: SkyPhase) {
        #expect(SkyModel.stars(phase, scheme: .light, increasedContrast: false) == 0)
        #expect(SkyModel.stars(phase, scheme: .dark, increasedContrast: true) == 0)
        #expect(SkyModel.stars(phase, scheme: .dark, increasedContrast: false) == phase.stars)
    }

    @Test("The star field is fixed and stays in the sky")
    func starField() {
        #expect(SkyModel.starField.count == 30)
        for star in SkyModel.starField {
            #expect((0...1).contains(star.x) && (0...1).contains(star.y))
            #expect(star.r >= 0.6 && star.r <= 1.4 && star.a > 0 && star.a < 1)
        }
    }

    // MARK: Motion

    @Test("Reduce Motion or Low Power Mode keeps the sky still", arguments: [(true, false), (false, true), (true, true)])
    func stillFallback(reduceMotion: Bool, lowPower: Bool) {
        #expect(SkyModel.motion(reduceMotion: reduceMotion, lowPower: lowPower) == .still)
        #expect(SkyModel.motion(reduceMotion: reduceMotion, lowPower: lowPower, reverting: true) == .still)
    }

    @Test("Otherwise the sky cross-fades; a failed command returns faster")
    func crossfade() {
        #expect(SkyModel.motion(reduceMotion: false, lowPower: false) == .crossfade(1.2))
        #expect(SkyModel.motion(reduceMotion: false, lowPower: false, reverting: true) == .crossfade(0.8))
    }

    // MARK: Card sky

    /// The card gradient at `t` (0 top, 1 bottom).
    private static func card(_ phase: SkyPhase, at t: Double) -> RGB {
        let stops = SkyCardModel.gradient(phase), locations = SkyCardModel.locations
        for i in 0..<(stops.count - 1) where t <= locations[i + 1] {
            return stops[i].mix(stops[i + 1], (t - locations[i]) / (locations[i + 1] - locations[i]))
        }
        return stops.last!
    }

    @Test("Card: white text at 80 % reads ≥ 4.5 : 1 in the upper half, even under a white glow", arguments: SkyPhase.allCases)
    func cardText(phase: SkyPhase) {
        let white = RGB(0xFFFFFF)
        let glow = SkyCardModel.glow([white], phase: phase).edge
        for t in stride(from: 0.0, through: 0.48, by: 0.04) {
            // The glow reaches the text at about a quarter of its edge.
            let background = Self.card(phase, at: t).mix(glow, 0.25)
            let text = background.mix(white, 0.8)
            #expect(text.contrast(with: background) >= 4.5, "\(phase) at \(t): \(text.contrast(with: background))")
        }
    }

    @Test("Card: the glow is the light deepened, never paler than it")
    func cardGlow() {
        for pool in [RGB(0xFFFFFF), RGB(0x8FF0C4), RGB(0xFF8A3D)] {
            let glow = SkyCardModel.glow([pool], phase: .evening)
            #expect(glow.core.luminance < pool.luminance)
        }
        let none = SkyCardModel.glow([], phase: .dusk)
        #expect(none.core == SkyPhase.dusk.stops.horizon)
    }

    @Test("Night card: the stage labels (ink2) read ≥ 4.5 : 1 down to its lit edge")
    func nightCardLabels() {
        for t in stride(from: 0.0, through: 1.0, by: 0.05) {
            #expect(LugnPalette.dark.ink2.contrast(with: Self.card(.night, at: t)) >= 4.5, "at \(t)")
        }
    }
}

/// The lamp page's sky and name.
@Suite("Lamp sky and name")
struct LampSkyTests {
    @Test("The level moves the sky in 5 % steps, within 0–1", arguments: [
        (0.37, 0.35), (0.38, 0.40), (0.0, 0.0), (1.0, 1.0), (-0.2, 0.0), (1.4, 1.0),
    ])
    @MainActor
    func quantised(level: Double, expected: Double) {
        #expect(abs(LampSky.quantised(level) - expected) < 1e-12)
    }

    @Test("A name splits between words where the longer line is shortest; one word stays whole", arguments: [
        ("Skrivbordslampa", "Skrivbordslampa"),
        ("Golv", "Golv"),
        ("Lampa vid sängen", "Lampa vid\nsängen"),
        ("Tak väst", "Tak\nväst"),
    ])
    func nameLines(name: String, lines: String) {
        #expect(LampName.lines(name) == lines)
        #expect(LampName.lineCount(name) == (lines.contains("\n") ? 2 : 1))
    }
}
