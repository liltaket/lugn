import AVFoundation
import LugnDesign
import LugnKit
import SwiftUI

/// Hem: the current scene (tap to choose another), the face that moves
/// with it, every lamp as a row, and what runs next. Opening the tab never
/// sends anything: the scene changes only on a tap.
struct HomeTab: View {
    @Environment(RoomStore.self) private var store

    var body: some View {
        if let room = store.snapshot {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    SceneHero(room: room)
                    if let suggestion = room.suggestions.first {
                        SuggestionRow(suggestion: suggestion)
                            .padding(.horizontal, ShellMetrics.gutter)
                            .padding(.top, 4)
                    }
                    LampSection(room: room)
                    NextRoutineSection(room: room)
                        .padding(.top, 19)
                    if let printer = room.printer, printer.isActive || printer.status == .finished || printer.status == .failed {
                        PrinterRow(printer: printer)
                            .padding(.horizontal, ShellMetrics.gutter)
                            .padding(.top, 16)
                    }
                }
                .padding(.bottom, 14)
            }
            .scrollIndicators(.hidden)
            .onAppear { LaunchMetrics.markFirstContent(source: store.source) }
        }
    }
}

// MARK: Scene

extension EnvironmentValues {
    @Entry var roomCovered = false
}

/// The scene name opens the chooser. The face is a separate power control.
struct SceneHero: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet
    @Environment(\.roomCovered) private var covered
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var beat = RoomBeat()
    let room: StateView

    var body: some View {
        let name = HomeHero.title(room, store: store)
        let mood = RibbonMood.from(room, store: store)
        let animate = visible && !covered && !lowPower && !reduceMotion
        let live = scenePhase == .active
        let canListen = animate && mood.pulse > 0 && store.connection == .live
        HStack(spacing: 4) {
            VStack(alignment: .leading, spacing: 0) {
                Button { openSheet(.sceneChooser) } label: {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .center, spacing: 9) {
                            Text(verbatim: name)
                                .lugnStyle(LugnTextStyle.voice(name.count > 9 ? 36 : 44, line: name.count > 9 ? 40 : 49, tracking: name.count > 9 ? -2.0 : -2.46, relativeTo: .largeTitle, maxScale: 1.3))
                                .foregroundStyle(LugnColor.ink)
                                .lineLimit(2)
                                .minimumScaleFactor(0.7)
                                .contentTransition(.opacity)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(LugnColor.ink)
                        }
                        SceneHero.why(room, store: store)
                            .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: -0.1, relativeTo: .callout))
                            .foregroundStyle(SceneHero.whyFailed(store) ? LugnColor.bad : LugnColor.ink2)
                            .lineLimit(2)
                            .contentTransition(.opacity)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(PressDownButtonStyle(scale: 0.985))
                .accessibilityLabel(Text("Byt ljusscen. Vald scen är \(name)"))
                .accessibilityValue(SceneHero.why(room, store: store))
                .accessibilityIdentifier("scene-hero")
                if mood.pulse > 0 && !lowPower && !reduceMotion {
                    Button { beat.toggle() } label: {
                        HStack(spacing: 6) {
                            Image(systemName: beat.listening ? "waveform" : "mic")
                                .symbolEffect(.variableColor.iterative, isActive: beat.listening)
                            beat.listening ? Text("Stäng av mikrofon") : Text("Följ takten")
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(LugnColor.lilac)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                    }
                    .buttonStyle(PressDownButtonStyle())
                    .disabled(!canListen)
                }
            }
            RoomFace(room: room, mood: mood, running: animate && live, beat: beat)
                .containerRelativeFrame(.horizontal) { width, _ in min(160, width * 0.35) }
                .onScrollVisibilityChange(threshold: 0.6) { visible = $0 }
        }
        .frame(minHeight: 130)
        .padding(.horizontal, ShellMetrics.gutter)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: store.intendedScene)
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name.NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in beat.stop() }
        .onDisappear { beat.stop() }
        .onChange(of: canListen) { if !canListen { beat.stop() } }
        .onChange(of: scenePhase) {
            if live && canListen { beat.startIfPermitted() }
            else if beat.listening || scenePhase == .background { beat.stop() }
        }
        .task(id: beat.requested) {
            guard beat.requested else { return }
            await beat.requestPermission()
            if !Task.isCancelled && scenePhase == .active && canListen { beat.startIfPermitted() }
        }
        .alert(Text("Kunde inte starta mikrofonen"), isPresented: $beat.failed) {
            Button("OK") {}
        } message: {
            Text("Kontrollera att Lugn har tillgång till mikrofonen i Inställningar och försök igen.")
        }
    }

    static func heroCommand(_ store: RoomStore) -> PendingCommand? {
        [store.pending(.scene), store.pending(.bedtime)]
            .compactMap { $0 }
            .filter { $0.phase != .confirmed && $0.phase != .failed(.superseded) }
            .max { $0.issuedAt < $1.issuedAt }
    }

    static func whyFailed(_ store: RoomStore) -> Bool {
        if case .failed = heroCommand(store)?.phase { return true }
        return false
    }

    /// Why the room looks as it does: a scene request on its way, hand
    /// changes, Dynamisk's reading of the computer and the music, or the
    /// lamps that are lit. Server text is shown as written.
    @MainActor
    static func why(_ room: StateView, store: RoomStore) -> Text {
        if let pending = heroCommand(store) { return Copy.phase(pending) }
        if Bedtime.isRunning(room) { return Text("Godnatt · Ljuset tonas ned") }
        if let night = room.routines?.bedtime, night.ready != nil && night.morningAvailable {
            return Text("God morgon är redo")
        }
        let lights = room.lighting.lights.filter { $0.availability != .unavailable }
        let lit = lights.filter { Intended.isOn($0, store: store) }.count
        let scene = room.lighting.scene(store.intendedScene)
        let manual = lights.filter { !$0.overridden.isEmpty }
        if manual.count == 1, let light = manual.first {
            return Text("\(Text(verbatim: Copy.lightName(light))) ändrad för hand")
        }
        if manual.count > 1 { return Text("\(manual.count) lampor ändrade för hand") }
        guard let scene else {
            return lit > 0 ? Text("Eget ljus, \(lit) av \(lights.count) tända") : Text("Alla lampor släckta")
        }
        if scene.allOff { return lit > 0 ? Text("Manuellt tända lampor") : Text("Alla lampor släckta") }
        if !room.lighting.isConverged { return Text("Lamporna ställer in sig") }
        if scene.id == HomeScenes.dynamic {
            let playing = room.music.primary.map { Intended.isPlaying($0, store: store) } ?? false
            switch RibbonMood.context(room) {
            case 2: return Text("Video i helskärm")
            case 1: return Text("Datorn vilar")
            default:
                let computer = room.computer.contains { $0.availability == .online }
                if computer { return playing ? Text("Följer datorn och musiken") : Text("Datorn är aktiv") }
                return playing ? Text("Följer musiken") : Text("Följer datorn och musiken")
            }
        }
        if let entry = room.why.first(where: { $0.domain == .lighting && $0.outcome == .acted }), Date().timeIntervalSince(entry.at) < 3 * 3600 {
            return Text(verbatim: entry.text)
        }
        return Text("\(lit) av \(lights.count) tända")
    }
}

