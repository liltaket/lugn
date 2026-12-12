import LugnDesign
import LugnKit
import SwiftUI
import UIKit

/// Edits one scene (`settings.scene`): its name and, per lamp, whether the
/// scene sets it, on or off, brightness, warmth or colour, and a Govee
/// effect where the lamp has them. Nothing reaches the server until Spara;
/// the line above the button then says Sparar…, Sparat, or why not.
///
/// Reached from the Lägen page and from holding a mode on Hem.
struct SceneEditor: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    /// Shows a close button (presented as a sheet).
    var closable = false

    @State private var sceneId: SceneID
    @State private var draft: SceneDraft?
    /// The generation the draft was read from.
    @State private var base: String?
    @State private var outcome: Outcome?
    @State private var writeID: CommandID?
    @State private var confirmingDelete = false
    @State private var newScene: NewSceneRequest?
    @State private var saves = 0
    @FocusState private var naming: Bool

    init(sceneId: SceneID, closable: Bool = false) {
        _sceneId = State(initialValue: sceneId)
        self.closable = closable
    }

    enum Outcome: Equatable {
        case saving, saved, conflict, failed(String?), deleting, notAllowed
    }

    private var settings: SettingsView? { store.snapshot?.settings }
    private var scene: SceneSettings? { settings?.scene(sceneId) }

    private var lights: [SceneLightView] {
        guard let settings, let room = store.snapshot else { return [] }
        return SceneDraft.lights(settings: settings, room: room)
    }

    private var dirty: Bool {
        guard let draft, let scene else { return false }
        return draft.differs(from: scene)
    }

    private var title: String {
        if let name = draft?.trimmedName, !name.isEmpty { return name }
        return scene?.name ?? ""
    }

    private var busy: Bool { outcome == .saving || outcome == .deleting }

    var body: some View {
        Group {
            if let scene, let draft {
                editor(scene, draft: draft)
            } else if scene == nil, outcome != .deleting {
                ContentUnavailableView("Läget finns inte längre", systemImage: "questionmark.square.dashed")
            } else {
                ProgressView()
            }
        }
        .navigationTitle(Text(verbatim: title))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .onAppear { load(force: draft == nil) }
        .onChange(of: scene?.generation) { _, _ in load(force: false) }
        .onChange(of: sceneId) { _, _ in load(force: true) }
        .onChange(of: store.settingWrite(.scene(sceneId))?.phase) { _, _ in follow(store.settingWrite(.scene(sceneId))) }
        .onChange(of: store.settingWrite(.sceneDelete(sceneId))?.phase) { _, _ in follow(store.settingWrite(.sceneDelete(sceneId))) }
        .sheet(item: $newScene) { request in
            NewSceneSheet(request: request) { created in
                // Open the new scene in place.
                outcome = nil
                sceneId = created
            }
        }
        .confirmationDialog(Text("Ta bort \(scene?.name ?? "")?"), isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button(role: .destructive) { delete() } label: { Text("Ta bort") }
        } message: {
            Text("Läget försvinner från telefonen, panelen och Hubbarna.")
        }
        .haptic(.confirmed, trigger: saves)
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Button { newScene = NewSceneRequest(copyFrom: nil) } label: { Label("Tomt läge", systemImage: "square.dashed") }
                if let scene {
                    Button { newScene = NewSceneRequest(copyFrom: scene) } label: { Label("Kopia av \(scene.name)", systemImage: "plus.square.on.square") }
                }
            } label: {
                Image(systemName: "plus")
            }
            .accessibilityLabel(Text("Nytt läge"))
            .disabled(!store.canChangeSettings)
        }
        if closable {
            ToolbarItem(placement: .topBarLeading) {
                Button(role: .close) { dismiss() }
            }
        }
    }

    // MARK: Editor

    private func editor(_ scene: SceneSettings, draft: SceneDraft) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.x3) {
                ScenePreview(draft: draft)
                nameField(draft)
                VStack(alignment: .leading, spacing: 10) {
                    SectionTitle(Text("Lampor"))
                    ForEach(draft.lights) { light in
                        LampEditor(light: light, lamp: binding(light.id))
                    }
                }
                if scene.dynamic {
                    Text("Dynamisk utgår från de här värdena och följer sedan det som händer i rummet.")
                        .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
                }
                if scene.deletable {
                    ActionButton(title: Text("Ta bort läget"), symbol: "trash", role: .destructive) { confirmingDelete = true }
                        .disabled(busy || !store.canChangeSettings)
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.x1)
            .padding(.bottom, Space.x3)
            .disabled(!store.canChangeSettings)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) { saveBar(draft) }
        .lugnBackground()
    }

    private func nameField(_ draft: SceneDraft) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SectionTitle(Text("Namn"))
            TextField(text: Binding(get: { self.draft?.name ?? "" }, set: { new in edit { $0.name = String(new.prefix(SceneDraft.nameLimit)) } }), prompt: Text("Namn")) {
                Text("Namn")
            }
            .lugnStyle(.name)
            .foregroundStyle(LugnColor.ink)
            .padding(.horizontal, Space.x2)
            .frame(minHeight: 52)
            .lugnSurface(Radius.row)
            .submitLabel(.done)
            .focused($naming)
            .onSubmit { naming = false }
            if !draft.nameIsValid {
                Text("Läget behöver ett namn.").lugnStyle(.status).foregroundStyle(LugnColor.warn)
            }
        }
    }

    private func binding(_ id: LightID) -> Binding<LampDraft> {
        Binding(
            get: { draft?.lamps[id] ?? LampDraft(included: false, on: false, brightness: 50, colour: nil, effect: nil, keepsLoop: false) },
            set: { lamp in edit { $0.lamps[id] = lamp } }
        )
    }

    private func edit(_ change: (inout SceneDraft) -> Void) {
        guard var next = draft else { return }
        change(&next)
        guard next != draft else { return }
        draft = next
        if outcome != .saving, outcome != .deleting { outcome = nil }
    }

    // MARK: Save

    private func saveBar(_ draft: SceneDraft) -> some View {
        VStack(spacing: Space.x1) {
            if let note = note {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: note.symbol).lugnIcon(Icon.small).foregroundStyle(note.colour)
                    note.text.lugnStyle(.status).foregroundStyle(LugnColor.ink)
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .combine)
                .transition(.opacity)
            }
            ActionButton(title: outcome == .saving ? Text("Sparar…") : Text("Spara"), symbol: outcome == .saved && !dirty ? "checkmark" : "square.and.arrow.down", prominent: true) {
                save()
            }
            .disabled(!dirty || !draft.nameIsValid || busy || !store.canChangeSettings)
        }
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.x1)
        .padding(.bottom, Space.x1)
        .background(.bar)
        .animation(LugnMotion.quick, value: outcome)
    }

    private var note: (text: Text, symbol: String, colour: Color)? {
        if !store.canChangeSettings { return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2) }
        switch outcome {
        case .saving?: return (Text("Sparar…"), "arrow.triangle.2.circlepath", LugnColor.ink2)
        case .deleting?: return (Text("Tar bort…"), "arrow.triangle.2.circlepath", LugnColor.ink2)
        case .saved?: return dirty ? nil : (Text("Sparat. Läget ser ut så här nu."), "checkmark.circle.fill", LugnColor.good)
        case .conflict?: return (Text("Någon annan ändrade läget samtidigt. Här är det som gäller nu, gör om din ändring."), "arrow.clockwise", LugnColor.warn)
        case .notAllowed?: return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2)
        case let .failed(reason)?: return (Self.failure(reason), "exclamationmark.triangle", LugnColor.bad)
        case nil: return dirty ? (Text("Inte sparat än."), "pencil", LugnColor.ink2) : nil
        }
    }

    static func failure(_ reason: String?) -> Text {
        switch reason {
        case "scene_not_found": Text("Läget finns inte längre.")
        case "scene_not_deletable": Text("Det här läget går inte att ta bort.")
        case "invalid_setting_input": Text("Lugn tog inte emot läget. Kontrollera effekterna.")
        case "rate_limited": Text("För många ändringar. Vänta lite.")
        default: Text("Kunde inte spara.")
        }
    }

    private func save() {
        guard let draft, let scene, let base else { return }
        let name = draft.trimmedName == scene.name ? nil : draft.trimmedName
        naming = false
        outcome = .saving
        writeID = store.change(.scene(scene.sceneId, name: name, lighting: draft.lighting, govee: draft.goveeChanges(from: scene), expectedGeneration: base))
    }

    private func delete() {
        guard let scene else { return }
        outcome = .deleting
        writeID = store.change(.sceneDelete(scene.sceneId, expectedGeneration: scene.generation))
    }

    /// Follows this editor's own write to its end.
    private func follow(_ write: SettingWrite?) {
        guard let write, write.id == writeID else { return }
        let deleting = if case .sceneDelete = write.change { true } else { false }
        switch write.phase {
        case .saving: return
        case .saved:
            if deleting {
                dismiss()
                return
            }
            outcome = .saved
            saves += 1
            load(force: true)
        case .conflict:
            outcome = .conflict
            // The room reloads; `load` picks up the new scene.
            self.base = nil
        case .notAllowed: outcome = .notAllowed
        case let .failed(reason): outcome = .failed(reason)
        }
        writeID = nil
    }

    /// Reads the scene into the draft: on first show, after a save or a
    /// conflict, and whenever the scene changes while nothing is edited.
    private func load(force: Bool) {
        guard let scene else { return }
        guard force || base == nil || (!dirty && scene.generation != base) else { return }
        draft = SceneDraft(scene: scene, lights: lights)
        base = scene.generation
    }
}

