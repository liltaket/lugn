import Foundation
import SwiftUI

// The sky: one atmosphere the app's screens share (docs/ios/APP.md, "Sky").
// The time of day picks the sky; the room's light glows at its horizon.
// Everything here is pure maths, so the phases, the mixing and the
// contrast law are tested with numbers.

// MARK: Phase

/// The time of day as a sky. Fixed clock bands, the same every day of the
/// year: the app has no position to work out a real sunrise from.
public enum SkyPhase: String, CaseIterable, Sendable, Hashable {
    /// 23:00–04:30: near black indigo, the most stars.
    case night
    /// 04:30–07:00: indigo warming to plum at the horizon, the last stars.
    case dawn
    /// 07:00–10:00: blue over a peach haze.
    case morning
    /// 10:00–15:30: deep steel blue.
    case day
    /// 15:30–18:30: indigo over plum and a low ember.
    case dusk
    /// 18:30–23:00: blue-black over mulberry, the first stars.
    case evening

    /// Where each phase starts, in minutes after midnight, in day order.
    public static let starts: [(minute: Int, phase: SkyPhase)] = [
        (270, .dawn), (420, .morning), (600, .day), (930, .dusk), (1110, .evening), (1380, .night),
    ]

    /// The phase at `date` in the calendar's time zone.
    public static func at(_ date: Date, calendar: Calendar = .current) -> SkyPhase {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return at(minute: (parts.hour ?? 0) * 60 + (parts.minute ?? 0))
    }

    /// The phase at a minute of the day (0–1439).
    public static func at(minute: Int) -> SkyPhase {
        let m = ((minute % 1440) + 1440) % 1440
        // Before the first start it is still the night that began yesterday.
        return starts.last { $0.minute <= m }?.phase ?? .night
    }

    /// When the sky next changes after `date`: the next phase start.
    public static func nextChange(after date: Date, calendar: Calendar = .current) -> Date {
        let day = calendar.startOfDay(for: date)
        for offset in 0...1 {
            guard let base = calendar.date(byAdding: .day, value: offset, to: day) else { continue }
            for start in starts {
                if let at = calendar.date(byAdding: .minute, value: start.minute, to: base), at > date { return at }
            }
        }
        return date.addingTimeInterval(3600)
    }

    /// How many stars show, 0–1.
    public var stars: Double {
        switch self {
        case .night: 1
        case .evening: 0.6
        case .dawn: 0.4
        case .dusk: 0.15
        case .morning, .day: 0
        }
    }

    /// Zenith, middle and horizon (dark appearance), before the contrast
    /// law. Deep on purpose: the same family as Väckning's sunrise.
    public var stops: (zenith: RGB, mid: RGB, horizon: RGB) {
        switch self {
        case .night: (RGB(0x05081A), RGB(0x0C1230), RGB(0x1C1B42))
        case .dawn: (RGB(0x0B1030), RGB(0x282357), RGB(0x6E3459))
        case .morning: (RGB(0x0E1D3B), RGB(0x22436C), RGB(0x7C5866))
        case .day: (RGB(0x0C2341), RGB(0x1B4369), RGB(0x3F6C88))
        case .dusk: (RGB(0x0F1535), RGB(0x392853), RGB(0x8C4A47))
        case .evening: (RGB(0x080C22), RGB(0x1B1A41), RGB(0x46274F))
        }
    }
}

// MARK: State

/// What a sky shows: the phase, and the light that tints its horizon (the
/// room's, a lamp's, or none).
public struct SkyState: Equatable, Sendable {
    public var phase: SkyPhase
    /// The light at the horizon; `nil` for a bare sky (Jag).
    public var light: FieldState?
    /// How much of the light reaches the sky, 0–2: 1 for the room (Hem),
    /// `calm` for lists, `lamp` for one lamp's page, where the light is the
    /// subject.
    public var lightShare: Double

    public static let calm = 0.55
    public static let lamp = 1.6
    /// First run: the sky reaches further down the screen.
    public var tall: Bool

    public init(phase: SkyPhase, light: FieldState? = nil, lightShare: Double = 1, tall: Bool = false) {
        self.phase = phase
        self.light = light
        self.lightShare = lightShare
        self.tall = tall
    }

    /// The same sky with another phase or share.
    public func with(phase: SkyPhase? = nil, lightShare: Double? = nil) -> SkyState {
        var copy = self
        if let phase { copy.phase = phase }
        if let lightShare { copy.lightShare = lightShare }
        return copy
    }

