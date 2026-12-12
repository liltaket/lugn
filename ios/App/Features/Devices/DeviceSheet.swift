import LugnDesign
import LugnKit
import SwiftUI

/// A device's sheet (from Hem): the system sheet (Liquid Glass at partial
/// height), an inline title, a close button, and the device's page.
struct DeviceSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let route: DeviceRoute

    var body: some View {
        NavigationStack {
            Group {
                if let room = store.snapshot {
                    DeviceContent(route: route, room: room)
                } else {
                    RoomPlaceholder()
                }
            }
            .navigationTitle(DeviceContent.title(route, room: store.snapshot))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                        .tint(LugnColor.ink)
                }
            }
        }
        .presentationDetents(detents)
        .presentationDragIndicator(.hidden)
    }

    private var detents: Set<PresentationDetent> {
        switch route {
        case .lamp: [.fraction(0.78), .large]
        case .routine: [.fraction(0.75), .large]
        case .scenes, .speaker, .windowLighting, .wake: [.large]
        case .switchDevice: [.medium, .large]
        case .presence, .lugn, .computer, .air, .printer: [.medium, .large]
        case .hub: [.medium]
        }
    }
}

/// A device's page in Enheter: pushed, under the calm room sky; a lamp's
/// page under a sky lit by that lamp.
struct DevicePage: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.skyPhase) private var skyPhase
    let route: DeviceRoute

    var body: some View {
        Group {
            if let room = store.snapshot {
                DeviceContent(route: route, room: room)
            } else {
                RoomPlaceholder()
            }
        }
        .fadesUnderBar()
        .lugnBackground(backdrop)
        .navigationTitle(DeviceContent.title(route, room: store.snapshot))
        .navigationBarTitleDisplayMode(.inline)
    }

    private var backdrop: Backdrop {
        guard case let .lamp(id) = route, let room = store.snapshot else { return .calmRoom }
        return .sky(LampSky.state(id, room: room, store: store, phase: skyPhase))
    }
}

/// What a device's page holds, the same in a sheet and in Enheter.
struct DeviceContent: View {
    let route: DeviceRoute
    let room: StateView

    var body: some View {
        switch route {
        case let .lamp(id):
            if let light = room.lighting.lights.first(where: { $0.id == id }) { LampDetail(light: light) } else { Gone() }
        case .scenes:
            ScenesDetail(room: room)
        case let .speaker(id):
            if room.music.targets.contains(where: { $0.id == id }) { MusicPlayer(initial: id) } else { Gone() }
        case let .routine(id):
            RoutineDetail(id: id, room: room)
        case .presence:
            PresenceDetail(room: room)
        case .air:
            if let environment = room.environment { AirDetail(environment: environment) } else { Gone() }
        case let .computer(id):
            if let computer = room.computer.first(where: { $0.deviceId == id }) { ComputerDetail(computer: computer) } else { Gone() }
        case .lugn:
            LugnDetail(room: room)
        case .printer:
            if let printer = room.printer { PrinterDetail(printer: printer) } else { Gone() }
        case let .hub(id):
            if let hub = room.hubs?.first(where: { $0.id == id }) { HubDetail(hub: hub) } else { Gone() }
        case .windowLighting:
            if let window = room.settings?.window { WindowLightDetail(window: window) } else { Gone() }
        case let .switchDevice(id):
            if let item = room.switches?.first(where: { $0.id == id }) { SwitchDetail(item: item, window: room.settings?.window) } else { Gone() }
        case .wake:
            if let wake = room.wake { WakeDetail(wake: wake) } else { Gone() }
        }
    }

    static func title(_ route: DeviceRoute, room: StateView?) -> Text {
        guard let room else { return Text(verbatim: "") }
        switch route {
        // The page names the lamp under its light.
        case .lamp: return Text(verbatim: "")
        case .scenes: return Text("Scener")
        // The player names itself under its cover.
        case .speaker: return Text("Musik")
        case let .routine(id): return RoutineDetail.name(id, room: room)
        case .presence: return Text("Närvaro")
        case .air: return Text("Luft")
        case let .computer(id): return Text(verbatim: room.computer.firstIndex { $0.deviceId == id }.map { ComputerDetail.name(room.computer[$0], index: $0) } ?? "")
        case .lugn: return Text("Lugn")
        case .printer: return Text(verbatim: room.printer?.name ?? "")
        case let .hub(id): return Text(verbatim: room.hubs?.first { $0.id == id }.map(HubDetail.name) ?? "")
        case .windowLighting: return Text("Fönsterljus")
        case .wake: return Text("Väckning")
        case let .switchDevice(id): return Text(verbatim: room.switches?.first { $0.id == id }?.name ?? "")
        }
    }
}