/// What "Nytt läge" starts from.
struct NewSceneRequest: Identifiable {
    let id = UUID()
    /// `nil`: blank.
    var copyFrom: SceneSettings?
}

/// Names a new scene and creates it (`settings.sceneCreate`), blank or as a
/// copy; then hands back its id.
struct NewSceneSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let request: NewSceneRequest
    let created: (SceneID) -> Void

    @State private var name = ""
    @State private var writeID: CommandID?
    @FocusState private var focused: Bool

    private var trimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var write: SettingWrite? { store.settingWrite(.sceneCreate).flatMap { $0.id == writeID ? $0 : nil } }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: Space.x2) {
                TextField(text: $name, prompt: Text("Namn")) { Text("Namn") }
                    .lugnStyle(.name)
                    .focused($focused)
                    .submitLabel(.done)
                    .onSubmit(create)
                    .padding(.horizontal, Space.x2)
                    .frame(minHeight: 52)
                    .lugnSurface(Radius.row)
                Group {
                    if let source = request.copyFrom {
                        Text("Börjar som en kopia av \(source.name).")
                    } else {
                        Text("Börjar med alla lampor tända till hälften.")
                    }
                }
                .lugnStyle(.status)
                .foregroundStyle(LugnColor.ink2)
                if let note { note.lugnStyle(.status).foregroundStyle(LugnColor.bad) }
                Spacer(minLength: 0)
            }
            .padding(Space.gutter)
            .navigationTitle(Text("Nytt läge"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .cancel) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(action: create) {
                        if write?.isSaving == true { ProgressView() } else { Text("Skapa") }
                    }
                    .disabled(trimmed.isEmpty || trimmed.count > SceneDraft.nameLimit || write?.isSaving == true)
                }
            }
        }
        .presentationDetents([.medium])
        .onAppear {
            if let source = request.copyFrom { name = String(String(localized: "Kopia av \(source.name)").prefix(SceneDraft.nameLimit)) }
            focused = true
        }
        .onChange(of: write?.phase) { _, phase in
            guard phase == .saved, let id = write?.createdSceneId else { return }
            created(id)
            dismiss()
        }
    }

    private var note: Text? {
        switch write?.phase {
        case .notAllowed?: Text("Para ihop igen med en ny kod för att ändra.")
        case let .failed(reason)?: reason == "rate_limited" ? Text("För många ändringar. Vänta lite.") : Text("Kunde inte skapa läget.")
        default: nil
        }
    }

    private func create() {
        guard !trimmed.isEmpty, trimmed.count <= SceneDraft.nameLimit, write?.isSaving != true else { return }
        if let source = request.copyFrom {
            writeID = store.change(.sceneCreate(name: trimmed, copyFrom: source.sceneId))
        } else {
            let lights = store.snapshot.flatMap { room in room.settings.map { SceneDraft.lights(settings: $0, room: room) } } ?? []
            writeID = store.change(.sceneCreate(name: trimmed, lighting: SceneDraft.blankLighting(lights)))
        }
    }
}