// MARK: Lamps

/// "Lampor", how many are lit (or a way back to the scene after a hand
/// change), and a row per lamp in the room view's order.
struct LampSection: View {
    @Environment(RoomStore.self) private var store
    let room: StateView

    var body: some View {
        let lights = room.lighting.lights
        let manual = lights.contains { !$0.overridden.isEmpty && $0.availability != .unavailable }
        let lit = lights.filter { $0.availability != .unavailable && Intended.isOn($0, store: store) }.count
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                ShellSectionTitle(Text("Lampor"))
                Spacer(minLength: 8)
                if manual, room.lighting.currentSceneId != nil {
                    LinkButton(title: Text("Återställ scen")) { store.send(.reapplyScene) }
                        .accessibilityHint(Text("Alla lampor följer scenen igen"))
                } else if let dynamic = room.lighting.scenes.first(where: { $0.id == HomeScenes.dynamic }), store.intendedScene != dynamic.id {
                    LinkButton(title: Text("Till Dynamisk")) { store.send(.activateScene(dynamic.id)) }
                } else {
                    Text("\(lit) av \(lights.count) tända")
                        .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .footnote, digits: true))
                        .foregroundStyle(LugnColor.ink2)
                }
            }
            .frame(height: 44)
            if lights.isEmpty {
                Text("Servern rapporterar inga lampor.")
                    .lugnStyle(.value)
                    .foregroundStyle(LugnColor.ink2)
                    .frame(minHeight: 44)
            }
            ForEach(Array(lights.enumerated()), id: \.element.id) { index, light in
                LampRow(light: light, first: index == 0)
            }
        }
        .padding(.horizontal, ShellMetrics.gutter)
    }
}

