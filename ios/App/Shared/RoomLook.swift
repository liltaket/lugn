import LugnDesign
import LugnKit
import SwiftUI

/// Room state → the light the app is lit by. The only place that maps
/// scenes and lamps to `SceneLook` and `FieldState`.
enum RoomLook {
    static func pictogram(_ icon: SceneIcon?) -> Pictogram? {
        switch icon {
        case .power?: .power
        case .moon?: .moon
        case .sun?: .sun
        case .film?: .film
        case .deskLamp?: .deskLamp
        case .discoBall?: .discoBall
        case .unknown?, nil: nil
        }
    }

    /// A scene's pictogram: the server's icon, else the Hubs' own for the
    /// scenes they name by id (Dynamisk, Musik, Sov).
    static func pictogram(_ scene: SceneView) -> Pictogram? {
        if let known = pictogram(scene.icon) { return known }
        switch scene.id.rawValue {
        case "scene.dynamic": return .sparkles
        case "scene.music": return .music
        case "scene.sleep": return .sleep
        default: return nil
        }
    }

    /// A scene's signature: the six known looks, else derived from the lamps.
    static func look(_ scene: SceneView?, lights: [LightView] = []) -> SceneLook {
        guard let scene else { return derived(lights) }
        if scene.allOff { return .allOff }
        if let known = SceneLook.known(id: scene.id.rawValue, icon: pictogram(scene.icon)) { return known }
        var look = derived(lights)
        look.pictogram = pictogram(scene)
        return look
    }

    static func derived(_ lights: [LightView]) -> SceneLook {
        SceneLook.derived(from: lights.filter(\.isObservedOn).map(colour))
    }

    /// The colour a lamp shows: rgb if set, else its temperature on the ramp.
    static func colour(_ light: LightView) -> RGB {
        if let rgb = light.observed.rgb ?? light.intent.rgb, rgb.count == 3 { return RGB(bytes: rgb) }
        return KelvinRamp.color(Double(light.observed.colorTemperature ?? light.intent.colorTemperature ?? 2700))
    }

    /// Mean brightness (0…1) of the lamps that are on, or nil when none is.
    static func meanBrightness(_ lights: [LightView]) -> Double? {
        let on = lights.filter(\.isObservedOn)
        guard !on.isEmpty else { return nil }
        return Double(on.map { $0.observed.brightness ?? 100 }.reduce(0, +)) / Double(on.count) / 100
    }

    /// First run: Mysljus, before there is a room to take the light from.
    static let welcome = FieldState(look: .softLight, level: 0.6, tall: true)

    /// The field for what the room is (or, optimistically, is about to be).
    @MainActor
    static func field(_ store: RoomStore) -> FieldState {
        guard let room = store.snapshot else { return .night }
        let sceneID = store.intendedScene
        let scene = room.lighting.scene(sceneID)
        let look: SceneLook = {
            // Lamps changed by hand: the observed colours, not the scene's.
            if scene != nil, room.lighting.lights.contains(where: { !$0.overridden.isEmpty && $0.isObservedOn }), store.pending(.scene) == nil {
                return derived(room.lighting.lights)
            }
            return look(scene, lights: room.lighting.lights)
        }()
        let allOff = scene?.allOff == true || (scene == nil && !room.lighting.lights.contains(where: \.isObservedOn))
        var level = FieldState.level(meanBrightness: allOff ? 0 : meanBrightness(room.lighting.lights) ?? 0.6)
        var dim = 1.0
        switch room.presence.state {
        case .confirmedEmpty: dim = FieldState.dimEmpty
        case .unknown: dim = FieldState.dimUnknown
        case .occupied: break
        }
        var frozen = false
        switch store.connection {
        case .offline, .stale:
            frozen = true
            dim = FieldState.dimOffline
        case .connecting, .live:
            break
        }
        if Bedtime.isRunning(room) { level = min(level, 0.35) }
        var reverting = false
        if let pending = store.pending(.scene), case .failed = pending.phase { reverting = true }
        return FieldState(look: look, level: level, dim: dim, frozen: frozen, still: allOff, reverting: reverting)
    }

    /// "Följ rummet": the app is never brighter than the room.
    @MainActor
    static func roomIsDark(_ store: RoomStore) -> Bool {
        guard let room = store.snapshot else { return true }
        if Bedtime.isRunning(room) { return true }
        if room.lighting.scene(store.intendedScene)?.allOff == true { return true }
        return !room.lighting.lights.contains(where: \.isObservedOn) && store.pending(.scene) == nil
    }
}

/// The sky's clock: the phase for a moment. A Debug build can hold it
/// (`-LugnSkyTime 21:30`) for screenshots and review.
enum SkyClock {
    static let key = "LugnSkyTime"

    static func phase(at date: Date, defaults: UserDefaults = .standard) -> SkyPhase {
        #if DEBUG
        if let held = defaults.string(forKey: key), let minute = minute(held) { return SkyPhase.at(minute: minute) }
        #endif
        return SkyPhase.at(date)
    }

    /// "21:30" as minutes after midnight.
    static func minute(_ text: String) -> Int? {
        let parts = text.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2, (0..<24).contains(parts[0]), (0..<60).contains(parts[1]) else { return nil }
        return parts[0] * 60 + parts[1]
    }
}

enum Bedtime {
    /// The Godnatt fade length.
    static let fade: TimeInterval = 15 * 60

    static func running(_ room: StateView) -> RunningRoutine? {
        room.routines?.running.first { $0.routineId == .bedtimeNight }
    }

    static func isRunning(_ room: StateView) -> Bool { running(room) != nil }
}
