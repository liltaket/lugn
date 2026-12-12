import LugnDesign
import LugnKit
import SwiftUI
import UIKit

/// What the ribbon shows, from the room as it is (or is about to be): the
/// scene's palette, or the cover's while music leads the light; how fast
/// it flows, how large it is, how much it breathes with the volume.
struct RibbonMood: Equatable {
    var speed: Double
    var pulse: Double
    var scale: Double
    var twist: Double
    var palette: [RGB]
    var sleep = 0.0
    var cinema = 0.0

    /// The values the engine eases between.
    var vector: [Double] {
        [speed, pulse, scale, twist, sleep, cinema] + palette.prefix(3).flatMap { [$0.r, $0.g, $0.b] }
    }

    static let off = RibbonMood(speed: 0.1, pulse: 0, scale: 0.8, twist: 0, palette: [RGB(0xBCBFCE), RGB(0x64697B), RGB(0x9598AD)], sleep: 1)

    /// The computer's state as Dynamisk reads it: 0 at work, 1 resting, 2
    /// full-screen video.
    static func context(_ room: StateView) -> Int {
        guard let computer = room.computer.first(where: { $0.availability == .online && $0.freshness != .stale }) else { return 0 }
        if computer.fullscreen == true || computer.activity == .video { return 2 }
        if computer.locked == true || computer.idle == true || computer.activity == .idle { return 1 }
        return 0
    }

    @MainActor
    static func from(_ room: StateView, store: RoomStore) -> RibbonMood {
        let lights = room.lighting.lights.filter { $0.availability != .unavailable }
        let scene = room.lighting.scene(store.intendedScene)
        let levels = lights.map { Intended.lampLevel($0, store: store) }
        let dark = !levels.contains { $0 >= 0.5 }
        let morning = room.routines?.bedtime?.ready != nil && room.routines?.bedtime?.morningAvailable == true
        let bedtime = Bedtime.isRunning(room)
        let dynamic = scene?.id == HomeScenes.dynamic
        let context = dynamic ? Self.context(room) : 0
        let target = room.music.primary
        let playing = target.map { $0.availability == .available && Intended.isPlaying($0, store: store) } ?? false
        let cinema = context == 2 || scene?.icon == .film
        let followsMusic = playing && !cinema && !bedtime && !morning
        let volume = target.flatMap { Intended.volume($0, store: store) } ?? 0.3
        let pulse = followsMusic && !dark ? 0.5 + 0.5 * min(max(volume, 0), 1) : 0
        let level = levels.isEmpty ? 0 : levels.reduce(0, +) / Double(levels.count) / 100
        let quiet = (dark || cinema || bedtime) && !morning

        let palette: [RGB]
        if morning {
            palette = [RGB(0xFFAB67), RGB(0xF77985), RGB(0xFFE395)]
        } else if dark {
            palette = RibbonMood.off.palette
        } else if followsMusic, let target {
            palette = coverPalette(Track(target, spotify: room.spotify?.target(target.id)).tint(.dark))
        } else {
            palette = scenePalette(scene, lights: lights)
        }
        let order = HomeScenes.ordered(room.lighting.scenes).firstIndex { $0.id == scene?.id } ?? 0
        return RibbonMood(
            speed: quiet ? 0.15 : pulse > 0 ? 0.48 + 0.55 * pulse : 0.32,
            pulse: pulse,
            scale: quiet ? 0.8 : 0.9 + 0.12 * level,
            twist: Double(context) * 0.55 + Double(order) * 0.27,
            palette: palette,
            sleep: morning ? 0 : dark || bedtime ? 1 : context == 1 && !playing ? 0.55 : 0,
            cinema: cinema && !dark && !morning && !bedtime ? 1 : 0
        )
    }