/// The device left the room view while its sheet was open.
private struct Gone: View {
    var body: some View {
        ContentUnavailableView("Finns inte längre", systemImage: "questionmark.square.dashed")
    }
}

/// The page inside a device sheet: 20 pt gutters, 24 pt between groups.
struct DetailPage<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.x3) {
                content
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.x1)
            .padding(.bottom, Space.x4)
        }
        .scrollIndicators(.hidden)
    }
}

/// The big value at the top of a sheet, beside the device's icon.
struct DetailHeader<Glyph: View, Trailing: View>: View {
    let value: Text
    var detail: Text?
    var valueColour: Color = LugnColor.ink
    @ViewBuilder var icon: Glyph
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: Space.x2) {
            icon
            VStack(alignment: .leading, spacing: 2) {
                value
                    .lugnStyle(.titleVoice)
                    .foregroundStyle(valueColour)
                    .contentTransition(.numericText())
                    .lineLimit(2)
                if let detail {
                    detail.lugnStyle(.value).foregroundStyle(LugnColor.ink2).lineLimit(2)
                }
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: Space.x1)
            trailing
        }
    }
}

extension DetailHeader where Trailing == EmptyView {
    init(value: Text, detail: Text? = nil, valueColour: Color = LugnColor.ink, @ViewBuilder icon: () -> Glyph) {
        self.init(value: value, detail: detail, valueColour: valueColour, icon: icon) { EmptyView() }
    }
}

/// A wide action button on a plain fill; the prominent one is ember, like
/// the app's other main button (Para ihop).
struct ActionButton: View {
    let title: Text
    let symbol: String
    var prominent = false
    var role: ButtonRole?
    let action: () -> Void

    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(role: role, action: action) {
            Label { title } icon: { Image(systemName: symbol).lugnIcon(Icon.small, weight: .semibold) }
                .lugnStyle(.name)
                .foregroundStyle(prominent ? LugnColor.emberInk : (role == .destructive ? LugnColor.bad : LugnColor.ink))
                .frame(maxWidth: .infinity, minHeight: 52)
                .background(prominent ? LugnColor.ember : LugnColor.raised2, in: .capsule)
                .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(PressScaleButtonStyle())
    }
}

// MARK: Scenes

/// Every scene. Tap runs it; hold adjusts it.
struct ScenesDetail: View {
    @Environment(RoomStore.self) private var store
    let room: StateView
    @State private var held: SceneView?
    @State private var editing: SceneID?
    @State private var newScene: NewSceneRequest?

    var body: some View {
        DetailPage {
            SceneGrid(scenes: HomeScenes.ordered(room.lighting.scenes), lights: room.lighting.lights, namespace: nil) { held = $0 }
            if let settings = room.settings, !settings.scenes.isEmpty {
                editList(settings)
            }
            DeviceSettingsSection(device: .scenes)
        }
        .sheet(item: $held) { scene in HoldSheet(scene: scene) }
        .sheet(item: $newScene) { request in
            NewSceneSheet(request: request) { editing = $0 }
        }
        .navigationDestination(item: $editing) { id in
            SceneEditor(sceneId: id)
        }
    }

    /// Every editable scene, and a new one.
    private func editList(_ settings: SettingsView) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Redigera"))
            PlainGroup {
                ForEach(HomeScenes.ordered(room.lighting.scenes).compactMap { settings.scene($0.id) } + settings.scenes.filter { scene in !room.lighting.scenes.contains { $0.id == scene.sceneId } }) { scene in
                    Button { editing = scene.sceneId } label: {
                        SettingRow(symbol: RoomLook.look(room.lighting.scene(scene.sceneId), lights: room.lighting.lights).pictogram?.symbol ?? "lightbulb.2", name: Text(verbatim: scene.name)) {
                            Image(systemName: "chevron.right").lugnIcon(13, weight: .semibold).foregroundStyle(LugnColor.ink3)
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(Text("Öppnar läget för redigering"))
                }
                Button { newScene = NewSceneRequest(copyFrom: nil) } label: {
                    SettingRow(symbol: "plus", name: Text("Nytt läge")) { EmptyView() }
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(!store.canChangeSettings)
            }
        }
    }
}

// MARK: Presence

struct PresenceDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let room: StateView