    /// A bare sky, without any light at the horizon.
    public var bare: SkyState {
        var copy = self
        copy.light = nil
        return copy
    }
}

extension FieldState {
    /// One lamp as the light at a sky's horizon: its colour in all three
    /// pools, as strong as its level (0–1 along the lamp's curve), stronger
    /// than a room so the page reads as that lamp's.
    public static func lamp(_ colour: RGB, level: Double) -> FieldState {
        lamp([colour], level: level)
    }

    /// A lamp with zones (front and rear): the first low left, the second
    /// right, the two mixed between them. One colour fills all three.
    public static func lamp(_ colours: [RGB], level: Double) -> FieldState {
        let first = colours.first ?? RGB(0xFFB46A)
        let second = colours.count > 1 ? colours[1] : first.mix(RGB(0xFFFFFF), 0.12)
        let middle = colours.count > 1 ? first.mix(second, 0.5) : first.mix(RGB(0x000000), 0.18)
        let pools = [first, second, middle]
        let colour = first
        let look = SceneLook(
            pools: pools, poolsLight: pools.map { $0.mix(RGB(0xFFFFFF), 0.55) }, k: 1.0, kLight: 0.9,
            fill: [], litInk: RGB(0x14181A), ember: colour, emberLight: colour.mix(RGB(0x000000), 0.45), pictogram: nil
        )
        return FieldState(look: look, level: FieldState.level(meanBrightness: level))
    }
}

/// How a sky follows a change.
public enum SkyMotion: Equatable, Sendable {
    /// The colours cross-fade over this many seconds (at most 20 frames a
    /// second, only while visible).
    case crossfade(Double)
    /// The new sky is drawn at once.
    case still
}

// MARK: Model

/// The sky's maths: a 3 × 4 mesh like the light field it replaced, every
/// point held to the field's contrast law, so text reads on any of it.
public enum SkyModel {
    public static let columns = 3
    public static let rows = 4

    /// Share of the light per vertex (row-major, top row first): a little
    /// at the zenith, most at the horizon. Bed lamp (pool 0) low left, desk
    /// lamp (pool 1) right, wash (pool 2) in the middle.
    static let lightWeights: [(pool: Int, weight: Double)?] = [
        (0, 0.10), (2, 0.14), (1, 0.18),
        (0, 0.45), (2, 0.38), (1, 0.55),
        (0, 1.00), (2, 0.80), (1, 1.00),
        nil, nil, nil,
    ]

    /// The horizon is a little brighter on one side, where the light is low.
    static let horizonSpread: [Double] = [0.82, 1.0, 0.9]

    /// Row y positions on the screen. Tall (first run) reaches further.
    public static func rowY(tall: Bool) -> [Double] { tall ? [0, 0.20, 0.48, 0.86] : [0, 0.13, 0.28, 0.60] }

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

    /// The phase's three stops in an appearance, before the light. Light
    /// mode is the same sky seen through Dimma: mostly the page.
    public static func stops(_ phase: SkyPhase, scheme: ColorScheme) -> [RGB] {
        let s = phase.stops
        let dark = [s.zenith, s.mid, s.horizon]
        guard scheme == .light else { return dark }
        let page = LugnPalette.light.page
        return [page.mix(s.zenith, 0.10), page.mix(s.mid, 0.16), page.mix(s.horizon, 0.22)]
    }

    /// How strongly the light tints the sky: the field's own strength
    /// (`0.5 × k × level × dim`, at most 0.5, halved with Increase
    /// Contrast) times the sky's share, never past `maxLight`.
    public static func lightStrength(_ state: SkyState, scheme: ColorScheme, increasedContrast: Bool) -> Double {
        guard let light = state.light else { return 0 }
        let share = min(max(state.lightShare, 0), 2)
        return min(maxLight, LightFieldModel.strength(light, scheme: scheme, increasedContrast: increasedContrast) * share)
    }

    /// The most the light can take of the sky: some of the phase always
    /// shows, even behind a lamp at full.
    public static let maxLight = 0.8

