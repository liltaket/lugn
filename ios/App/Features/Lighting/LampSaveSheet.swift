import LugnDesign
import LugnKit
import SwiftUI

/// "Spara i ett läge…": what gets saved (each lamp as a chip with its glow,
/// level and white or colour), the scenes as Hem's cards with the current
/// one marked, one Spara, and how it went. Scenes that cannot be edited
/// (Släckt) are left out.
struct LampSaveSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicType
    let ids: [LightID]
    @State private var chosen: SceneID?
    @State private var write: CommandID?
    @State private var result: Outcome?
    @State private var saves = 0

    private enum Outcome {
        case saved(String)
        case failed(Text)
    }

    var body: some View {
        let room = store.snapshot
        let lights = ids.compactMap { id in room?.lighting.lights.first { $0.id == id } }
        let editable = room?.settings?.scenes ?? []
        let scenes = HomeScenes.ordered(room?.lighting.scenes ?? []).filter { scene in editable.contains { $0.sceneId == scene.id } }
        let current = room?.lighting.currentSceneId
        let selected = chosen ?? (scenes.contains { $0.id == current } ? current : nil)
        let pendingWrite = selected.flatMap { store.settingWrite(.scene($0)) }
        let saving = write != nil && pendingWrite?.id == write && pendingWrite?.isSaving == true
        ScrollView {
            VStack(alignment: .leading, spacing: Space.x3) {
                Text("Spara i ett läge")
                    .lugnStyle(.titleVoice)
                    .foregroundStyle(LugnColor.ink)
                    .accessibilityAddTraits(.isHeader)
                VStack(spacing: Space.x1) {
                    ForEach(lights) { light in chip(light) }
                }
                TileGrid(columns: dynamicType.isAccessibilitySize ? 1 : 2, spacing: Space.x1) {
                    ForEach(scenes) { scene in
                        let look = RoomLook.look(scene, lights: room?.lighting.lights ?? [])
                        SceneTile(
                            name: scene.name,
                            initial: RoomLook.pictogram(scene) == nil ? String(scene.name.prefix(1)) : nil,
                            look: look,
                            isAllOff: false,
                            phase: scene.id == selected ? .confirmed : .idle,
                            compact: true,
                            accessibilityState: scene.id == current ? Text("Nu") : Text(verbatim: ""),
                            adjustLabel: Text("Välj"),
                            onTap: { choose(scene.id) },
                            onHold: { choose(scene.id) }
                        )
                        .overlay(alignment: .topTrailing) {
                            if scene.id == current {
                                NowBadge(Text("Nu"), tint: look.ember)
                                    .padding(8)
                                    .accessibilityHidden(true)
                            }
                        }
                        .accessibilityAddTraits(scene.id == selected ? .isSelected : [])
                    }
                }
                VStack(spacing: Space.x1) {
                    if let result {
                        switch result {
                        case let .saved(name):
                            ActionButton(title: Text("Klar"), symbol: "checkmark", prominent: true) { dismiss() }
                            Label { Text("Sparat i \(name)") } icon: { Image(systemName: "checkmark.circle.fill").foregroundStyle(LugnColor.good) }
                                .lugnStyle(.value)
                                .foregroundStyle(LugnColor.ink2)
                        case let .failed(reason):
                            ActionButton(title: Text("Spara"), symbol: "square.and.arrow.down", prominent: true) { save(selected, lights: lights) }
                            reason.lugnStyle(.value).foregroundStyle(LugnColor.bad)
                        }
                    } else {
                        ActionButton(title: saving ? Text("Sparar…") : Text("Spara"), symbol: "square.and.arrow.down", prominent: true) {
                            save(selected, lights: lights)
                        }
                        .disabled(selected == nil || saving || !store.canChangeSettings)
                    }
                }
                .frame(maxWidth: .infinity)
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.x3)
            .padding(.bottom, Space.x2)
        }
        .scrollIndicators(.hidden)
        .haptic(.saved, trigger: saves)
        .onChange(of: pendingWrite?.phase) { _, phase in
            guard let write, pendingWrite?.id == write, let phase else { return }
            switch phase {
            case .saving: break
            case .saved: finish(selected)
            case .conflict: result = .failed(Text("Läget ändrades på annat håll. Spara igen."))
            case .notAllowed: result = .failed(Text("Para ihop igen med en ny kod för att spara."))
            case .failed: result = .failed(Text("Kunde inte spara."))
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    /// The lamp as it will be saved: its glow, short name, level and light.
    private func chip(_ light: LightView) -> some View {
        let level = Intended.lampLevel(light, store: store)
        let on = level >= 0.5
        let light_: Text? = switch LampColourState.current(light, store: store) {
        case let .kelvin(k)?: Text("\(k) K")
        case let .rgb(r, g, b)?: Text(verbatim: LampColourState.name(RGB(bytes: [r, g, b])))
        case nil: nil
        }
        return HStack(spacing: Space.x1) {
            LampGlow(colour: LampColourState.shown(light, store: store), level: level, unavailable: light.availability == .unavailable, size: 52)
                .frame(width: 44, height: 40)
            Text(verbatim: Copy.shortLightName(light)).lugnStyle(.name).foregroundStyle(LugnColor.ink)
            Spacer(minLength: Space.x1)
            Group {
                if on {
                    if let light_ { Text("\(Int(level)) % · \(light_)") } else { Text("\(Int(level)) %") }
                } else {
                    Text("Av")
                }
            }
            .lugnStyle(.value)
            .foregroundStyle(LugnColor.ink2)
        }
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .padding(.horizontal, 14)
        .frame(minHeight: 56)
        .lugnSurface(Radius.row)
        .accessibilityElement(children: .combine)
    }

    private func choose(_ id: SceneID) {
        chosen = id
        result = nil
        write = nil
    }

    private func save(_ id: SceneID?, lights: [LightView]) {
        guard let id, let scene = store.snapshot?.settings?.scene(id) else { return }
        chosen = id
        result = nil
        if let sent = LampSceneSave.save(lights, into: scene, store: store) {
            write = sent
        } else {
            // The scene already holds the lamps so.
            finish(id)
        }
    }

    private func finish(_ id: SceneID?) {
        let name = id.flatMap { store.snapshot?.settings?.scene($0)?.name } ?? ""
        result = .saved(name)
        saves += 1
        AccessibilityNotification.Announcement(String(localized: "Sparat i \(name)")).post()
    }
}
