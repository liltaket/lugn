import LugnDesign
import LugnKit
import SwiftUI

// Device settings from the server's `settings` section. Every device sheet
// ends with `DeviceSettingsSection`; it draws that device's settings as one
// plain group under "Inställningar". Writes go through `RoomStore.change`:
// a control shows the requested value only while the write is in flight,
// then whatever the server answered. A phone without `settings:write` sees
// the same rows, disabled, and one line on how to pair again.

/// Where each device's own settings go.
struct DeviceSettingsSection: View {
    @Environment(RoomStore.self) private var store
    let device: DeviceRoute

    var body: some View {
        if let room = store.snapshot {
            content(room)
        }
    }

    @ViewBuilder
    private func content(_ room: StateView) -> some View {
        let quick = QuickPlacement.items(for: device, in: room)
        switch device {
        case let .speaker(id):
            if let volume = room.settings?.musicVolume {
                SettingsBlock(slots: [.musicVolume]) {
                    SpeakerSettingRows(volume: volume, target: id)
                }
            }
        case .presence:
            PresenceSettings(room: room, quick: quick)
        case let .computer(id):
            if let display = room.settings?.display, let computer = display.computers.first(where: { $0.deviceId == id }) {
                SettingsBlock(slots: [.display(id)] + quick.map { .quick($0.id) }) {
                    DisplaySettingRows(computer: computer, generation: display.generation)
                    ForEach(quick) { QuickSettingRow(item: $0) }
                }
            } else if !quick.isEmpty {
                QuickSettingsBlock(items: quick)
            }
        case .air, .hub:
            QuickSettingsBlock(items: quick)
        case .lugn:
            QuickSettingsBlock(items: quick, title: Text("Rummet"))
        // A lamp's values in a scene live in the scene editor.
        case .lamp, .scenes, .routine, .printer, .windowLighting, .switchDevice, .wake:
            EmptyView()
        }
    }
}

// MARK: Placement of the quick settings

/// The server's quick settings, each in the sheet of what it changes. Known
/// ids go to their device; anything else (and anything whose device is not
/// in this room) goes to the Lugn sheet, drawn from its label and kind.
enum QuickPlacement {
    enum Home: Equatable {
        case presence, air, hubs, computer(String), lugn
        /// Shown elsewhere already.
        case covered
    }

    static func home(_ item: QuickSetting, in room: StateView) -> Home {
        switch item.id {
        case "exitGrace", "chime": return .presence
        case "airPpm": return room.environment == nil ? .lugn : .air
        case "film", "away", "cameraAuto": return (room.hubs ?? []).isEmpty ? .lugn : .hubs
        // The rear's Musik chip on the monitor light bar's page holds it.
        case "musicLight":
            if room.firmware?.contains(where: { $0.rear != nil }) == true { return .covered }
            return (room.hubs ?? []).isEmpty ? .lugn : .hubs
        case "displaySleep":
            // The first managed display's delay. Its computer's own settings
            // already hold the same value; without them it goes to Lugn.
            let managed = room.settings?.display?.computers.map(\.deviceId) ?? []
            return room.computer.contains { managed.contains($0.deviceId) } ? .covered : .lugn
        default: return .lugn
        }
    }

    static func items(for route: DeviceRoute, in room: StateView) -> [QuickSetting] {
        let wanted: Home? = switch route {
        case .presence: .presence
        case .air: .air
        case .hub: .hubs
        case let .computer(id): .computer(id)
        case .lugn: .lugn
        default: nil
        }
        guard let wanted else { return [] }
        return (room.settings?.quick ?? []).filter { $0.kind != .unknown && home($0, in: room) == wanted }
    }

    static func symbol(_ id: String) -> String {
        switch id {
        case "exitGrace": "timer"
        case "chime": "bell"
        case "airPpm": "wind"
        case "displaySleep": "display"
        case "film": "film"
        case "away": "house"
        case "cameraAuto": "video"
        default: "slider.horizontal.3"
        }
    }
}

// MARK: The block