    /// The twelve mesh colours, each clamped by the contrast law.
    public static func colors(_ state: SkyState, scheme: ColorScheme, increasedContrast: Bool = false) -> [RGB] {
        let palette = LugnPalette.for(scheme)
        let page = palette.page
        let stops = stops(state.phase, scheme: scheme)
        var pools: [RGB] = []
        if let light = state.light {
            pools = scheme == .dark ? light.pools : light.poolsLight
            while pools.count < 3 { pools.append(pools.last ?? page) }
            if light.frozen { pools = pools.map { $0.desaturated(to: 0.15) } }
        }
        let t = lightStrength(state, scheme: scheme, increasedContrast: increasedContrast)
        var colors: [RGB] = []
        for row in 0..<rows {
            for col in 0..<columns {
                guard row < 3 else {
                    colors.append(page)
                    continue
                }
                var base = stops[row]
                if row == 2 { base = page.mix(base, horizonSpread[col]) }
                if increasedContrast { base = page.mix(base, 0.6) }
                if !pools.isEmpty, let entry = lightWeights[row * columns + col] {
                    base = base.mix(pools[entry.pool], t * entry.weight)
                }
                colors.append(LightFieldModel.clamp(base, page: page, scheme: scheme))
            }
        }
        return colors
    }

    /// The reading floor (page over the sky, down the screen): the light
    /// field's, so content below a third of the screen sits on page.
    public static func floorStops(tall: Bool) -> [(location: Double, alpha: Double)] {
        LightFieldModel.floorStops(tall: tall)
    }

    /// The sky at (x, y) in unit space: bilinear between the vertices, then
    /// the reading floor. The rendered mesh is smoother, never beyond them.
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
        let sky = top.mix(bottom, min(max(ty, 0), 1))
        return sky.mix(page, LightFieldModel.floorAlpha(at: y, tall: tall))
    }

    /// Star strength for a phase in an appearance: none in light mode or
    /// with Increase Contrast (they would read as specks of dirt).
    public static func stars(_ phase: SkyPhase, scheme: ColorScheme, increasedContrast: Bool) -> Double {
        scheme == .dark && !increasedContrast ? phase.stars : 0
    }

    /// How the sky follows a change: a short cross-fade, or nothing at all
    /// with Reduce Motion or in Low Power Mode (the sky stays static).
    public static func motion(reduceMotion: Bool, lowPower: Bool, reverting: Bool = false) -> SkyMotion {
        if reduceMotion || lowPower { return .still }
        return .crossfade(reverting ? 0.8 : 1.2)
    }

    /// The stars, as unit positions in the top of the sky: x, y (0–1 of the
    /// sky's height), radius in points, brightness. Fixed, so a sky looks the
    /// same on every launch.
    public static let starField: [(x: Double, y: Double, r: Double, a: Double)] = {
        var seed: UInt64 = 0x51_7C_C1_B7_27_22_0A_95
        func next() -> Double {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return Double((seed >> 33) % 10_000) / 10_000
        }
        return (0..<30).map { _ in
            let x = next(), y = next(), size = next(), alpha = next()
            // Most stars are faint pinpricks; a few are brighter.
            return (x, pow(y, 1.35), 0.6 + 0.8 * size * size * size, 0.22 + 0.6 * alpha * alpha)
        }
    }()
}

// MARK: Card sky

/// The richer sky a hero card carries (Väckning's sunrise, Hem's
/// Dynamisk, Jag's last night): the phase brighter than a backdrop, and the
/// light as a low glow in one corner. White text sits in its dark upper
/// half; the glow stays below it.
public enum SkyCardModel {
    /// Top-to-bottom stops for a phase: a card is the backdrop's sky lifted
    /// a step, so it reads as richer than the screen it stands on.
    public static func gradient(_ phase: SkyPhase) -> [RGB] {
        let s = phase.stops
        return [s.zenith.mix(s.mid, 0.55), s.mid.mix(s.horizon, 0.25), s.mid.mix(s.horizon, 0.75), s.horizon.mix(RGB(0xFFFFFF), 0.10)]
    }

    /// Where the stops sit: the top half stays dark for white text.
    public static let locations: [Double] = [0, 0.48, 0.80, 1]

    /// The glow's colours, from the light's pools (a lit lamp is strong,
    /// a dark room leaves only the sky's own horizon). Both are deepened
    /// and laid over the sky, not screened: a pale pool screened onto a
    /// purple horizon turns milky grey instead of glowing.
    public static func glow(_ pools: [RGB], phase: SkyPhase) -> (core: RGB, edge: RGB) {
        guard let first = pools.first else { return (phase.stops.horizon, phase.stops.horizon) }
        let second = pools.count > 1 ? pools[1] : first
        let black = RGB(0x000000)
        return (first.mix(black, 0.22), second.mix(black, 0.30).mix(phase.stops.horizon, 0.35))
    }
}
