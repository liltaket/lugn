import LugnDesign
import LugnKit
import SwiftUI

/// A routine. Godnatt has its own page (the evening fade and the morning
/// it plans); any other routine shows when it runs next, start and skip.
struct RoutineDetail: View {
    let id: RoutineID
    let room: StateView

    static func name(_ id: RoutineID, room: StateView) -> Text {
        switch id {
        case .bedtimeNight: return Text("Godnatt")
        case .bedtimeMorning: return Text("God morgon")
        default:
            if let run = room.routines?.next.first(where: { $0.routineId == id }) { return Text(verbatim: run.name) }
            return Text(verbatim: id.rawValue)
        }
    }

    var body: some View {
        if id == .bedtimeNight, let routines = room.routines, let bedtime = routines.bedtime {
            BedtimeDetail(room: room, bedtime: bedtime, generation: routines.generation)
        } else {
            OtherRoutineDetail(id: id, room: room)
        }
    }
}

// MARK: Godnatt

private struct BedtimeDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let room: StateView
    let bedtime: BedtimeView
    let generation: String?

    @State private var asksWakeChoice = false
    @State private var wake = Bedtime.date(from: "07:00")
    @State private var mode: BedtimeRequest.Mode = .auto
    @State private var music = false
    @State private var edited = false

    var body: some View {
        let running = Bedtime.isRunning(room)
        DetailPage {
            if running, let run = Bedtime.running(room) {
                DetailHeader(value: Text("Pågår"), detail: Text("Startade \(LugnFormat.time(run.startedAt))")) {
                    GlyphDisc(symbol: "moon.zzz.fill", tint: RoomLook.active(store, scheme: scheme), size: 64)
                } trailing: {
                    PhaseGlyph(command: store.pending(.bedtime))
                }
            }

            if bedtime.ready != nil, bedtime.morningAvailable {
                ActionButton(title: Text("God morgon"), symbol: "sunrise.fill", prominent: true) {
                    Bedtime.send(.morning, generation: generation, store: store)
                }
                .disabled(generation == nil)
            }
            if running {
                ActionButton(title: Text("Avbryt Godnatt"), symbol: "xmark") {
                    store.send(.routine(.bedtimeNight, .cancel))
                }
            } else if bedtime.nightAvailable {
                ActionButton(title: Text("Starta Godnatt"), symbol: "moon.fill", prominent: true) {
                    asksWakeChoice = true
                }
                .disabled(generation == nil)
                .overlay(alignment: .trailing) { PhaseGlyph(command: store.pending(.bedtime)).padding(.trailing, Space.x2) }
            }

            SectionTitle(Text("Imorgon bitti"))
                .padding(.top, Space.x1)
            PlainGroup {
                HStack {
                    Label { Text("Väckning") } icon: { Image(systemName: "alarm").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2) }
                        .lugnStyle(.text)
                    Spacer()
                    DatePicker(selection: $wake.onChange { edited = true }, displayedComponents: .hourAndMinute) { Text("Väckning") }
                        .labelsHidden()
                }
                .padding(.horizontal, Space.x2)
                .frame(minHeight: 52)
                Picker(selection: $mode.onChange { edited = true }) {
                    Text("Ljus").tag(BedtimeRequest.Mode.auto)
                    Text("Knapp").tag(BedtimeRequest.Mode.button)
                } label: {
                    Text("Sätt")
                }
                .pickerStyle(.segmented)
                .padding(Space.x2)
                if bedtime.musicAvailable {
                    Toggle(isOn: $music.onChange { edited = true }) {
                        Label { Text("Musik") } icon: { Image(systemName: "music.note").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2) }
                            .lugnStyle(.text)
                    }
                    .padding(.horizontal, Space.x2)
                    .frame(minHeight: 52)
                }
            }
            .disabled(generation == nil)
            HStack(spacing: 10) {
                if bedtime.plan != nil {
                    ActionButton(title: Text("Ta bort"), symbol: "trash", role: .destructive) {
                        Bedtime.send(.clear, generation: generation, store: store)
                    }
                }
                ActionButton(title: Text("Spara"), symbol: "checkmark", prominent: edited) {
                    Bedtime.send(.plan, mode: mode, wakeTime: Bedtime.time(from: wake), music: music, generation: generation, store: store)
                    edited = false
                }
                .disabled(!edited || generation == nil)
            }
            DeviceSettingsSection(device: .routine(.bedtimeNight))
        }
        .onAppear(perform: load)
        .bedtimeDialog(isPresented: $asksWakeChoice, bedtime: bedtime, generation: generation)
    }

    private func load() {
        guard !edited else { return }
        wake = Bedtime.date(from: bedtime.plan?.time ?? "07:00")
        mode = bedtime.plan?.mode == .button ? .button : .auto
        music = bedtime.plan?.music ?? false
    }
}