/// "Inställningar", a plain group of rows, and one short line when a write
/// went wrong or the phone may only read.
struct SettingsBlock<Rows: View>: View {
    @Environment(RoomStore.self) private var store
    /// `nil` where the rows sit under a heading of their own.
    var title: Text? = Text("Inställningar")
    /// The writes whose outcome this block reports.
    let slots: [SettingSlot]
    @ViewBuilder var rows: Rows

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { SectionTitle(title) }
            PlainGroup { rows }
                .disabled(!store.canChangeSettings)
            if let note {
                note
                    .lugnStyle(.status)
                    .foregroundStyle(LugnColor.ink2)
                    .transition(.opacity)
            }
        }
        .padding(.top, Space.x1)
        .animation(LugnMotion.quick, value: noteKey)
    }

    private var noteKey: String {
        store.canChangeSettings ? String(describing: latest?.phase) : "read-only"
    }

    private var latest: SettingWrite? {
        slots.compactMap { store.settingWrite($0) }.max { $0.since < $1.since }
    }

    private var note: Text? {
        if !store.canChangeSettings { return Text("Para ihop igen med en ny kod för att ändra.") }
        switch latest?.phase {
        case .conflict?: return Text("Ändrad på annat håll. Visar det nya.")
        case let .failed(reason)?: return reason == "rate_limited" ? Text("För många ändringar. Vänta lite.") : Text("Kunde inte spara.")
        default: return nil
        }
    }
}

struct QuickSettingsBlock: View {
    let items: [QuickSetting]
    var title = Text("Inställningar")

    var body: some View {
        if !items.isEmpty {
            SettingsBlock(title: title, slots: items.map { .quick($0.id) }) {
                ForEach(items) { QuickSettingRow(item: $0) }
            }
        }
    }
}

// MARK: Rows

/// Icon, name, and a trailing control, in `InfoRow`'s anatomy.
struct SettingRow<Trailing: View>: View {
    let symbol: String
    let name: Text
    var saving = false
    /// Icon and name colour (a warning row).
    var tone: Color?
    /// The trailing control already carries the name for VoiceOver.
    var nameInControl = false
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).lugnIcon(Icon.small)
                .foregroundStyle(tone ?? LugnColor.ink2)
                .frame(width: 24)
                .accessibilityHidden(true)
            name.lugnStyle(.text).foregroundStyle(tone ?? LugnColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityHidden(nameInControl)
            Spacer(minLength: Space.x1)
            if saving {
                ProgressView().controlSize(.small).accessibilityLabel(Text("Sparar"))
            }
            trailing
        }
        .padding(.horizontal, Space.x2)
        .padding(.vertical, 6)
        .frame(minHeight: 52)
    }
}

struct SettingToggleRow: View {
    let symbol: String
    let name: Text
    let isOn: Bool
    var saving = false
    let set: @MainActor @Sendable (Bool) -> Void

    var body: some View {
        SettingRow(symbol: symbol, name: name, saving: saving, nameInControl: true) {
            Toggle(isOn: Binding(get: { isOn }, set: { @MainActor on in set(on) })) { name }
                .labelsHidden()
        }
    }
}

/// A row whose value opens a menu of choices.
struct SettingMenuRow<Value: Hashable>: View {
    let symbol: String
    let name: Text
    let value: Text
    let options: [(value: Value, label: String)]
    let selected: Value?
    var saving = false
    let set: (Value) -> Void

    @Environment(\.isEnabled) private var enabled