    /// A scene's three colours: the design's for the scenes it names by
    /// icon, else the lamps' own light (a scene of your own).
    static func scenePalette(_ scene: SceneView?, lights: [LightView]) -> [RGB] {
        if scene?.id == HomeScenes.dynamic { return [RGB(0x6CBDFF), RGB(0x6457DC), RGB(0xB69AFA)] }
        if scene?.id == HomeScenes.music { return [RGB(0xCF8EF1), RGB(0x7047CE), RGB(0x7394FF)] }
        switch scene?.icon {
        case .moon?: return [RGB(0xFFB84C), RGB(0xDF6856), RGB(0xFFDB95)]
        case .sun?: return [RGB(0xFFCC7B), RGB(0xF29953), RGB(0xFDDE9F)]
        case .deskLamp?: return [RGB(0x98D7FC), RGB(0x377FD1), RGB(0x92E2EE)]
        case .film?: return [RGB(0x7154D7), RGB(0x3A468D), RGB(0xB87BCC)]
        case .discoBall?: return [RGB(0xCF8EF1), RGB(0x7047CE), RGB(0x7394FF)]
        default:
            let lit = lights.filter(\.isObservedOn).map(RoomLook.colour)
            guard let first = lit.first else { return RibbonMood.off.palette }
            let second = lit.dropFirst().first ?? first.mix(RGB(0x6457DC), 0.45)
            let third = lit.dropFirst(2).first ?? first.mix(.init(0xFFFFFF), 0.4)
            return [first, second, third]
        }
    }

    /// Three colours around the cover's: itself, a deeper neighbour and a
    /// paler one, so the ring keeps its pearl.
    static func coverPalette(_ tint: RGB) -> [RGB] {
        let h = tint.hue
        let deep = RGB.hue((h + 0.08).truncatingRemainder(dividingBy: 1), saturation: 0.62, value: 0.86)
        let pale = RGB.hue((h + 0.93).truncatingRemainder(dividingBy: 1), saturation: 0.38, value: 0.98)
        return [tint.mix(RGB(0xFFFFFF), 0.12), deep, pale]
    }
}

/// Eases toward the mood and advances the flow. Lives across frames; only
/// the timeline reads it, so it is not observed.
@MainActor
final class RibbonEngine {
    private var current: [Double] = []
    private var phase = 0.0
    private var elapsed = 0.0
    private var last: Date?

    struct Frame {
        var phase: Double
        var twist: Double
        var scale: Double
        var pulse: Double
        var palette: [RGB]
        var expression: SIMD4<Float>
    }

    /// One frame at `date`. `running` false holds the flow still and snaps
    /// to the mood (Reduce Motion, background, Low Power Mode).
    func frame(at date: Date, mood: RibbonMood, running: Bool, hit: Date? = nil) -> Frame {
        let target = mood.vector
        if current.count != target.count { current = target }
        if running, let last {
            let dt = min(0.05, max(0, date.timeIntervalSince(last)))
            let ease = 1 - exp(-dt * 5)
            for i in current.indices { current[i] += (target[i] - current[i]) * ease }
            phase += dt * current[0]
            elapsed += dt
        } else if !running {
            current = target
        }
        last = running ? date : nil
        // A short attack, then a soft release. Never invent a tempo between hits.
        let age = hit.map { max(0, date.timeIntervalSince($0)) } ?? .infinity
        let pulse = running ? current[1] * (1 - exp(-age * 90)) * exp(-age * 7) * 1.32 : 0
        let blinkTime = elapsed.truncatingRemainder(dividingBy: 9.7)
        let blink = running ? max(0, 1 - min(abs(blinkTime - 3.2), abs(blinkTime - 7.6)) / 0.105) : 0
        let expression = SIMD4<Float>(Float(current[4]), Float(current[5]), Float(blink), Float(current[1]))
        let palette = stride(from: 6, to: current.count - 2, by: 3).map { RGB(r: current[$0], g: current[$0 + 1], b: current[$0 + 2]) }
        return Frame(phase: phase, twist: current[3], scale: current[2], pulse: pulse, palette: palette, expression: expression)
    }
}

struct RibbonView: View {
    let mood: RibbonMood
    let running: Bool
    let hit: Date?
    @State private var engine = RibbonEngine()

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 60, paused: !running)) { context in
            let frame = engine.frame(at: context.date, mood: mood, running: running, hit: hit)
            Rectangle()
                .fill(.white)
                .colorEffect(ShaderLibrary.lugnRibbon(
                    .boundingRect,
                    .float(frame.phase),
                    .float(frame.twist),
                    .float(frame.scale),
                    .float(frame.pulse),
                    .float4(frame.expression.x, frame.expression.y, frame.expression.z, frame.expression.w),
                    .color(frame.palette[0].color),
                    .color(frame.palette[1].color),
                    .color(frame.palette[2].color)
                ))
        }
        .aspectRatio(1, contentMode: .fit)
        .shadow(color: RGB(0x5F60DF).color(opacity: 0.12), radius: 12, y: 10)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
