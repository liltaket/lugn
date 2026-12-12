import LugnDesign
import LugnKit
import SwiftUI

/// Fönsterljus (`settings.window`): what the window light does now, when it
/// lights, how bright, the quiet night, and the season with its animation
/// loop.
///
/// Every change edits a local copy of the whole document and saves it
/// (`settings.window` with the generation it was read with); faders and
/// pickers save once they rest. While a save is in flight the page shows
/// the requested values; then whatever the server answered. A `409` reloads
/// the room and says so in one line.
struct WindowLightDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let window: WindowSettingsView

    /// Edits not yet answered by the server.
    @State private var draft: WindowSettings?
    /// The draft that went out last.
    @State private var sent: WindowSettings?
    @State private var saveTask: Task<Void, Never>?
    @State private var confirmingReset = false

    private var write: SettingWrite? { store.settingWrite(.window) }
    private var saving: Bool { write?.isSaving == true }
    private var canEdit: Bool { store.canChangeSettings && window.editable }

    /// What the controls show.
    private var shown: WindowSettings {
        if let draft { return draft }
        if saving, case let .window(settings, _)? = write?.change { return settings ?? window.defaults }
        return window.settings
    }

    var body: some View {
        let settings = shown
        DetailPage {
            header
            whenSection(settings)
            brightnessSection(settings)
            seasonSection(settings)
            loopSection(settings)
            if window.customized || draft != nil {
                ActionButton(title: Text("Återställ till standard"), symbol: "arrow.counterclockwise", role: .destructive) {
                    confirmingReset = true
                }
                .disabled(!canEdit || saving)
                .padding(.top, Space.x1)
            }
        }
        .confirmationDialog(Text("Återställa fönsterljuset?"), isPresented: $confirmingReset, titleVisibility: .visible) {
            Button(role: .destructive) { reset() } label: { Text("Återställ") }
        } message: {
            Text("Allt på den här sidan går tillbaka till Lugns standard.")
        }
        .onChange(of: write?.phase) { _, phase in finished(phase) }
        // Where the eye is after an edit far down the page.
        .safeAreaInset(edge: .bottom) {
            WindowWriteNote(window: window, floating: true)
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, Space.x1)
        }
    }

    // MARK: Now

    private var header: some View {
        let status = window.status
        return DetailHeader(value: Text(verbatim: status.text), detail: Self.statusDetail(status)) {
            GlyphDisc(
                symbol: status.seasonLoop ? "sparkles" : "window.casement",
                tint: status.lit ? RoomLook.active(store, scheme: scheme) : nil,
                size: 64
            )
        }
    }

    /// "45 % · ändras 23:30".
    static func statusDetail(_ status: WindowSettingsView.Status) -> Text? {
        let level = status.lit ? status.brightness : nil
        switch (level, status.nextChangeAt) {
        case let (level?, next?): return Text("\(level) % · ändras \(Text(verbatim: LugnFormat.time(next)))")
        case let (level?, nil): return Text("\(level) %")
        case let (nil, next?): return Text("Ändras \(Text(verbatim: LugnFormat.time(next)))")
        case (nil, nil): return nil
        }
    }

    // MARK: When

    static func presence(_ mode: WindowPresenceMode) -> Text {
        switch mode {
        case .room: Text("När någon är i rummet")
        case .home: Text("När någon är hemma")
        case .always: Text("Alltid när det är mörkt")
        }
    }

    static func presenceShort(_ mode: WindowPresenceMode) -> Text {
        switch mode {
        case .room: Text("I rummet")
        case .home: Text("Hemma")
        case .always: Text("Alltid")
        }
    }

    private func whenSection(_ settings: WindowSettings) -> some View {
        group(Text("När det lyser")) {
            SettingMenuRow(
                symbol: "person.2",
                name: Text("Lyser"),
                value: Self.presenceShort(settings.presenceMode),
                options: WindowPresenceMode.allCases.map { ($0, String(localized: Self.presenceResource($0))) },
                selected: settings.presenceMode
            ) { mode in edit { $0.presenceMode = mode } }
            SettingToggleRow(symbol: "moon", name: Text("Släckt på natten"), isOn: settings.quiet != nil) { on in
                edit { $0.quiet = on ? WindowSettings.Quiet(from: window.defaults.quiet?.from ?? "23:30") : nil }
            }
            if let quiet = settings.quiet {
                TimeRow(symbol: "clock", name: Text("Från"), text: quiet.from) { text in
                    edit(settles: true) { $0.quiet = WindowSettings.Quiet(from: text) }
                }
            }
        }
    }

    static func presenceResource(_ mode: WindowPresenceMode) -> LocalizedStringResource {
        switch mode {
        case .room: "När någon är i rummet"
        case .home: "När någon är hemma"
        case .always: "Alltid när det är mörkt"
        }
    }

    // MARK: Brightness

    private func brightnessSection(_ settings: WindowSettings) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Ljusstyrka"))
            level(settings.brightness, label: Text("Ljusstyrka"), symbol: "sun.max", name: Text("Mörkt")) { value in
                edit(settles: true) { $0.brightness = value }
            }
            PlainGroup {
                SettingToggleRow(symbol: "sunset", name: Text("Starkare i skymningen"), isOn: settings.twilight != nil) { on in
                    edit { $0.twilight = on ? (window.defaults.twilight ?? WindowLevel(brightness: min(settings.brightness + 30, 100))) : nil }
                }
            }
            .disabled(!canEdit)
            if let twilight = settings.twilight {
                level(twilight.brightness, label: Text("Ljusstyrka i skymningen"), symbol: "sunset", name: Text("Skymning")) { value in
                    edit(settles: true) { $0.twilight = WindowLevel(brightness: value) }
                }
            }
        }
    }

    private func level(_ value: Int, label: Text, symbol: String, name: Text, set: @escaping (Int) -> Void) -> some View {
        FillBar(
            value: Double(value),
            colour: KelvinRamp.color(2400),
            spec: .lampRow,
            enabled: canEdit,
            valueText: Text("\(value) %"),
            label: label,
            spokenValue: { Text("\(Int($0)) procent") },
            onChange: { position, final in
                set(min(max(Int(position.rounded()), 1), 100))
                if final { flushSoon(immediately: true) }
            }
        ) {
            HStack(spacing: 0) {
                Image(systemName: symbol).lugnIcon(Icon.small)
                    .foregroundStyle(LugnColor.ink2)
                    .frame(width: 44, height: 44)
                name.lugnStyle(.name).foregroundStyle(LugnColor.ink)
            }
        }
    }

    // MARK: Season

    private func seasonSection(_ settings: WindowSettings) -> some View {
        let season = settings.season
        let tooShort = season.effects.count < WindowSettings.Season.minimumEffects
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Säsong"))
            PlainGroup {
                SettingToggleRow(symbol: "sparkles", name: Text("Animationer under säsongen"), isOn: season.enabled) { on in
                    edit { $0.season.enabled = on }
                }
                .disabled(!season.enabled && tooShort)
                SettingRow(symbol: "calendar", name: Text("Från"), nameInControl: true) {
                    MonthDayField(name: Text("Från"), value: MonthDay(season.from) ?? MonthDay(month: 12, day: 1)) { day in
                        edit { $0.season.from = day.text }
                    }
                }
                SettingRow(symbol: "calendar", name: Text("Till"), nameInControl: true) {
                    MonthDayField(name: Text("Till"), value: MonthDay(season.to) ?? MonthDay(month: 1, day: 6)) { day in
                        edit { $0.season.to = day.text }
                    }
                }
                SettingToggleRow(symbol: "sun.max", name: Text("Egen ljusstyrka"), isOn: season.brightness != nil) { on in
                    edit { $0.season.brightness = on ? (window.defaults.season.brightness ?? settings.brightness) : nil }
                }
                SettingToggleRow(symbol: "sunset", name: Text("Egen skymning"), isOn: season.twilight != nil) { on in
                    edit { $0.season.twilight = on ? (window.defaults.season.twilight ?? settings.twilight ?? WindowLevel(brightness: 90)) : nil }
                }
            }
            .disabled(!canEdit)
            if !season.enabled, tooShort {
                Text("Välj minst två animationer för att slå på säsongen.")
                    .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
            }
            if let brightness = season.brightness {
                level(brightness, label: Text("Ljusstyrka under säsongen"), symbol: "sun.max", name: Text("Säsong")) { value in
                    edit(settles: true) { $0.season.brightness = value }
                }
            }
            if let twilight = season.twilight {
                level(twilight.brightness, label: Text("Skymning under säsongen"), symbol: "sunset", name: Text("Säsongsskymning")) { value in
                    edit(settles: true) { $0.season.twilight = WindowLevel(brightness: value) }
                }
            }
        }
    }

    // MARK: Loop

    private func loopSection(_ settings: WindowSettings) -> some View {
        let season = settings.season
        let catalogue = !window.effectsAvailable.isEmpty
        let addable = EffectLoop.addable(window, effects: season.effects)
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Animationsloop"))
            PlainGroup {
                if season.effects.isEmpty {
                    InfoRow("sparkles", Text("Inga animationer"))
                }
                ForEach(Array(season.effects.enumerated()), id: \.element) { index, name in
                    LoopRow(
                        index: index,
                        name: name,
                        count: season.effects.count,
                        editable: catalogue,
                        canRemove: EffectLoop.canRemove(from: season.effects, seasonOn: season.enabled),
                        move: { offset in
                            if let next = EffectLoop.moving(at: index, by: offset, in: season.effects) { edit { $0.season.effects = next } }
                        },
                        remove: {
                            if let next = EffectLoop.removing(at: index, from: season.effects, seasonOn: season.enabled) { edit { $0.season.effects = next } }
                        }
                    )
                }
                if catalogue, !addable.isEmpty {
                    Menu {
                        ForEach(addable, id: \.self) { name in
                            Button { if let next = EffectLoop.adding(name, to: season.effects) { edit { $0.season.effects = next } } } label: { Text(verbatim: name) }
                        }
                    } label: {
                        SettingRow(symbol: "plus", name: Text("Lägg till animation")) { EmptyView() }
                            .foregroundStyle(LugnColor.ink)
                            .contentShape(.rect)
                    }
                }
                SettingMenuRow(
                    symbol: "timer",
                    name: Text("Byter var"),
                    value: Text(verbatim: WindowText.interval(season.intervalSeconds)),
                    options: WindowText.intervalOptions(current: season.intervalSeconds).map { ($0, WindowText.interval($0)) },
                    selected: season.intervalSeconds
                ) { seconds in edit { $0.season.intervalSeconds = seconds } }
            }
            .disabled(!canEdit)
            Group {
                if catalogue {
                    Text("\(season.effects.count) av högst \(WindowSettings.Season.maximumEffects). Minst \(WindowSettings.Season.minimumEffects) när säsongen är på.")
                } else {
                    Text("Listan med animationer kommer när Govee-bryggan svarar.")
                }
            }
            .lugnStyle(.status)
            .foregroundStyle(LugnColor.ink2)
        }
    }

    // MARK: Saving

    /// Applies `change` to the shown document. A fader or a picker
    /// (`settles`) saves once it rests; the rest save now.
    private func edit(settles: Bool = false, _ change: (inout WindowSettings) -> Void) {
        guard canEdit else { return }
        var next = shown
        change(&next)
        guard next != shown else { return }
        draft = next
        flushSoon(immediately: !settles)
    }

    private func flushSoon(immediately: Bool) {
        saveTask?.cancel()
        saveTask = Task {
            if !immediately {
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled else { return }
            }
            flush()
        }
    }

    /// Sends the draft, one write at a time: an edit made while a save is in
    /// flight goes out when it lands, with the new generation.
    private func flush() {
        guard let draft, !saving else { return }
        let current = store.snapshot?.settings?.window ?? window
        guard draft != current.settings else {
            self.draft = nil
            return
        }
        sent = draft
        store.change(.window(settings: draft, expectedGeneration: current.generation))
    }

    private func finished(_ phase: SettingWrite.Phase?) {
        switch phase {
        case .saved?:
            if draft == sent { draft = nil } else { flush() }
        case .conflict?, .failed?, .notAllowed?:
            // Show what the server has; the note says why.
            draft = nil
        default:
            break
        }
    }

    private func reset() {
        saveTask?.cancel()
        draft = nil
        let current = store.snapshot?.settings?.window ?? window
        store.change(.window(settings: nil, expectedGeneration: current.generation))
    }

    private func group<Rows: View>(_ title: Text, @ViewBuilder rows: () -> Rows) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(title)
            PlainGroup { rows() }.disabled(!canEdit)
        }
    }
}