// MARK: Other routines

private struct OtherRoutineDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let id: RoutineID
    let room: StateView

    var body: some View {
        let next = room.routines?.next.first { $0.routineId == id }
        let running = room.routines?.running.first { $0.routineId == id }
        DetailPage {
            DetailHeader(
                value: running != nil ? Text("Pågår") : (next.map { Text(verbatim: LugnFormat.dayAndTime($0.at)) } ?? Text("Inte schemalagd")),
                detail: running.map { Text("Startade \(LugnFormat.time($0.startedAt))") }
            ) {
                GlyphDisc(symbol: next?.kind == .goodMorning ? "sunrise.fill" : "clock.arrow.circlepath", tint: running != nil ? RoomLook.active(store, scheme: scheme) : nil, size: 64)
            } trailing: {
                PhaseGlyph(command: store.pending(.routine(id)))
            }
            if running != nil {
                ActionButton(title: Text("Avbryt"), symbol: "xmark") { store.send(.routine(id, .cancel)) }
            } else {
                ActionButton(title: Text("Starta nu"), symbol: "play.fill", prominent: true) { store.send(.routine(id, .start)) }
                if next != nil {
                    ActionButton(title: Text("Hoppa över nästa"), symbol: "forward.end") { store.send(.routine(id, .skip)) }
                }
            }
            DeviceSettingsSection(device: .routine(id))
        }
    }
}

// MARK: Bedtime commands

extension Bedtime {
    @MainActor
    static func send(_ action: BedtimeRequest.Action, mode: BedtimeRequest.Mode? = nil, wakeTime: String? = nil, music: Bool = false, generation: String?, store: RoomStore) {
        guard let generation else { return }
        let plan = store.snapshot?.routines?.bedtime?.plan
        let request: BedtimeRequest = switch action {
        case .start, .plan:
            BedtimeRequest(action: action, wakeTime: wakeTime ?? plan?.time ?? "07:00", mode: mode ?? .noMorning, music: music, expectedGeneration: generation)
        case .clear, .morning:
            BedtimeRequest(action: action, expectedGeneration: generation)
        }
        store.send(.bedtime(request))
    }

    /// "HH:mm" → today at that time (for the picker).
    static func date(from time: String) -> Date {
        let parts = time.split(separator: ":").compactMap { Int($0) }
        let calendar = Calendar.current
        return calendar.date(bySettingHour: parts.first ?? 7, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: Date()) ?? Date()
    }

    static func time(from date: Date) -> String {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 7, parts.minute ?? 0)
    }
}

extension View {
    /// Godnatt asks about the morning before it starts.
    func bedtimeDialog(isPresented: Binding<Bool>, bedtime: BedtimeView, generation: String?) -> some View {
        modifier(BedtimeDialog(isPresented: isPresented, bedtime: bedtime, generation: generation))
    }
}

private struct BedtimeDialog: ViewModifier {
    @Environment(RoomStore.self) private var store
    @Binding var isPresented: Bool
    let bedtime: BedtimeView
    let generation: String?

    func body(content: Content) -> some View {
        let wake = bedtime.plan?.time ?? "07:00"
        let music = bedtime.plan?.music ?? false
        content.confirmationDialog(Text("Imorgon bitti"), isPresented: $isPresented, titleVisibility: .visible) {
            Button { Bedtime.send(.start, mode: .auto, wakeTime: wake, music: music, generation: generation, store: store) } label: {
                Text("Väck mig \(wake) med ljus")
            }
            Button { Bedtime.send(.start, mode: .button, wakeTime: wake, music: music, generation: generation, store: store) } label: {
                Text("Visa God morgon-knappen \(wake)")
            }
            Button { Bedtime.send(.start, mode: .noMorning, generation: generation, store: store) } label: {
                Text("Ingen väckning")
            }
        }
    }
}

extension Binding where Value: Sendable {
    /// Calls `action` after every set.
    func onChange(_ action: @escaping @MainActor @Sendable () -> Void) -> Binding<Value> {
        Binding(get: { wrappedValue }, set: { @MainActor value in
            wrappedValue = value
            action()
        })
    }
}