/// One lamp: the round glyph turns it on or off; the rest opens its page
/// (dimming, warmth, colour, details). The level and colour are what the
/// lamp is about to be while a request is under way, else what it reports.
struct LampRow: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openDevice) private var openDevice
    let light: LightView
    var first = false

    var body: some View {
        let level = Intended.lampLevel(light, store: store)
        let on = level >= 0.5
        let unavailable = light.availability == .unavailable
        let colour = LampColourState.shown(light, store: store)
        let name = Copy.lightName(light)
        HStack(spacing: 12) {
            Button { LampControl.toggle(light, store: store) } label: {
                LampDisc(symbol: RoomLook.lampSymbol(light), on: on && !unavailable, colour: colour, unavailable: unavailable)
            }
            .buttonStyle(PressDownButtonStyle(scale: 0.92))
            .disabled(unavailable || store.connection.isOffline)
            .accessibilityLabel(Text(verbatim: name))
            .accessibilityValue(on ? Text("på") : Text("av"))
            .accessibilityHint(on ? Text("Släcker lampan") : Text("Tänder lampan"))
            .sensoryFeedback(.impact(weight: .light), trigger: on)

            Button { openDevice(.lamp(light.id)) } label: {
                HStack(spacing: 9) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: name)
                            .lugnStyle(LugnTextStyle.ui(17, line: 21, tracking: -0.3, weight: .medium, relativeTo: .body))
                            .foregroundStyle(LugnColor.ink)
                            .lineLimit(1)
                        if let note = LampRow.note(light, store: store) {
                            note
                                .lugnStyle(LugnTextStyle.ui(13, line: 16, tracking: 0, relativeTo: .caption))
                                .foregroundStyle(unavailable ? LugnColor.warn : LugnColor.lilac)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    PhaseGlyph(command: LampRow.pending(light, store: store))
                    if on && !unavailable { LampColourLabel(light: light) }
                    Text(verbatim: unavailable ? "–" : on ? "\(Int(level.rounded())) %" : String(localized: "Släckt"))
                        .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: 0, relativeTo: .callout, digits: true))
                        .foregroundStyle(on ? LugnColor.ink : LugnColor.ink2)
                        .frame(minWidth: 46, alignment: .trailing)
                        .contentTransition(.numericText())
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
            .accessibilityElement(children: .combine)
            .accessibilityHint(Text("Visar ljusstyrka och detaljer"))
        }
        .animation(.easeInOut(duration: 0.25), value: on)
    }

    /// Under the name: who has the lamp when it is not the scene.
    @MainActor
    static func note(_ light: LightView, store: RoomStore) -> Text? {
        if light.availability == .unavailable { return Text("Svarar inte") }
        if light.externalControl { return Text("Effekt") }
        if !light.overridden.isEmpty { return Text("Manuellt") }
        if light.availability == .degraded { return Text("Svarar ojämnt") }
        return nil
    }

    /// The newest power, level or colour request for this lamp.
    @MainActor
    static func pending(_ light: LightView, store: RoomStore) -> PendingCommand? {
        [store.pending(.lightPower(light.id)), store.pending(.lightBrightness(light.id)), store.pending(.lightColour(light.id))]
            .compactMap { $0 }
            .max { $0.issuedAt < $1.issuedAt }
    }
}

/// The lamp's glyph in a 44 pt disc: soft grey when off, lit in the lamp's
/// own colour when on, a warning ring when it does not answer.
struct LampDisc: View {
    let symbol: String
    let on: Bool
    let colour: RGB
    var unavailable = false
    var size: CGFloat = 44

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.48, weight: .regular))
            .symbolEffect(.bounce, value: on)
            .foregroundStyle(unavailable ? LugnColor.warn : on ? colour.mix(RGB(0xFFFFFF), 0.12).color : LugnColor.ink2)
            .frame(width: size, height: size)
            .background(on ? LugnPalette.dark.page.mix(colour, 0.25).color : LugnColor.soft, in: .circle)
            .overlay {
                if unavailable {
                    Circle().strokeBorder(LugnColor.warn.opacity(0.7), style: StrokeStyle(lineWidth: 1.5, dash: [3, 3]))
                }
            }
            .contentShape(.circle)
    }
}

/// "2 700 K", or the colour as a dot, beside a lit lamp's level.
struct LampColourLabel: View {
    @Environment(RoomStore.self) private var store
    let light: LightView

    var body: some View {
        switch LampColourState.current(light, store: store) {
        case let .rgb(r, g, b):
            Circle()
                .fill(RGB(bytes: [r, g, b]).color)
                .frame(width: 13, height: 13)
                .overlay { Circle().strokeBorder(LugnColor.page, lineWidth: 1.5) }
                .accessibilityLabel(Text(verbatim: LampColourState.name(RGB(bytes: [r, g, b]))))
        case let .kelvin(k):
            Text(verbatim: LugnFormat.kelvin(k))
                .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .footnote, digits: true))
                .foregroundStyle(LugnColor.ink2)
                .lineLimit(1)
        case nil:
            EmptyView()
        }
    }
}