/// One line on how the last window write went; shared by Fönsterljus and
/// the switch pages, whose timer lives in the same document.
struct WindowWriteNote: View {
    @Environment(RoomStore.self) private var store
    let window: WindowSettingsView?
    /// A capsule over the page's bottom edge instead of a line in the flow.
    var floating = false

    var body: some View {
        if let note {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: note.symbol).lugnIcon(Icon.small).foregroundStyle(note.colour)
                note.text.lugnStyle(.status).foregroundStyle(LugnColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, floating ? Space.x2 : 0)
            .padding(.vertical, floating ? 12 : 0)
            .frame(maxWidth: floating ? .infinity : nil, alignment: .leading)
            .background { if floating { RoundedRectangle(cornerRadius: Radius.row, style: .continuous).fill(.regularMaterial) } }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
            .transition(.opacity)
        }
    }

    private var note: (text: Text, symbol: String, colour: Color)? {
        if !store.canChangeSettings { return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2) }
        if window?.editable == false { return (Text("Lugn kan inte spara fönsterljuset just nu."), "exclamationmark.triangle", LugnColor.warn) }
        guard let write = store.settingWrite(.window) else { return nil }
        switch write.phase {
        case .saving: return (Text("Sparar…"), "arrow.triangle.2.circlepath", LugnColor.ink2)
        case .saved: return (Text("Sparat"), "checkmark.circle.fill", LugnColor.good)
        case .conflict: return (Text("Någon annan ändrade samtidigt. Här är det som gäller nu, gör om din ändring."), "arrow.clockwise", LugnColor.warn)
        case .notAllowed: return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2)
        case let .failed(reason): return (Self.failure(reason), "exclamationmark.triangle", LugnColor.bad)
        }
    }

    static func failure(_ reason: String?) -> Text {
        switch reason {
        case "window_effect_unavailable": Text("En animation finns inte längre. Välj en annan.")
        case "window_switch_unknown": Text("Lugn känner inte till det uttaget längre.")
        case "window_settings_unavailable": Text("Lugn kan inte spara fönsterljuset just nu.")
        case "invalid_setting_input": Text("Lugn tog inte emot värdet.")
        case "rate_limited": Text("För många ändringar. Vänta lite.")
        default: Text("Kunde inte spara.")
        }
    }
}