/// The scene at a glance: a field in its lamps' colours, and one chip per
/// lamp it sets.
struct ScenePreview: View {
    @Environment(\.colorScheme) private var scheme
    let draft: SceneDraft

    var body: some View {
        let lit = draft.lights.compactMap { light in draft.lamps[light.id]?.previewColour }
        VStack(alignment: .leading, spacing: Space.x1) {
            RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
                .fill(lit.isEmpty
                    ? AnyShapeStyle(LugnColor.raised2)
                    : AnyShapeStyle(LinearGradient(colors: (lit.count == 1 ? lit + lit : lit).map { $0.color(opacity: scheme == .dark ? 0.75 : 0.85) }, startPoint: .leading, endPoint: .trailing)))
                .frame(height: 72)
                .overlay(alignment: .leading) {
                    if lit.isEmpty {
                        Text("Allt släckt").lugnStyle(.name).foregroundStyle(LugnColor.ink2).padding(.leading, Space.x2)
                    }
                }
                .accessibilityHidden(true)
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(draft.lights) { light in
                        if let lamp = draft.lamps[light.id], lamp.included {
                            chip(light, lamp)
                        }
                    }
                }
            }
            .scrollIndicators(.hidden)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Förhandsvisning"))
        .accessibilityValue(Text(verbatim: summary))
    }

    private func chip(_ light: SceneLightView, _ lamp: LampDraft) -> some View {
        HStack(spacing: 6) {
            Circle()
                .fill(lamp.previewColour?.color ?? LugnColor.inkWash)
                .overlay { Circle().strokeBorder(LugnColor.line, lineWidth: 1) }
                .frame(width: 12, height: 12)
            Text(verbatim: Copy.shortLightName(light.id, fallback: light.name))
                .lugnStyle(.value)
                .foregroundStyle(lamp.on ? LugnColor.ink : LugnColor.ink3)
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(LugnColor.raised, in: .capsule)
        .overlay { Capsule().strokeBorder(LugnColor.line, lineWidth: 1) }
    }

    private var summary: String {
        draft.lights.compactMap { light -> String? in
            guard let lamp = draft.lamps[light.id], lamp.included else { return nil }
            let name = Copy.shortLightName(light.id, fallback: light.name)
            guard lamp.on else { return String(localized: "\(name) av") }
            if let effect = lamp.effect { return "\(name) \(effect)" }
            return "\(name) \(lamp.brightness) %"
        }.joined(separator: ", ")
    }
}