// MARK: Routines

/// "Rutiner" and the first coming run, with a way to all of them.
struct NextRoutineSection: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openDevice) private var openDevice
    @Environment(\.openTab) private var openTab
    let room: StateView

    var body: some View {
        let item = RoutineAgenda.items(room).first
        if item != nil || room.routines?.bedtime != nil {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    ShellSectionTitle(Text("Rutiner"))
                    Spacer()
                    LinkButton(title: Text("Visa alla")) { openTab(.routines) }
                }
                .frame(height: 44)
                if let item {
                    HStack(spacing: 8) {
                        Button { openDevice(item.route) } label: {
                            HStack(spacing: 12) {
                                AccentDisc(symbol: RoutineAgenda.symbol(item))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: item.name)
                                        .lugnStyle(LugnTextStyle.ui(17, line: 21, tracking: -0.3, weight: .medium, relativeTo: .body))
                                        .foregroundStyle(LugnColor.ink)
                                    Text(verbatim: RoutineAgenda.when(item))
                                        .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .footnote, digits: true))
                                        .foregroundStyle(LugnColor.ink2)
                                }
                                .lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .frame(minHeight: 56)
                            .contentShape(.rect)
                        }
                        .buttonStyle(PressDownButtonStyle(scale: 0.985))
                        if item.kind == .wake, let wake = room.wake {
                            WakeSkipToggle(wake: wake)
                        } else {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(LugnColor.ink2)
                        }
                    }
                } else {
                    Button { openDevice(.routine(.bedtimeNight)) } label: {
                        HStack(spacing: 12) {
                            AccentDisc(symbol: "moon")
                            Text("Godnatt")
                                .lugnStyle(LugnTextStyle.ui(17, line: 21, tracking: -0.3, weight: .medium, relativeTo: .body))
                                .foregroundStyle(LugnColor.ink)
                            Spacer()
                            Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(LugnColor.ink2)
                        }
                        .frame(minHeight: 56)
                        .contentShape(.rect)
                    }
                    .buttonStyle(PressDownButtonStyle(scale: 0.985))
                }
            }
            .padding(.horizontal, ShellMetrics.gutter)
        }
    }
}

/// The next wake on or skipped (`settings.wakeSkip` / `wakeUnskip`). It
/// moves only when the server answers; read-only without `settings:write`.
struct WakeSkipToggle: View {
    @Environment(RoomStore.self) private var store
    let wake: WakeView

    var body: some View {
        let next = wake.next
        let saving = store.settingWrite(.wakeSkip)?.isSaving == true
        HStack(spacing: 6) {
            if saving { ProgressView().controlSize(.small) }
            Toggle(isOn: Binding(
                get: { next?.skipped == false },
                set: { on in
                    guard let date = next?.date else { return }
                    store.change(on ? .wakeUnskip(date: date, expectedGeneration: wake.generation) : .wakeSkip(date: date, expectedGeneration: wake.generation))
                }
            )) {
                Text("Nästa väckning")
            }
            .labelsHidden()
            .tint(RGB(0x6155D9).color)
            .disabled(next == nil || saving || !store.canChangeSettings || store.connection.isOffline)
        }
        .accessibilityHint(store.canChangeSettings ? Text("Av hoppar över nästa väckning") : Text("Para ihop igen för att ändra"))
    }
}

// MARK: Shared pieces

/// 22 pt section titles, as in the design.
struct ShellSectionTitle: View {
    let title: Text
    init(_ title: Text) { self.title = title }

    var body: some View {
        title
            .lugnStyle(LugnTextStyle.ui(22, line: 25, tracking: -0.77, weight: .semibold, relativeTo: .title3))
            .foregroundStyle(LugnColor.ink)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A lilac text button, 44 pt tall.
struct LinkButton: View {
    let title: Text
    var symbol: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).font(.system(size: 15, weight: .semibold)) }
                title.lugnStyle(LugnTextStyle.ui(15, line: 20, tracking: 0, weight: .medium, relativeTo: .subheadline))
            }
            .foregroundStyle(LugnColor.lilac)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(PressDownButtonStyle())
    }
}

/// A glyph on the accent's wash: routines and settings rows.
struct AccentDisc: View {
    let symbol: String
    var size: CGFloat = 44

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.46, weight: .regular))
            .foregroundStyle(LugnColor.lilac)
            .frame(width: size, height: size)
            .background(LugnColor.tint, in: .circle)
            .accessibilityHidden(true)
    }
}
