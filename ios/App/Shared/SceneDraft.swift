import Foundation
import LugnDesign
import LugnKit

// The scene editor's working copy: what each lamp does in the scene, turned
// back into the `settings.scene` input (lamp values plus only the Govee
// effects that changed).

/// One lamp in a scene being edited.
struct LampDraft: Equatable {
    enum Colour: Equatable {
        case kelvin(Int)
        case rgb([Int])
    }

    /// The scene sets this lamp. Left out, the lamp keeps what it shows.
    var included: Bool
    var on: Bool
    /// 1–100 while on.
    var brightness: Int
    var colour: Colour?
    /// A Govee catalogue effect; replaces the colour while set.
    var effect: String?
    /// A loop the panel made runs and the user has not touched it.
    var keepsLoop: Bool

    /// What the lamp shows, for the preview chip: `nil` while off.
    var previewColour: RGB? {
        guard included, on else { return nil }
        if effect != nil || keepsLoop { return RGB(0xB98CFF) }
        switch colour {
        case let .rgb(bytes)?: return RGB(bytes: bytes)
        case let .kelvin(k)?: return KelvinRamp.color(Double(k))
        case nil: return KelvinRamp.color(2700)
        }
    }

    /// An effect (or the panel's loop) is what runs.
    var runsEffect: Bool { included && on && (effect != nil || keepsLoop) }
}

struct SceneDraft: Equatable {
    var name: String
    /// In the order the editor draws them.
    var lights: [SceneLightView]
    var lamps: [LightID: LampDraft]

    static let nameLimit = 80

    init(scene: SceneSettings, lights: [SceneLightView]) {
        name = scene.name
        // Lamps the scene sets that the server did not describe still show.
        let extra = scene.lighting.keys.sorted()
            .map { LightID(rawValue: $0) }
            .filter { id in !lights.contains { $0.id == id } }
            .map { SceneLightView(id: $0, name: $0.rawValue.replacingOccurrences(of: "lighting.", with: "")) }
        self.lights = lights + extra
        var lamps: [LightID: LampDraft] = [:]
        for light in self.lights {
            let values = scene.values(for: light.id)
            let govee = scene.govee(for: light.id)
            let colour: LampDraft.Colour? = if let rgb = values?.rgb, rgb.count == 3 { .rgb(rgb) } else { values?.colorTemperature.map { .kelvin($0) } }
            lamps[light.id] = LampDraft(
                included: values != nil,
                on: values?.power == true,
                brightness: min(max(values?.brightness ?? 50, 1), 100),
                colour: colour,
                effect: govee?.effect,
                keepsLoop: govee?.effect == nil && !(govee?.rotation.isEmpty ?? true)
            )
        }
        self.lamps = lamps
    }

    var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var nameIsValid: Bool { !trimmedName.isEmpty && trimmedName.count <= Self.nameLimit }

    func lamp(_ id: LightID) -> LampDraft? { lamps[id] }

    /// The `lighting` input: every included lamp, an effect lamp without a
    /// colour (the server refuses an effect with one).
    var lighting: [String: LightValues] {
        var lighting: [String: LightValues] = [:]
        for (id, lamp) in lamps where lamp.included {
            var values = LightValues(power: lamp.on, brightness: lamp.on ? lamp.brightness : 0)
            if !lamp.runsEffect {
                switch lamp.colour {
                case let .kelvin(k)?: values.colorTemperature = k
                case let .rgb(bytes)?: values.rgb = bytes
                case nil: break
                }
            }
            lighting[id.rawValue] = values
        }
        return lighting
    }

    /// The `govee` input: only lamps whose effect changed from `scene`; a
    /// lamp that no longer runs one is cleared. `nil` when nothing changed.
    func goveeChanges(from scene: SceneSettings?) -> [String: String?]? {
        var changes: [String: String?] = [:]
        for light in lights where light.goveeEffects {
            guard let lamp = lamps[light.id] else { continue }
            let before = scene?.govee(for: light.id)
            let hadSomething = before?.effect != nil || !(before?.rotation.isEmpty ?? true)
            let running = lamp.included && lamp.on
            if running, lamp.keepsLoop { continue }
            let wanted = running ? lamp.effect : nil
            if let wanted {
                if wanted != before?.effect || !(before?.rotation.isEmpty ?? true) { changes[light.id.rawValue] = .some(wanted) }
            } else if hadSomething {
                changes[light.id.rawValue] = .some(nil)
            }
        }
        return changes.isEmpty ? nil : changes
    }

    /// Whether saving would change `scene`.
    func differs(from scene: SceneSettings) -> Bool {
        trimmedName != scene.name || lighting != scene.lighting || goveeChanges(from: scene) != nil
    }

    /// The new scene a blank "Ny scen" starts from: every lamp on at half,
    /// warm white where it can.
    static func blankLighting(_ lights: [SceneLightView]) -> [String: LightValues] {
        var lighting: [String: LightValues] = [:]
        for light in lights {
            var values = LightValues(power: true, brightness: 50)
            if let range = light.colorTemperature { values.colorTemperature = min(max(2700, range.min), range.max) }
            lighting[light.id.rawValue] = values
        }
        return lighting
    }

    /// The lamps a scene editor describes: the server's list, or (from an
    /// older server) the room's lamps with what the app can tell.
    static func lights(settings: SettingsView, room: StateView) -> [SceneLightView] {
        if !settings.sceneLights.isEmpty { return settings.sceneLights }
        return room.lighting.lights.map { light in
            SceneLightView(
                id: light.id,
                name: light.name,
                brightness: true,
                rgb: LightAbility.supportsColour(light),
                colorTemperature: .init(min: Int(KelvinRamp.range.lowerBound), max: Int(KelvinRamp.range.upperBound))
            )
        }
    }
}