/// A row with a time picker (`HH:MM`).
struct TimeRow: View {
    let symbol: String
    let name: Text
    let text: String
    let set: (String) -> Void

    var body: some View {
        SettingRow(symbol: symbol, name: name, nameInControl: true) {
            DatePicker(
                selection: Binding(get: { ClockTime.date(text) ?? Date() }, set: { set(ClockTime.text($0)) }),
                displayedComponents: .hourAndMinute
            ) { name }
                .labelsHidden()
                .environment(\.locale, Locale(identifier: "sv_SE"))
        }
    }
}

/// Day and month, two menus: the season repeats every year.
struct MonthDayField: View {
    let name: Text
    let value: MonthDay
    let set: (MonthDay) -> Void

    var body: some View {
        HStack(spacing: 6) {
            Menu {
                Picker(selection: Binding(get: { value.day }, set: { set(MonthDay(month: value.month, day: $0)) })) {
                    ForEach(1...MonthDay.days(in: value.month), id: \.self) { Text(verbatim: "\($0)").tag($0) }
                } label: { Text("Dag") }
            } label: {
                chip(Text(verbatim: "\(value.day)"))
            }
            .accessibilityLabel(Text("\(name), dag"))
            .accessibilityValue(Text(verbatim: "\(value.day)"))
            Menu {
                Picker(selection: Binding(get: { value.month }, set: { set(MonthDay(month: $0, day: value.day)) })) {
                    ForEach(1...12, id: \.self) { Text(verbatim: MonthDay.monthName($0)).tag($0) }
                } label: { Text("Månad") }
            } label: {
                chip(Text(verbatim: MonthDay.monthName(value.month)))
            }
            .accessibilityLabel(Text("\(name), månad"))
            .accessibilityValue(Text(verbatim: MonthDay.monthName(value.month)))
        }
    }

