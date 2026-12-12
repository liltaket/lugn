import LugnDesign
import LugnKit
import SwiftUI

/// Hold on a scene: the desk (brightness, warmth, colour) for every lit
/// lamp or one lamp.
///
/// Changes act on the room only while the scene is the current one
/// (otherwise the faders show the scene and stay dim); "Ångra" reapplies
/// the scene. The pencil opens the scene editor, which changes the scene
/// itself.
struct HoldSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    let scene: SceneView

    /// nil = every lit lamp.
    @State private var scope: LightID?
    @State private var choices = 0
    @State private var editing = false

    private var room: StateView? { store.snapshot }
    private var isCurrent: Bool { store.intendedScene == scene.id }
    private var editable: Bool { isCurrent && !scene.allOff }

    private var lights: [LightView] {
        (room?.lighting.lights ?? []).filter { $0.availability != .unavailable }
    }

    /// The lamps a change goes to.
    private var targets: [LightView] {
        if let scope { return lights.filter { $0.id == scope } }
        let lit = lights.filter(\.isObservedOn)
        return lit.isEmpty ? lights : lit
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.x3) {
            header
            scopeChips
            LightDesk(targets: targets, editable: editable, showsColour: targets.contains { LightAbility.supportsColour($0, described: room?.settings?.sceneLights ?? []) }, fallbackBrightness: scene.allOff ? 0 : 50)
            if isCurrent {
                Button {
                    store.send(.reapplyScene)
                } label: {
                    Label { Text("Ångra") } icon: { Image(systemName: "arrow.uturn.backward").lugnIcon(Icon.small) }
                        .lugnStyle(.name)
                        .frame(maxWidth: .infinity, minHeight: 54)
                }
                .buttonStyle(QuietCapsuleButtonStyle())
            }
        }
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.x3)
        .frame(maxHeight: .infinity, alignment: .top)
        .presentationDetents([.fraction(0.72), .large])
        .haptic(.choice, trigger: choices)
        .sheet(isPresented: $editing) {
            NavigationStack { SceneEditor(sceneId: scene.id, closable: true) }
        }
    }

    /// The scene can be edited (not Helt släckt, and the server lists it).
    private var canEditScene: Bool { room?.settings?.scene(scene.id) != nil }

    // MARK: Header

    private var header: some View {
        let look = RoomLook.look(scene, lights: room?.lighting.lights ?? [])
        return HStack(spacing: Space.x2) {
            ZStack {
                Circle().fill(look.fills ? AnyShapeStyle(look.fillGradient(scheme)) : AnyShapeStyle(LugnColor.raised2))
                if let pictogram = look.pictogram {
                    Image(systemName: pictogram.symbol).lugnIcon(Icon.regular)
                        .foregroundStyle(look.fills ? look.litInk.color : LugnColor.ink)
                }
            }
            .frame(width: 48, height: 48)
            .accessibilityHidden(true)
            Text(verbatim: scene.name)
                .lugnStyle(.titleVoice)
                .foregroundStyle(LugnColor.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: Space.x1)
            if canEditScene {
                Button { editing = true } label: {
                    Image(systemName: "pencil").lugnIcon(Icon.regular, weight: .medium)
                }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.large)
                .tint(LugnColor.ink)
                .accessibilityLabel(Text("Redigera läget"))
            }
            Button(role: .close) { dismiss() } label: {
                Image(systemName: "xmark").lugnIcon(Icon.regular, weight: .medium)
            }
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .controlSize(.large)
            .tint(LugnColor.ink)
            .accessibilityLabel(Text("Stäng"))
        }
    }

    // MARK: Scope

    private var scopeChips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: Space.x1) {
                chip(Text("Alla"), selected: scope == nil) { scope = nil }
                ForEach(lights) { light in
                    chip(Text(verbatim: Copy.shortLightName(light)), selected: scope == light.id) { scope = light.id }
                }
            }
            .padding(.horizontal, Space.gutter)
        }
        .scrollIndicators(.hidden)
        .padding(.horizontal, -Space.gutter)
        .disabled(!editable)
    }

    private func chip(_ title: Text, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            choices += 1
            action()
        } label: {
            title
                .lugnStyle(.value)
                .foregroundStyle(selected ? LugnColor.page : LugnColor.ink)
                .padding(.horizontal, Space.x2)
                .frame(height: 36)
                .background(selected ? LugnColor.ink : LugnColor.inkWash, in: .capsule)
                .frame(minHeight: 44)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A quiet 54 pt capsule: `raised2` with a hairline.
struct QuietCapsuleButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(LugnColor.ink)
            .background(LugnColor.raised2, in: .capsule)
            .overlay { Capsule().strokeBorder(LugnColor.line, lineWidth: 1) }
            .scaleEffect(configuration.isPressed ? 0.975 : 1)
            .animation(LugnMotion.tryckUpp, value: configuration.isPressed)
    }
}