    /// The tile's value: who is here in two words at most.
    static func short(_ presence: PresenceView) -> Text {
        if presence.exitPending != nil { return Text("Går ut") }
        switch presence.state {
        case .unknown: return Text("Okänt")
        case .confirmedEmpty: return Text("Tomt")
        case .occupied:
            guard let count = presence.personCount, count > 1 else { return Text("En här") }
            return Text("\(count) här")
        }
    }

    /// What the doorway sensor says, on its own row: it decides.
    static func sensor(_ presence: PresenceView) -> Text {
        switch presence.state {
        case .unknown: Text("Vet inte")
        case .confirmedEmpty: Text("Tomt")
        case .occupied: presence.personCount.map { Text(verbatim: SwedishCount.people($0, capitalized: true)) } ?? Text("Någon här")
        }
    }

    /// Under the headline: since when, or that Lugn is waiting to turn off.
    private func detail(_ presence: PresenceView) -> Text? {
        if presence.exitPending != nil { return Text("Lugn väntar innan det släcker") }
        if room.session.state == .active, let started = room.session.startedAt {
            return Text("sedan \(Text(verbatim: LugnFormat.time(started)))")
        }
        return nil
    }

    var body: some View {
        let presence = room.presence
        DetailPage {
            DetailHeader(value: PresenceDetail.short(presence), detail: detail(presence)) {
                GlyphDisc(symbol: Presence.symbol(presence), tint: presence.state == .occupied ? RoomLook.active(store, scheme: scheme) : nil, size: 64)
            }
            PlainGroup {
                if let exit = presence.exitPending, exit.until > Date() {
                    InfoRow("timer", Text("Släcker om"), value: Text(timerInterval: Date()...exit.until, countsDown: true), valueColour: LugnColor.warn)
                }
                InfoRow("sensor", Text("Sensorn"), value: PresenceDetail.sensor(presence))
                InfoRow(presence.home.state == .away ? "house.slash" : "house", Text("Home Assistant"), value: presence.home.state == .unknown ? Text("Vet inte") : Copy.home(presence.home.state))
                ForEach(room.phone.devices, id: \.deviceId) { phone in
                    InfoRow("iphone", Text(verbatim: phone.name), value: phone.lastSeenAt.map { Text(verbatim: LugnFormat.relative($0)) })
                }
            }
            DeviceSettingsSection(device: .presence)
        }
    }
}

// MARK: Air

struct AirDetail: View {
    let environment: EnvironmentView

    var body: some View {
        TimelineView(.everyMinute) { context in
            DetailPage {
                Grid(horizontalSpacing: 10, verticalSpacing: 10) {
                    GridRow {
                        cell("thermometer.medium", Text("Temperatur"), environment.temperature, now: context.date, level: nil) { LugnFormat.decimal($0) }
                        cell("humidity", Text("Fukt"), environment.humidity, now: context.date, level: nil) { LugnFormat.integer($0) }
                    }
                    GridRow {
                        cell("carbon.dioxide.cloud", Text("Koldioxid"), environment.co2, now: context.date, level: EnvironmentView.co2Level) { LugnFormat.integer($0) }
                        cell("aqi.low", Text("Partiklar"), environment.pm25, now: context.date, level: EnvironmentView.pm25Level) { LugnFormat.integer($0) }
                    }
                }
                if let observed = [environment.temperature, environment.co2].compactMap(\.observedAt).max() {
                    PlainGroup {
                        InfoRow("clock", Text("Uppmätt"), value: Text(verbatim: LugnFormat.relative(observed, now: context.date)))
                    }
                }
                DeviceSettingsSection(device: .air)
            }
        }
    }

    private func cell(_ symbol: String, _ name: Text, _ reading: SensorReading, now: Date, level: ((Double) -> AirLevel)?, format: (Double) -> String) -> some View {
        let stale = reading.isStale(at: now)
        let colour: Color = {
            guard let v = reading.value, !stale, let level = level?(v) else { return LugnColor.ink }
            switch level {
            case .good: return LugnColor.ink
            case .elevated: return LugnColor.warn
            case .poor: return LugnColor.bad
            }
        }()
        return VStack(alignment: .leading, spacing: 6) {
            Image(systemName: symbol).lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: reading.value.map(format) ?? "–")
                    .lugnStyle(.titleVoice)
                    .foregroundStyle(stale ? LugnColor.ink3 : colour)
                Text(verbatim: reading.unit).lugnStyle(.status).foregroundStyle(LugnColor.ink2)
            }
            name.lugnStyle(.status).foregroundStyle(LugnColor.ink2)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .lugnSurface(Radius.row)
        .accessibilityElement(children: .combine)
    }
}

