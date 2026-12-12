import LugnDesign
import LugnKit
import SwiftUI

/// Ljus: the scene above, every scene as a tile (tap to choose, hold for
/// its lamps' values), the way back from hand changes, what the computer
/// reports to Dynamisk, and the scene editor.
struct LightsTab: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet
    @Environment(\.openDevice) private var openDevice
    @Environment(\.sceneTiles) private var tiles

    var body: some View {
        if let room = store.snapshot {
            let scenes = HomeScenes.chooserOrder(room.lighting.scenes)
            let off = scenes.first(where: \.allOff)
            let dynamic = scenes.first { $0.id == HomeScenes.dynamic }
            let manual = room.lighting.lights.filter { !$0.overridden.isEmpty && $0.availability != .unavailable }.count
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    SceneHero(room: room)
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            ShellSectionTitle(Text("Scener"))
                            Spacer()
                            if let off, store.intendedScene == off.id, let dynamic {
                                LinkButton(title: Text("Till Dynamisk"), symbol: "power") { store.send(.activateScene(dynamic.id)) }
                            } else if let off {
                                LinkButton(title: Text("Släck allt"), symbol: "power") { store.send(.activateScene(off.id)) }
                            }
                        }
                        .frame(height: 44)
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 8), count: 3), spacing: 8) {
                            ForEach(scenes.filter { !$0.allOff }) { scene in
                                SceneGridTile(scene: scene, selected: store.intendedScene == scene.id)
                                    .matchedTransitionSource(id: scene.id, in: tiles ?? fallback)
                                    .contextMenu {
                                        Button { openSheet(.scene(scene)) } label: { Label { Text("Lampornas värden") } icon: { Image(systemName: "slider.horizontal.3") } }
                                        if scene.canEdit {
                                            Button { openDevice(.scenes) } label: { Label { Text("Redigera scener") } icon: { Image(systemName: "pencil") } }
                                        }
                                    }
                            }
                        }
                        .padding(.top, 4)
                        .padding(.bottom, 12)
                        if manual > 0, room.lighting.currentSceneId != nil {
                            LinkButton(title: Text("Återställ manuella ändringar (\(manual))")) { store.send(.reapplyScene) }
                        }
                        ComputerContext(room: room, dynamicSelected: store.intendedScene == HomeScenes.dynamic)
                            .padding(.top, 8)
                        VStack(spacing: 0) {
                            RouteRow(symbol: "slider.horizontal.below.square.and.square.filled", title: Text("Redigera scener"), detail: room.settings == nil ? Text("Servern erbjuder inga scenändringar") : nil) {
                                openDevice(.scenes)
                            }
                            if room.settings?.window != nil {
                                RouteRow(symbol: "window.casement", title: Text("Fönsterljus"), first: false) { openDevice(.windowLighting) }
                            }
                        }
                        .padding(.top, 18)
                    }
                    .padding(.horizontal, ShellMetrics.gutter)
                }
                .padding(.bottom, 14)
            }
            .scrollIndicators(.hidden)
        }
    }

    @Namespace private var fallback
}

/// A scene in the grid: its glyph over its name. Selected: the accent's
/// wash, a lilac outline and a dot. A scene on its way shows its phase.
struct SceneGridTile: View {
    @Environment(RoomStore.self) private var store
    let scene: SceneView
    let selected: Bool

    var body: some View {
        let pending = store.pending(.scene).flatMap { pending -> PendingCommand? in
            if case let .activateScene(id) = pending.command, id == scene.id { return pending }
            return nil
        }
        Button { store.send(.activateScene(scene.id)) } label: {
            VStack(spacing: 7) {
                if let symbol = SceneGridTile.symbol(scene) {
                    Image(systemName: symbol)
                        .font(.system(size: 23, weight: .light))
                        .accessibilityHidden(true)
                }
                Text(verbatim: scene.name)
                    .lugnStyle(LugnTextStyle.ui(15, line: 18, tracking: -0.3, weight: selected ? .semibold : .regular, relativeTo: .subheadline))
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .minimumScaleFactor(0.8)
            }
            .foregroundStyle(selected ? LugnColor.lilac : LugnColor.ink)
            .padding(.horizontal, 6)
            .frame(maxWidth: .infinity, minHeight: 73)
            .background(selected ? LugnColor.tint : LugnColor.soft, in: .rect(cornerRadius: 17, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 17, style: .continuous)
                    .strokeBorder(selected ? LugnColor.lilac : .clear, lineWidth: 1.5)
            }
            .overlay(alignment: .topTrailing) {
                Group {
                    if let pending, pending.phase != .confirmed {
                        PhaseGlyph(command: pending).scaleEffect(0.8)
                    } else if selected {
                        Circle().fill(LugnColor.lilac).frame(width: 6, height: 6).padding(7)
                    }
                }
                .padding(3)
            }
            .contentShape(.rect(cornerRadius: 17))
        }
        .buttonStyle(PressDownButtonStyle())
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityHint(Text("Håll för lampornas värden"))
        .sensoryFeedback(.selection, trigger: selected)
    }

    /// The server's icon, the Hubs' for the scenes they name; none for a
    /// scene of your own (text only, by product rule).
    static func symbol(_ scene: SceneView) -> String? {
        if let symbol = Copy.sceneSymbol(scene.icon) { return symbol }
        switch scene.id {
        case HomeScenes.dynamic: return "sparkles"
        case HomeScenes.music: return "music.note"
        case SceneID("scene.sleep"): return "bed.double"
        default: return nil
        }
    }
}

/// What the computer reports, as Dynamisk reads it: at work, resting or
/// full-screen video. Read-only: the computer decides.
private struct ComputerContext: View {
    let room: StateView
    let dynamicSelected: Bool