    var body: some View {
        SettingRow(symbol: symbol, name: name, saving: saving, nameInControl: true) {
            Menu {
                Picker(selection: Binding(get: { selected }, set: { if let new = $0 { set(new) } })) {
                    ForEach(options, id: \.value) { option in
                        Text(verbatim: option.label).tag(Optional(option.value))
                    }
                } label: {
                    name
                }
            } label: {
                HStack(spacing: 4) {
                    value.lugnStyle(.value)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(enabled ? LugnColor.ink2 : LugnColor.ink3)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .accessibilityLabel(name)
            .accessibilityValue(value)
        }
    }
}

/// One server quick setting, drawn from its kind, label and choices.
struct QuickSettingRow: View {
    @Environment(RoomStore.self) private var store
    let item: QuickSetting

    var body: some View {
        let write = store.settingWrite(.quick(item.id))
        let saving = write?.isSaving == true
        // While the write is in flight the row shows what was asked for.
        let shown: JSONValue = if saving, case let .quick(_, value)? = write?.change { value } else { item.value }
        switch item.kind {
        case .toggle:
            SettingToggleRow(symbol: QuickPlacement.symbol(item.id), name: Text(verbatim: item.label), isOn: shown.boolValue ?? false, saving: saving) { on in
                store.change(.quick(id: item.id, value: .bool(on)))
            }
        case .choice:
            let choices = item.choices ?? []
            let label = choices.first { $0.value == shown }?.label
            SettingMenuRow(
                symbol: QuickPlacement.symbol(item.id),
                name: Text(verbatim: item.label),
                value: label.map { Text(verbatim: $0) } ?? Text("Annat"),
                options: choices.map { (value: $0.value, label: $0.label) },
                selected: label == nil ? nil : shown,
                saving: saving
            ) { value in
                store.change(.quick(id: item.id, value: value))
            }
        case .unknown:
            EmptyView()
        }
    }
}

// MARK: Speaker

/// The automatic volume document: the switch, then (while it is on) this
/// player's base, the change for more people, and the floor and ceiling.
/// Every row sends the whole document with the copy it replaces.
struct SpeakerSettingRows: View {
    @Environment(RoomStore.self) private var store
    let volume: MusicVolumeSettingsView
    let target: MusicTargetID

    /// What the rows show: the request while it is in flight.
    private var shown: MusicVolumeSettings {
        if let write = store.settingWrite(.musicVolume), write.isSaving, case let .musicVolume(settings, _) = write.change { return settings }
        return volume.settings
    }

    var body: some View {
        let saving = store.settingWrite(.musicVolume)?.isSaving == true
        let current = shown
        Group {
            SettingToggleRow(symbol: "dial.medium", name: Text("Automatisk volym"), isOn: current.enabled, saving: saving) { on in
                save { $0.enabled = on }
            }
            if current.enabled {
                percentRow("speaker.wave.2", Text("Grundvolym"), [10, 15, 20, 25, 30, 35, 40, 50, 60], current.baseVolume(for: target)) { value in
                    save { $0.setBaseVolume(value, for: target) }
                }
                if let offset = current.personOffset {
                    let options = PercentChoices.options([0, -5, -10, -15, -20], current: offset)
                    SettingMenuRow(
                        symbol: "person.2",
                        name: Text("Fler i rummet"),
                        value: Text(verbatim: SpeakerSettingRows.signed(PercentChoices.percent(offset) ?? 0)),
                        options: options.map { (value: $0, label: SpeakerSettingRows.signed($0)) },
                        selected: PercentChoices.percent(offset)
                    ) { value in
                        save { $0.personOffset = Double(value) / 100 }
                    }
                }
                if let minimum = current.minimum {
                    percentRow("speaker.wave.1", Text("Lägst"), [0, 5, 10, 15, 20], minimum) { value in save { $0.minimum = value } }
                }
                if let maximum = current.maximum {
                    percentRow("speaker.wave.3", Text("Högst"), [50, 60, 70, 80, 90, 100], maximum) { value in save { $0.maximum = value } }
                }
            }
        }
        .disabled(!volume.editable)
    }

    private func percentRow(_ symbol: String, _ name: Text, _ standard: [Int], _ value: Double, set: @escaping (Double) -> Void) -> some View {
        let options = PercentChoices.options(standard, current: value)
        let percent = PercentChoices.percent(value) ?? 0
        return SettingMenuRow(
            symbol: symbol,
            name: name,
            value: Text("\(percent) %"),
            options: options.map { (value: $0, label: String(localized: "\($0) %")) },
            selected: percent
        ) { chosen in
            set(Double(chosen) / 100)
        }
    }

    /// "−10 %", "0 %".
    static func signed(_ percent: Int) -> String {
        percent < 0 ? "\u{2212}\(-percent)\u{00A0}%" : "\(percent)\u{00A0}%"
    }

    private func save(_ edit: (inout MusicVolumeSettings) -> Void) {
        var next = volume.settings
        edit(&next)
        guard next != volume.settings else { return }
        store.change(.musicVolume(settings: next, expected: volume.settings))
    }
}

// MARK: Computer display

struct DisplaySettingRows: View {
    @Environment(RoomStore.self) private var store
    let computer: DisplayComputerSettings
    let generation: String

    /// The delays the panel offers, plus the current one if it is another.
    private var delays: [(value: Int, label: String)] {
        var minutes = [1, 2, 5, 10, 15, 30, 60]
        if let current = settings.offAfterEmptyMs, current % 60_000 == 0, !minutes.contains(current / 60_000) {
            minutes.append(current / 60_000)
            minutes.sort()
        }
        return minutes.map { (value: $0 * 60_000, label: String(localized: "\($0) min")) }
    }

    /// What the rows show: the request while it is in flight.
    private var settings: DisplayPowerSettings {
        if let write = store.settingWrite(.display(computer.deviceId)), write.isSaving,
           case let .display(_, requested, _) = write.change {
            return requested ?? computer.defaults
        }
        return computer.settings
    }

    var body: some View {
        let saving = store.settingWrite(.display(computer.deviceId))?.isSaving == true
        let current = settings
        SettingToggleRow(symbol: "display", name: Text("Släck när rummet är tomt"), isOn: current.enabled, saving: saving) { on in
            save { $0.enabled = on }
        }
        if current.enabled {
            let delay = current.offAfterEmptyMs
            let label = delays.first { $0.value == delay }?.label
            SettingMenuRow(
                symbol: "timer",
                name: Text("Efter"),
                value: label.map { Text(verbatim: $0) } ?? Text("Annat"),
                options: delays,
                selected: label == nil ? nil : delay
            ) { value in
                save { $0.offAfterEmptyMs = value }
            }
            SettingToggleRow(symbol: "figure.walk.arrival", name: Text("Tänd när någon kommer"), isOn: current.wakeOnEntry) { on in
                save { $0.wakeOnEntry = on }
            }
            SettingToggleRow(symbol: "house.slash", name: Text("Släckt när ingen är hemma"), isOn: current.ensureOffWhenAway) { on in
                save { $0.ensureOffWhenAway = on }
            }
        }
        if computer.customized {
            Button {
                store.change(.display(deviceId: computer.deviceId, settings: nil, expectedGeneration: generation))
            } label: {
                SettingRow(symbol: "arrow.counterclockwise", name: Text("Återställ")) { EmptyView() }
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    private func save(_ edit: (inout DisplayPowerSettings) -> Void) {
        var next = computer.settings
        edit(&next)
        store.change(.display(deviceId: computer.deviceId, settings: next, expectedGeneration: generation))
    }
}

// MARK: Presence

/// The count correction (a command, so it needs only `commands:write`) and
/// the presence quick settings.
struct PresenceSettings: View {
    @Environment(RoomStore.self) private var store
    let room: StateView
    let quick: [QuickSetting]
    @State private var draft: Int?

    private var reported: Int? {
        switch room.presence.state {
        case .confirmedEmpty: 0
        case .occupied: room.presence.personCount
        case .unknown: nil
        }
    }

    var body: some View {
        let pending = store.pending(.personCount)
        let count = draft ?? reported ?? 0
        let changed = draft != nil && draft != reported
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Rätta antalet"))
            PlainGroup {
                SettingRow(symbol: "person.2", name: Text("Personer")) {
                    HStack(spacing: Space.x1) {
                        PhaseGlyph(command: pending)
                        stepButton("minus", label: Text("Färre"), enabled: count > 0) { draft = count - 1 }
                        Text(verbatim: "\(count)")
                            .lugnStyle(.valueStrong)
                            .foregroundStyle(LugnColor.ink)
                            .monospacedDigit()
                            .frame(minWidth: 28)
                            .contentTransition(.numericText())
                            .accessibilityHidden(true)
                        stepButton("plus", label: Text("Fler"), enabled: count < 10) { draft = count + 1 }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityValue(Text("\(count)"))
                if changed, count == 0 {
                    SettingRow(symbol: "exclamationmark.triangle.fill", name: Text("0 släcker alla lampor"), tone: LugnColor.warn) { EmptyView() }
                        .accessibilityElement(children: .combine)
                }
            }
            if let note = failureNote(pending) {
                note
                    .lugnStyle(.status)
                    .foregroundStyle(LugnColor.ink2)
                    .transition(.opacity)
            }
            if changed {
                ActionButton(title: count == 0 ? Text("Töm rummet") : Text("Rätta till \(count)"), symbol: count == 0 ? "lightbulb.slash" : "checkmark", prominent: count != 0, role: count == 0 ? .destructive : nil) {
                    store.send(.setPersonCount(count))
                    draft = nil
                }
                .transition(.opacity)
            }
        }
        .padding(.top, Space.x1)
        .animation(LugnMotion.quick, value: changed)
        .animation(LugnMotion.quick, value: failureNote(pending) == nil)
        .onChange(of: reported) { draft = nil }
        QuickSettingsBlock(items: quick)
    }

    /// One line when the server refused the correction. A server without a
    /// doorway sensor answers `target_not_configured`.
    private func failureNote(_ pending: PendingCommand?) -> Text? {
        guard case let .failed(failure)? = pending?.phase else { return nil }
        if failure == .rejected(reason: "target_not_configured") { return Text("Ingen sensor att rätta.") }
        return Copy.failure(failure)
    }

    private func stepButton(_ symbol: String, label: Text, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(LugnColor.ink)
                .frame(width: 36, height: 36)
                .background(LugnColor.raised2, in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
        .accessibilityLabel(label)
    }
}

// MARK: Printer

struct PrinterDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let printer: PrinterView

    static func status(_ printer: PrinterView) -> Text {
        switch printer.status {
        case .printing: printer.progress.map { Text("\(Int($0)) %") } ?? Text("Skriver ut")
        case .preparing: Text("Förbereder")
        case .paused: Text("Pausad")
        case .finished: Text("Klar")
        case .failed: Text("Misslyckades")
        case .idle: Text("Ledig")
        case .offline: Text("Offline")
        case .unknown: Text("Okänt")
        }
    }

    static func statusColour(_ printer: PrinterView) -> Color? {
        switch printer.status {
        case .failed: LugnColor.bad
        case .paused: LugnColor.warn
        case .offline: LugnColor.ink3
        default: nil
        }
    }

    /// The sheet's big line: the time left while printing, else the status.
    private var headline: Text {
        if printer.status == .printing, let minutes = printer.remainingMinutes {
            return Text("\(PrinterDetail.remaining(minutes)) kvar")
        }
        return printer.status == .printing ? Text("Skriver ut") : PrinterDetail.status(printer)
    }

    static func remaining(_ minutes: Double) -> Text {
        let total = Int(minutes.rounded())
        if total >= 60 { return Text("\(total / 60) h \(total % 60) min") }
        return Text("\(total) min")
    }

    var body: some View {
        let colour = PrinterDetail.statusColour(printer) ?? LugnColor.ink
        let showsProgress = printer.progress != nil && (printer.isActive || printer.status == .finished)
        DetailPage {
            DetailHeader(value: headline, detail: printer.task.map { Text(verbatim: $0) }, valueColour: colour) {
                if showsProgress, let progress = printer.progress {
                    ProgressRing(fraction: progress / 100, colour: colour, size: 72, lineWidth: 5) {
                        Text(verbatim: "\(Int(progress))")
                            .lugnStyle(.section)
                            .foregroundStyle(LugnColor.ink)
                            .contentTransition(.numericText())
                    }
                    .accessibilityElement()
                    .accessibilityLabel(Text("Utskrift"))
                    .accessibilityValue(Text("\(Int(progress)) procent"))
                } else {
                    GlyphDisc(symbol: "printer.fill", size: 64)
                }
            }
            PlainGroup {
                if printer.isActive, let ends = printer.endsAt {
                    InfoRow("clock", Text("Klar"), value: Text(verbatim: LugnFormat.time(ends)))
                }
                if let layer = printer.layer, let total = printer.totalLayers {
                    InfoRow("square.stack.3d.up", Text("Lager"), value: Text("\(layer) av \(total)"))
                }
                if let nozzle = printer.nozzle {
                    InfoRow("flame", Text("Munstycke"), value: Text(verbatim: "\(Int(nozzle.current.rounded())) °C"))
                }
                if let bed = printer.bed {
                    InfoRow("square.bottomthird.inset.filled", Text("Bädd"), value: Text(verbatim: "\(Int(bed.current.rounded())) °C"))
                }
                if let light = printer.light {
                    InfoRow(light ? "lightbulb.fill" : "lightbulb", Text("Lampa"), value: light ? Text("På") : Text("Av"))
                }
            }
            DeviceSettingsSection(device: .printer)
        }
    }
}

// MARK: Hubs

struct HubDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let hub: HubView

    static func name(_ hub: HubView) -> String {
        switch hub.role {
        case .bed: String(localized: "Sänghubben")
        case .desk: String(localized: "Skrivbordshubben")
        case .unknown: String(localized: "Hub \(hub.id)")
        }
    }

    /// The name on an Enheter tile, short like the lamps' names there.
    static func shortName(_ hub: HubView) -> String {
        switch hub.role {
        case .bed: String(localized: "Sänghub")
        case .desk: String(localized: "Skrivbordshub")
        case .unknown: String(localized: "Hub \(hub.id)")
        }
    }

    static func state(_ state: HubState) -> Text {
        switch state {
        case .live: Text("Visar Lugn")
        case .starting: Text("Startar")
        case .managed: Text("Ansluter")
        case .yielding: Text("Upptagen")
        case .offline: Text("Svarar inte")
        case .error: Text("Fel")
        case .unknown: Text("Okänt")
        }
    }

    static func stateColour(_ state: HubState) -> Color? {
        switch state {
        case .offline, .error: LugnColor.bad
        case .yielding, .starting, .managed: LugnColor.warn
        case .live, .unknown: nil
        }
    }

    var body: some View {
        DetailPage {
            DetailHeader(value: HubDetail.state(hub.state), valueColour: HubDetail.stateColour(hub.state) ?? LugnColor.ink) {
                GlyphDisc(symbol: "ipad.landscape", tint: hub.state == .live ? RoomLook.active(store, scheme: scheme) : nil, size: 64)
            }
            Text(verbatim: hub.message)
                .lugnStyle(.status)
                .foregroundStyle(LugnColor.ink2)
            DeviceSettingsSection(device: .hub(hub.id))
        }
    }
}