// MARK: Computer

struct ComputerDetail: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let computer: ComputerView

    /// The contract has no computer names: "Dator", then "Dator 2", …
    static func name(_ computer: ComputerView, index: Int) -> String {
        index == 0 ? String(localized: "Dator") : String(localized: "Dator \(index + 1)")
    }

    static func symbol(_ computer: ComputerView) -> String {
        switch computer.activity {
        case .gaming: "gamecontroller.fill"
        case .video: "play.rectangle.fill"
        case .music: "music.note"
        case .desktop, .idle, .unknown: "desktopcomputer"
        }
    }

    static func activity(_ activity: ComputerActivity) -> Text {
        switch activity {
        case .gaming: Text("Spelar")
        case .video: Text("Film")
        case .music: Text("Musik")
        case .desktop: Text("Arbetar")
        case .idle: Text("Vilar")
        case .unknown: Text("Okänt")
        }
    }

    var body: some View {
        let online = computer.availability == .online
        DetailPage {
            DetailHeader(value: online ? ComputerDetail.activity(computer.activity) : Text("Offline")) {
                GlyphDisc(symbol: ComputerDetail.symbol(computer), tint: online && computer.activity != .idle ? RoomLook.active(store, scheme: scheme) : nil, size: 64)
            }
            PlainGroup {
                if let locked = computer.locked { InfoRow(locked ? "lock.fill" : "lock.open", Text("Låst"), value: locked ? Text("Ja") : Text("Nej")) }
                if let fullscreen = computer.fullscreen { InfoRow("arrow.up.left.and.arrow.down.right", Text("Helskärm"), value: fullscreen ? Text("Ja") : Text("Nej")) }
                if let idle = computer.idle { InfoRow("moon.zzz", Text("Inaktiv"), value: idle ? Text("Ja") : Text("Nej")) }
                if let observed = computer.observedAt {
                    InfoRow("clock", Text("Senast"), value: Text(verbatim: LugnFormat.relative(observed)), valueColour: computer.freshness == .stale ? LugnColor.warn : nil)
                }
            }
            DeviceSettingsSection(device: .computer(computer.deviceId))
        }
    }
}

// MARK: Lugn

/// The server: how it is, what it is connected to, and what it decided
/// lately (Varför). The one place sentences belong.
struct LugnDetail: View {
    @Environment(RoomStore.self) private var store
    let room: StateView

    static func integration(_ key: String) -> String {
        switch key {
        case "home_assistant": "Home Assistant"
        case "mqtt": "MQTT"
        default: key.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func integrationState(_ value: String) -> Text {
        switch value {
        case "connected", "ok": Text("Ansluten")
        case "disconnected": Text("Frånkopplad")
        case "connecting": Text("Ansluter")
        default: Text(verbatim: value)
        }
    }

    var body: some View {
        let ok = room.health.status == .ok
        DetailPage {
            DetailHeader(value: ok ? Text("Fungerar") : Text("Delvis"), valueColour: ok ? LugnColor.ink : LugnColor.warn) {
                GlyphDisc(symbol: "server.rack", size: 64)
            } trailing: {
                ConnectionBadge()
            }
            PlainGroup {
                ForEach(room.health.integrations.sorted(by: { $0.key < $1.key }), id: \.key) { key, value in
                    InfoRow(value == "connected" ? "checkmark.circle" : "exclamationmark.circle", Text(verbatim: LugnDetail.integration(key)), value: LugnDetail.integrationState(value), valueColour: value == "connected" ? nil : LugnColor.warn)
                }
            }
            if !room.why.isEmpty {
                SectionTitle(Text("Senaste"))
                    .padding(.top, Space.x1)
                PlainGroup {
                    ForEach(room.why.prefix(12)) { entry in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            OutcomeDot(outcome: entry.outcome).frame(width: 24)
                            Text(verbatim: entry.text)
                                .lugnStyle(.text)
                                .foregroundStyle(LugnColor.ink)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(verbatim: LugnFormat.time(entry.at))
                                .lugnStyle(.value)
                                .foregroundStyle(LugnColor.ink3)
                        }
                        .padding(.horizontal, Space.x2)
                        .padding(.vertical, 14)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            DeviceSettingsSection(device: .lugn)
        }
    }
}
