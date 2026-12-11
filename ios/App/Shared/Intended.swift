import LugnDesign
import LugnKit
import SwiftUI

/// What the room is about to be: a command in flight wins over the last
/// observation, until it fails. Observed values change only when the server
/// says so; these are for controls that must follow the finger.
@MainActor
enum Intended {
    /// A lamp's level, 0–100 (0 = off). A lit lamp is never below 1 %, so
    /// on never reads as off.
    static func lampLevel(_ light: LightView, store: RoomStore) -> Double {
        if let pending = store.pending(.lightBrightness(light.id)), !pending.phase.isFailed, case let .setLightBrightness(_, percent) = pending.command {
            return Double(max(percent, 1))
        }
        if let pending = store.pending(.lightPower(light.id)), !pending.phase.isFailed, case let .setLightPower(_, on) = pending.command {
            // Until the lamp reports, its last level; a level of 0 is unknown.
            let last = [light.observed.brightness, light.intent.brightness].compactMap { $0 }.first { $0 >= 1 }
            return on ? Double(last ?? 100) : 0
        }
        guard light.isObservedOn else { return 0 }
        return Double(max(light.observed.brightness ?? 100, 1))
    }

    static func isOn(_ light: LightView, store: RoomStore) -> Bool { lampLevel(light, store: store) >= 0.5 }

    /// The mean level of the lamps that are (about to be) on, 0 when none is.
    static func roomLevel(_ lights: [LightView], store: RoomStore) -> Double {
        let levels = lights.filter { $0.availability != .unavailable }.map { lampLevel($0, store: store) }.filter { $0 >= 0.5 }
        guard !levels.isEmpty else { return 0 }
        return levels.reduce(0, +) / Double(levels.count)
    }

    static func isPlaying(_ target: MusicTargetView, store: RoomStore) -> Bool {
        if let pending = store.pending(.playback(target.id)), !pending.phase.isFailed, case let .setPlayback(_, playing) = pending.command {
            return playing
        }
        return target.observed.playback == .playing
    }

    /// Volume 0–1, or nil when the player does not report one.
    static func volume(_ target: MusicTargetView, store: RoomStore) -> Double? {
        if let pending = store.pending(.volume(target.id)), !pending.phase.isFailed, case let .setVolume(_, level) = pending.command {
            return level
        }
        return target.observed.volume
    }

    static func volumeMode(_ target: MusicTargetView, store: RoomStore) -> VolumeMode? {
        if let pending = store.pending(.volumeMode(target.id)), !pending.phase.isFailed, case let .setVolumeMode(_, mode) = pending.command {
            return mode
        }
        return target.volume?.mode
    }

    static func shuffle(_ spot: SpotifyTarget, target: MusicTargetID, store: RoomStore) -> Bool {
        if let pending = store.pending(.shuffle(target)), !pending.phase.isFailed, case let .setShuffle(_, enabled) = pending.command {
            return enabled
        }
        return spot.shuffle
    }

    static func repeatMode(_ spot: SpotifyTarget, target: MusicTargetID, store: RoomStore) -> SpotifyRepeat {
        if let pending = store.pending(.repeatMode(target)), !pending.phase.isFailed, case let .setRepeat(_, mode) = pending.command {
            return mode
        }
        return spot.repeat
    }
}

/// A lamp's power from a tile or its page.
@MainActor
enum LampControl {
    /// Flips the lamp from what it is about to be. The store shows the new
    /// state at once and falls back when the room refuses it.
    static func toggle(_ light: LightView, store: RoomStore) {
        store.send(.setLightPower(light.id, on: !Intended.isOn(light, store: store)))
    }
}

/// Room brightness as one control: scales every lit lamp by the same factor,
/// so a scene keeps its balance (Mysljus' 20/30/35 stays a gradient).
@MainActor
struct RoomDimmer {
    private var base: [LightID: Double]?

    /// - Parameters:
    ///   - value: the new room level, 1–100. A drag never turns the room off
    ///     (the bulb does): below 1 % counts as 1 %.
    ///   - final: the finger let go; the next drag measures afresh.
    mutating func set(_ value: Double, final: Bool, lights: [LightView], store: RoomStore) {
        let value = Double(BrightnessCurve.lamp.clamped(value))
        let reachable = lights.filter { $0.availability != .unavailable }
        if base == nil {
            base = Dictionary(uniqueKeysWithValues: reachable.map { ($0.id, Intended.lampLevel($0, store: store)) })
        }
        defer { if final { base = nil } }
        guard let base else { return }
        let lit = reachable.filter { (base[$0.id] ?? 0) >= 0.5 }
        guard !lit.isEmpty else {
            for light in reachable { store.send(.setLightBrightness(light.id, percent: Int(value.rounded()))) }
            return
        }
        let mean = lit.map { base[$0.id] ?? 0 }.reduce(0, +) / Double(lit.count)
        for light in lit {
            let scaled = (base[light.id] ?? mean) * value / max(mean, 1)
            store.send(.setLightBrightness(light.id, percent: Int(min(max(scaled.rounded(), 1), 100))))
        }
    }
}

extension CommandPhase {
    var isFailed: Bool {
        if case .failed = self { return true }
        return false
    }
}

extension RoomLook {
    /// A lamp's glyph by its semantic id.
    static func lampSymbol(_ light: LightView) -> String { lampSymbol(light.id) }

    static func lampSymbol(_ id: LightID) -> String {
        switch id.rawValue {
        case "lighting.ceiling": "lamp.ceiling"
        case "lighting.desk": "lamp.desk"
        case "lighting.bed": "lamp.table"
        case "lighting.floor": "lamp.floor"
        case "lighting.monitor_backlight": "display"
        case "lighting.monitor_front", "lighting.yeelight_monitor_front": "display"
        case "lighting.monitor_back", "lighting.yeelight_monitor_back": "rays"
        case "lighting.wled_cct", "lighting.cleverio_bar": "light.strip.2"
        case "lighting.window": "window.casement"
        default: "lightbulb"
        }
    }

    /// The room's light as an accent: the intended scene's contrast-safe
    /// ember, or the lamps' own colour for a hand-made look. Lit controls
    /// take this colour instead of mint.
    @MainActor
    static func accent(_ store: RoomStore, scheme: ColorScheme) -> RGB {
        guard let room = store.snapshot else { return LugnPalette.for(scheme).ink2 }
        let scene = room.lighting.scene(store.intendedScene)
        if scene?.allOff == true || !room.lighting.lights.contains(where: { Intended.isOn($0, store: store) }) {
            return LugnPalette.for(scheme).ink2
        }
        return look(scene, lights: room.lighting.lights).ember(scheme)
    }

    /// The colour of an active device's glyph (playing, printing, someone
    /// here): the room's light, or Mysljus's ember when the room is dark, so
    /// "active" never falls back to grey.
    @MainActor
    static func active(_ store: RoomStore, scheme: ColorScheme) -> RGB {
        let accent = accent(store, scheme: scheme)
        guard accent == LugnPalette.for(scheme).ink2 else { return accent }
        return scheme == .dark ? SceneLook.softLight.ember : SceneLook.softLight.emberLight
    }

    /// A lamp's fill colour in a control, kept readable on the surface.
    static func lampAccent(_ light: LightView, scheme: ColorScheme) -> RGB {
        let colour = self.colour(light)
        guard scheme == .light else { return colour }
        // On Dimma a pale lamp colour would vanish: darken toward ink.
        return colour.luminance > 0.55 ? colour.mix(LugnPalette.light.ink, 0.35) : colour
    }
}
