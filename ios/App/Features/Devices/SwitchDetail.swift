import LugnDesign
import LugnKit
import SwiftUI

/// A switch's page (Ljusstakar, a plug): on or off now (`switch.set`), and
/// for a switch the window season schedules, its timer, saved in the
/// season's `switches` entry through `settings.window`.
struct SwitchDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let item: SwitchView
    let window: WindowSettingsView?

    @State private var toggles = 0
    @State private var saveTask: Task<Void, Never>?

    // MARK: Shared with the tile

    /// The requested position while a switch command is under way.
    static func shownOn(_ item: SwitchView, pending: PendingCommand?) -> Bool? {
        if case let .setSwitch(_, requested)? = pending?.command, pending?.phase.isTerminal == false { return requested }
        return item.on
    }

    static func value(_ item: SwitchView, on: Bool?) -> Text {
        guard item.isAvailable else { return Text("Svarar inte") }
        return on.map { $0 ? Text("På") : Text("Av") } ?? Text(verbatim: "–")
    }

    static func symbol(_ item: SwitchView, on: Bool?) -> String {
        let candle = item.schedule != .none
        return candle ? (on == true ? "flame.fill" : "flame") : "powerplug"
    }

    static func timer(_ timer: SwitchTimer) -> Text {
        switch timer {
        case .window: Text("Följer fönsterljuset")
        case .times: Text("Egna tider")
        case .off: Text("Av")
        }
    }

    static func timerResource(_ timer: SwitchTimer) -> LocalizedStringResource {
        switch timer {
        case .window: "Följer fönsterljuset"
        case .times: "Egna tider"
        case .off: "Av"
        }
    }

    // MARK: Page

    private var entry: WindowSwitchSetting? {
        guard let window else { return nil }
        if let write = store.settingWrite(.window), write.isSaving, case let .window(settings, _) = write.change {
            return (settings ?? window.defaults).season.switchSetting(item.id)
        }
        return window.settings.season.switchSetting(item.id)
    }

    private var canEdit: Bool { store.canChangeSettings && window?.editable == true }

    var body: some View {
        let pending = store.pending(.switchPower(item.id))
        let on = Self.shownOn(item, pending: pending)
        DetailPage {
            DetailHeader(value: Self.value(item, on: on), detail: pending.map { Copy.phase($0) }, valueColour: item.isAvailable ? LugnColor.ink : LugnColor.bad) {
                GlyphDisc(symbol: Self.symbol(item, on: on), tint: on == true ? RoomLook.active(store, scheme: scheme) : nil, size: 64)
            } trailing: {
                Toggle(isOn: Binding(get: { on ?? false }, set: { new in
                    toggles += 1
                    store.send(.setSwitch(item.id, on: new))
                })) { Text(verbatim: item.name) }
                    .labelsHidden()
                    .disabled(!item.isAvailable)
            }
            .haptic(.transport, trigger: toggles)
            if item.schedule != .none {
                Text("Slår du av eller på här gäller det till nästa ändring i schemat.")
                    .lugnStyle(.status)
                    .foregroundStyle(LugnColor.ink2)
            }
            if let window, let entry {
                timerSection(entry, window: window)
            }
        }
    }

    private func timerSection(_ entry: WindowSwitchSetting, window: WindowSettingsView) -> some View {
        let timer = SwitchTimer(entry.mode)
        let season = window.settings.season
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Timer"))
            WindowWriteNote(window: window)
            PlainGroup {
                SettingMenuRow(
                    symbol: "timer",
                    name: Text("Timer"),
                    value: Self.timer(timer),
                    options: SwitchTimer.allCases.map { ($0, String(localized: Self.timerResource($0))) },
                    selected: timer
                ) { choice in save(choice.setting(from: entry)) }
                if timer == .times {
                    TimeRow(symbol: "sunset", name: Text("Tänds"), text: entry.on ?? SwitchTimer.defaultOn) { text in
                        save(WindowSwitchSetting(id: entry.id, mode: .times, on: text, off: entry.off ?? SwitchTimer.defaultOff), settles: true)
                    }
                    TimeRow(symbol: "moon", name: Text("Släcks"), text: entry.off ?? SwitchTimer.defaultOff) { text in
                        save(WindowSwitchSetting(id: entry.id, mode: .times, on: entry.on ?? SwitchTimer.defaultOn, off: text), settles: true)
                    }
                }
            }
            .disabled(!canEdit)
            Group {
                if season.enabled {
                    Text("Timern går bara under säsongen, \(Text(verbatim: WindowText.seasonDates(season))).")
                } else {
                    Text("Timern går bara under säsongen, och säsongen är avstängd under Fönsterljus.")
                }
            }
            .lugnStyle(.status)
            .foregroundStyle(LugnColor.ink2)
            if timer == .times, entry.on == entry.off {
                Text("Tänds och släcks kan inte vara samma tid.")
                    .lugnStyle(.status).foregroundStyle(LugnColor.warn)
            }
        }
    }

    /// Saves the entry; a time picker (`settles`) once it rests. One write
    /// at a time, each with the newest generation.
    private func save(_ entry: WindowSwitchSetting, settles: Bool = false) {
        saveTask?.cancel()
        saveTask = Task {
            if settles {
                try? await Task.sleep(for: .milliseconds(700))
                guard !Task.isCancelled else { return }
            }
            for _ in 0..<50 where store.settingWrite(.window)?.isSaving == true {
                try? await Task.sleep(for: .milliseconds(100))
            }
            guard !Task.isCancelled, store.canChangeSettings,
                  let current = store.snapshot?.settings?.window ?? window, current.editable,
                  let next = SwitchTimer.settings(current.settings, with: entry), next != current.settings
            else { return }
            store.change(.window(settings: next, expectedGeneration: current.generation))
        }
    }
}