/// One lamp in the editor: whether the scene sets it and how.
private struct LampEditor: View {
    let light: SceneLightView
    @Binding var lamp: LampDraft

    enum Part: Hashable { case on, off, untouched }

    private var part: Part { !lamp.included ? .untouched : (lamp.on ? .on : .off) }
    private var name: String { Copy.lightName(light.id, fallback: light.name) }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.x1) {
            header
            if lamp.included, lamp.on {
                if light.brightness != false {
                    FillBar(
                        value: Double(lamp.brightness),
                        colour: lamp.previewColour ?? KelvinRamp.color(2700),
                        spec: .lampCurve,
                        curve: .lamp,
                        valueText: Text("\(lamp.brightness) %"),
                        label: Text("Ljusstyrka, \(name)"),
                        spokenValue: { Text("\(Int($0)) procent") },
                        // 1 % at the far left; Släckt above is the off.
                        onChange: { value, _ in lamp.brightness = BrightnessCurve.lamp.clamped(value) }
                    ) { barLabel("sun.max", Text("Ljusstyrka")) }
                }
                if light.goveeEffects { effectRow }
                if !lamp.runsEffect { colourControls }
            }
        }
        .padding(Space.x1)
        .lugnSurface(Radius.row)
    }

    private var header: some View {
        HStack(spacing: 10) {
            LightPuck(symbol: RoomLook.lampSymbol(light.id), colour: lamp.previewColour, level: lamp.included && lamp.on ? Double(lamp.brightness) / 100 : 0, size: 44)
                .accessibilityHidden(true)
            Text(verbatim: name)
                .lugnStyle(.rowTitle)
                .foregroundStyle(LugnColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: Space.x1)
            Menu {
                Picker(selection: Binding(get: { part }, set: { set($0) })) {
                    Text("Tänd").tag(Part.on)
                    Text("Släckt").tag(Part.off)
                    Text("Rörs inte").tag(Part.untouched)
                } label: { Text(verbatim: name) }
            } label: {
                HStack(spacing: 4) {
                    partText.lugnStyle(.value)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(LugnColor.ink2)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel(Text(verbatim: name))
            .accessibilityValue(partText)
        }
        .padding(.horizontal, 4)
    }

    private var partText: Text {
        switch part {
        case .on: Text("Tänd")
        case .off: Text("Släckt")
        case .untouched: Text("Rörs inte")
        }
    }

    private func set(_ part: Part) {
        switch part {
        case .on:
            lamp.included = true
            lamp.on = true
        case .off:
            lamp.included = true
            lamp.on = false
        case .untouched:
            lamp.included = false
        }
    }

    // MARK: Effect

    private var effectRow: some View {
        HStack(spacing: 12) {
            Image(systemName: "sparkles").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2).frame(width: 24)
                .accessibilityHidden(true)
            Text("Effekt").lugnStyle(.text).foregroundStyle(LugnColor.ink)
            Spacer(minLength: Space.x1)
            Menu {
                Button { lamp.effect = nil; lamp.keepsLoop = false } label: { Text("Ingen") }
                if lamp.keepsLoop {
                    Button {} label: { Text("Loop från panelen") }.disabled(true)
                }
                ForEach(effects, id: \.self) { effect in
                    Button {
                        lamp.effect = effect
                        lamp.keepsLoop = false
                    } label: {
                        if effect == lamp.effect { Label(effect, systemImage: "checkmark") } else { Text(verbatim: effect) }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    effectText.lugnStyle(.value).lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(LugnColor.ink2)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel(Text("Effekt"))
            .accessibilityValue(effectText)
        }
        .padding(.horizontal, Space.x1)
    }

    /// The catalogue, plus a chosen effect it no longer lists.
    private var effects: [String] {
        light.effects + [lamp.effect].compactMap { $0 }.filter { !light.effects.contains($0) }
    }

    private var effectText: Text {
        if let effect = lamp.effect { return Text(verbatim: effect) }
        return lamp.keepsLoop ? Text("Loop från panelen") : Text("Ingen")
    }

    // MARK: Colour

    @ViewBuilder
    private var colourControls: some View {
        let canColour = light.rgb == true
        let range = light.colorTemperature
        if canColour, range != nil {
            Picker(selection: Binding(get: { isColour }, set: { colour in
                if colour {
                    lamp.colour = .rgb(RGB(0xFF8A5C).bytes)
                } else {
                    lamp.colour = .kelvin(range.map { min(max(2700, $0.min), $0.max) } ?? 2700)
                }
            })) {
                Text("Vitt").tag(false)
                Text("Färg").tag(true)
            } label: { Text("Ljus") }
                .pickerStyle(.segmented)
        }
        if !isColour, let range {
            let kelvin = currentKelvin(range)
            FillBar(
                value: Self.position(kelvin, in: range),
                colour: KelvinRamp.color(Double(kelvin)),
                spec: .lampRow,
                valueText: Text("\(kelvin) K"),
                label: Text("Värme, \(name)"),
                spokenValue: { Text("\(Self.kelvin($0, in: range)) kelvin") },
                onChange: { value, _ in lamp.colour = .kelvin(Self.kelvin(value, in: range)) }
            ) { barLabel("thermometer.medium", Text("Värme")) }
        }
        if isColour, canColour {
            ColorPicker(selection: Binding(get: { currentRGB.color }, set: { lamp.colour = .rgb(Self.bytes($0)) }), supportsOpacity: false) {
                HStack(spacing: 12) {
                    Image(systemName: "paintpalette").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2).frame(width: 24)
                    Text("Färg").lugnStyle(.text).foregroundStyle(LugnColor.ink)
                }
            }
            .padding(.horizontal, Space.x1)
            .frame(minHeight: 52)
        }
    }

    private var isColour: Bool {
        if case .rgb? = lamp.colour { return true }
        return false
    }

    private var currentRGB: RGB {
        if case let .rgb(bytes)? = lamp.colour { return RGB(bytes: bytes) }
        return RGB(0xFF8A5C)
    }

    private func currentKelvin(_ range: SceneLightView.KelvinRange) -> Int {
        if case let .kelvin(k)? = lamp.colour { return min(max(k, range.min), range.max) }
        return min(max(2700, range.min), range.max)
    }

    static func position(_ kelvin: Int, in range: SceneLightView.KelvinRange) -> Double {
        guard range.max > range.min else { return 0 }
        return Double(kelvin - range.min) / Double(range.max - range.min) * 100
    }

    /// Fader position 0–100 → kelvin in 50 K steps, inside the lamp's range.
    static func kelvin(_ position: Double, in range: SceneLightView.KelvinRange) -> Int {
        let k = Double(range.min) + position / 100 * Double(range.max - range.min)
        return min(max(Int((k / 50).rounded() * 50), range.min), range.max)
    }

    static func bytes(_ colour: Color) -> [Int] {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(colour).getRed(&r, green: &g, blue: &b, alpha: &a)
        return [r, g, b].map { min(max(Int(($0 * 255).rounded()), 0), 255) }
    }

    private func barLabel(_ symbol: String, _ name: Text) -> some View {
        HStack(spacing: 0) {
            Image(systemName: symbol).lugnIcon(Icon.small)
                .foregroundStyle(LugnColor.ink2)
                .frame(width: 44, height: 44)
            name.lugnStyle(.name).foregroundStyle(LugnColor.ink)
        }
    }
}