    private func chip(_ text: Text) -> some View {
        text.lugnStyle(.value)
            .foregroundStyle(LugnColor.ink)
            .padding(.horizontal, 12)
            .frame(minWidth: 44, minHeight: 36)
            .background(LugnColor.raised2, in: .capsule)
            .frame(minHeight: 44)
            .contentShape(.rect)
    }
}

/// One effect in the loop: its place, its name, and (with the catalogue)
/// earlier, later and remove.
private struct LoopRow: View {
    let index: Int
    let name: String
    let count: Int
    let editable: Bool
    let canRemove: Bool
    let move: (Int) -> Void
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            Text(verbatim: "\(index + 1)")
                .lugnStyle(.value)
                .foregroundStyle(LugnColor.ink3)
                .frame(width: 24)
                .accessibilityHidden(true)
            Text(verbatim: name)
                .lugnStyle(.text)
                .foregroundStyle(LugnColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: Space.x1)
            if editable {
                button("chevron.up", Text("Flytta upp \(name)"), enabled: index > 0) { move(-1) }
                button("chevron.down", Text("Flytta ner \(name)"), enabled: index < count - 1) { move(1) }
                button("minus.circle", Text("Ta bort \(name)"), enabled: canRemove, tone: LugnColor.bad, action: remove)
            }
        }
        .padding(.leading, Space.x2)
        .padding(.trailing, 6)
        .frame(minHeight: 52)
        .accessibilityElement(children: .contain)
    }

    private func button(_ symbol: String, _ label: Text, enabled: Bool, tone: Color = LugnColor.ink2, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).lugnIcon(Icon.small, weight: .semibold)
                .foregroundStyle(enabled ? tone : LugnColor.ink3.opacity(0.5))
                .frame(width: 40, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(label)
    }
}