    var body: some View {
        let computer = room.computer.first { $0.availability == .online && $0.freshness != .stale }
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                ShellSectionTitle(Text("Datorläge"))
                Spacer()
                (computer == nil ? Text("Ingen dator rapporterar") : Text("Rapporteras av datorn"))
                    .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .footnote))
                    .foregroundStyle(LugnColor.ink2)
            }
            .frame(height: 44)
            let context = computer == nil ? -1 : RibbonMood.context(room)
            HStack(spacing: 4) {
                ForEach(Array([Text("Aktiv"), Text("Vila"), Text("Helskärm")].enumerated()), id: \.offset) { index, label in
                    label
                        .lugnStyle(LugnTextStyle.ui(15, line: 20, tracking: 0, weight: index == context ? .semibold : .regular, relativeTo: .subheadline))
                        .foregroundStyle(index == context ? LugnColor.ink : LugnColor.ink2)
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .background(index == context ? LugnColor.page : .clear, in: .rect(cornerRadius: 13, style: .continuous))
                        .shadow(color: index == context ? .black.opacity(0.18) : .clear, radius: 2, y: 1)
                }
            }
            .padding(4)
            .background(LugnColor.soft, in: .rect(cornerRadius: 16, style: .continuous))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Datorläge"))
            .accessibilityValue(context == 2 ? Text("Helskärm") : context == 1 ? Text("Vila") : context == 0 ? Text("Aktiv") : Text("Ingen dator rapporterar"))
            Text(ComputerContext.caption(context: context, dynamic: dynamicSelected))
                .lugnStyle(LugnTextStyle.ui(14, line: 19, tracking: 0, relativeTo: .footnote))
                .foregroundStyle(LugnColor.ink2)
                .padding(.top, 10)
        }
    }

    static func caption(context: Int, dynamic: Bool) -> LocalizedStringKey {
        guard dynamic else { return "Välj Dynamisk för att följa datorn." }
        switch context {
        case 2: return "Dämpad belysning för video i helskärm."
        case 1: return "Datorn vilar. Dynamisk ger mjukt ljus."
        case 0: return "Arbetsljus vid skrivbordet. Ljuset följer musiken när den spelar."
        default: return "Dynamisk följer musiken och rummet tills datorn hörs av."
        }
    }
}

/// A settings-style row: a glyph on the accent's wash, a title and an
/// optional detail, a chevron.
struct RouteRow: View {
    let symbol: String
    let title: Text
    var detail: Text?
    var first = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                AccentDisc(symbol: symbol, size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    title
                        .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: -0.2, weight: .medium, relativeTo: .callout))
                        .foregroundStyle(LugnColor.ink)
                    if let detail {
                        detail
                            .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .footnote))
                            .foregroundStyle(LugnColor.ink2)
                    }
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(LugnColor.ink2)
            }
            .frame(minHeight: 58)
            .overlay(alignment: .top) {
                if !first { Rectangle().fill(LugnColor.line).frame(height: 1) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(PressDownButtonStyle(scale: 0.985))
    }
}

/// Hem's scene chooser: every scene, the current one ticked. A tap sends
/// it and closes; after hand changes, the scene can be restored.
struct SceneChooserSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let room = store.snapshot
        let scenes = HomeScenes.chooserOrder(room?.lighting.scenes ?? [])
        let current = store.intendedScene
        let manual = room?.lighting.lights.contains { !$0.overridden.isEmpty && $0.availability != .unavailable } ?? false
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(scenes.enumerated()), id: \.element.id) { index, scene in
                        let selected = scene.id == current
                        Button {
                            if !selected { store.send(.activateScene(scene.id)) }
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: SceneGridTile.symbol(scene) ?? "lightbulb.2")
                                    .font(.system(size: 17))
                                    .foregroundStyle(selected ? LugnColor.lilac : LugnColor.ink2)
                                    .frame(width: 36, height: 36)
                                    .background(selected ? LugnColor.tint : LugnColor.soft, in: .circle)
                                Text(verbatim: scene.name)
                                    .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: -0.2, weight: .medium, relativeTo: .callout))
                                    .foregroundStyle(selected ? LugnColor.lilac : LugnColor.ink)
                                Spacer()
                                if selected {
                                    Image(systemName: "checkmark").font(.system(size: 17, weight: .semibold)).foregroundStyle(LugnColor.lilac)
                                }
                            }
                            .frame(minHeight: 58)
                            .overlay(alignment: .top) {
                                if index > 0 { Rectangle().fill(LugnColor.line).frame(height: 1) }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(PressDownButtonStyle(scale: 0.985))
                        .disabled(store.connection.isOffline)
                        .accessibilityAddTraits(selected ? [.isSelected] : [])
                    }
                    if manual, let scene = room?.lighting.scene(room?.lighting.currentSceneId) {
                        Button {
                            store.send(.reapplyScene)
                            dismiss()
                        } label: {
                            Text("Återställ \(scene.name)")
                                .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: 0, weight: .semibold, relativeTo: .callout))
                                .foregroundStyle(LugnColor.page)
                                .frame(maxWidth: .infinity, minHeight: 50)
                                .background(LugnColor.ink, in: .rect(cornerRadius: 15, style: .continuous))
                        }
                        .buttonStyle(PressDownButtonStyle())
                        .padding(.top, 12)
                    }
                }
                .padding(.horizontal, ShellMetrics.gutter)
                .padding(.bottom, 24)
            }
            .background(LugnColor.page)
            .navigationTitle(Text("Ljusscen"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }.tint(LugnColor.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(LugnColor.page)
    }
}
