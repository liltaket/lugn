import LugnDesign
import LugnKit
import SwiftUI

/// One thing in the room with a page of its own.
enum DeviceRoute: Hashable, Identifiable {
    case lamp(LightID)
    case scenes
    case speaker(MusicTargetID)
    case routine(RoutineID)
    case presence
    case air
    case computer(String)
    case printer
    case hub(String)
    case lugn
    /// Fönsterljus (`settings.window`).
    case windowLighting
    /// A switch (a smart plug) and its timer.
    case switchDevice(String)
    /// Väckning (`wake`).
    case wake

    var id: Self { self }
}

/// Enheter, from the header's devices button: every device the room view
/// exposes, grouped (`DeviceCatalog`), one tile each. A tile shows one
/// value; tapping it pushes the device's page with every control and
/// setting the server offers. At the bottom: the server and its adapters,
/// Jag and Inställningar.
struct DevicesSheet: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let room = store.snapshot {
                    DeviceList(room: room) { path.append($0) }
                } else {
                    RoomPlaceholder().lugnBackground(.plain)
                }
            }
            .navigationTitle(Text("Enheter"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }.tint(LugnColor.ink)
                }
            }
            .navigationDestination(for: DeviceRoute.self) { route in
                DevicePage(route: route)
            }
        }
        .presentationBackground(LugnColor.page)
    }
}

private struct DeviceList: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    let room: StateView
    /// Opens a device's page (a lamp tile is not a link: it also drags).
    let open: (DeviceRoute) -> Void

    var body: some View {
        RoomPage(spacing: 0, backdrop: .plain) {
            ForEach(Array(DeviceCatalog.groups(room).enumerated()), id: \.element.group) { index, entry in
                section(entry.group, first: index == 0) {
                    ForEach(entry.items) { item in tile(item) }
                }
            }
            lugnRow
                .padding(.top, Space.x3)
            VStack(spacing: 0) {
                RouteRow(symbol: "person.crop.circle", title: Text("Jag"), detail: Text("Sömn, aktivitet, puls och platser")) { openSheet(.me) }
                    .accessibilityIdentifier("me-link")
                RouteRow(symbol: "gearshape", title: Text("Inställningar"), detail: Text("Server, ihopparning och telefonsignaler"), first: false) { openSheet(.settings) }
            }
            .padding(.top, Space.x3)
        }
    }

    private func section<Content: View>(_ group: DeviceGroup, first: Bool, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Space.x1) {
            SectionTitle(DeviceList.title(group))
                .padding(.bottom, 2)
            if group == .light { scenesRow }
            TileGrid(columns: dynamicType.isAccessibilitySize ? 1 : 2, spacing: Space.x1) { content() }
        }
        .padding(.top, first ? 0 : Space.x3)
    }

    static func title(_ group: DeviceGroup) -> Text {
        switch group {
        case .light: Text("Ljus")
        case .window: Text("Fönster")
        case .sound: Text("Ljud")
        case .screens: Text("Skärmar")
        case .computer: Text("Dator")
        case .printer: Text("Skrivare")
        case .plugs: Text("Uttag")
        case .sensors: Text("Sensorer")
        case .routines: Text("Rutiner")
        }
    }

    @ViewBuilder
    private func tile(_ item: DeviceItem) -> some View {
        switch item {
        case let .page(route): pageTile(route)
        case let .toggle(id): if let item = room.switches?.first(where: { $0.id == id }) { SwitchTile(item: item) }
        }
    }

    @ViewBuilder
    private func pageTile(_ route: DeviceRoute) -> some View {
        switch route {
        case let .lamp(id): if let light = room.lighting.lights.first(where: { $0.id == id }) { lampTile(light) }
        case let .speaker(id): if let target = room.music.targets.first(where: { $0.id == id }) { speakerTile(target) }
        case let .hub(id): if let hub = room.hubs?.first(where: { $0.id == id }) { hubTile(hub) }
        case let .computer(id):
            if let index = room.computer.firstIndex(where: { $0.deviceId == id }) { computerTile(room.computer[index], index: index) }
        case .printer: if let printer = room.printer { printerTile(printer) }
        case .presence: presenceTile
        case .air: if let environment = room.environment { airTile(environment) }
        case .routine(.bedtimeNight): if let bedtime = room.routines?.bedtime { bedtimeTile(bedtime) }
        case let .routine(id):
            if let routines = room.routines, let routine = OtherRoutines.list(routines).first(where: { $0.id == id }) { routineTile(routine) }
        case .windowLighting: if let window = room.settings?.window { windowTile(window) }
        case .wake: if let wake = room.wake { wakeTile(wake) }
        case .scenes, .lugn, .switchDevice: EmptyView()
        }
    }

    /// A full-width row: for what holds several things (scenes, the server).
    private func wideRow<Glyph: View>(_ route: DeviceRoute, name: Text, value: Text, valueColour: Color? = nil, @ViewBuilder icon: () -> Glyph) -> some View {
        NavigationLink(value: route) {
            HStack(spacing: DeviceTileMetrics.spacing) {
                icon()
                VStack(alignment: .leading, spacing: 1) {
                    name.lugnStyle(.rowTitle).foregroundStyle(LugnColor.ink)
                    value.lugnStyle(.status).foregroundStyle(valueColour ?? LugnColor.ink2)
                }
                .lineLimit(1)
                Spacer(minLength: Space.x1)
                Image(systemName: "chevron.right").lugnIcon(13, weight: .semibold).foregroundStyle(LugnColor.ink3)
            }
            .padding(.leading, DeviceTileMetrics.leading)
            .padding(.trailing, DeviceTileMetrics.trailing)
            .frame(minHeight: DeviceTileMetrics.height)
            .lugnSurface(Radius.row)
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityElement(children: .combine)
    }

    private func tile<Glyph: View>(_ route: DeviceRoute, name: Text, value: Text, valueColour: Color? = nil, badge: String? = nil, badgeColour: Color? = nil, @ViewBuilder icon: () -> Glyph) -> some View {
        NavigationLink(value: route) {
            DeviceTile(name: name, value: value, valueColour: valueColour, badge: badge, badgeColour: badgeColour, icon: icon)
        }
        .buttonStyle(PressScaleButtonStyle())
    }

    private var active: RGB { RoomLook.active(store, scheme: scheme) }

    // MARK: Lighting

    private var scenesRow: some View {
        let scene = room.lighting.scene(store.intendedScene)
        let look = RoomLook.look(scene, lights: room.lighting.lights)
        let lit = scene.map { !$0.allOff } ?? room.lighting.lights.contains(where: \.isObservedOn)
        return wideRow(.scenes, name: Text("Scener"), value: Text(verbatim: HomeHero.title(room, store: store))) {
            GlyphDisc(symbol: look.pictogram?.symbol ?? "lightbulb.2", tint: lit ? active : nil)
        }
    }

    /// Tap the puck for on/off, drag the name for brightness, tap the name
    /// for the lamp's page.
    private func lampTile(_ light: LightView) -> some View {
        // A lamp with a rear: one tile, named for the device; the puck
        // switches both zones, the drag dims the front.
        let zones = LampZones(light.id, room: room)
        let level = zones.map { max(Intended.lampLevel($0.front, store: store), Intended.lampLevel($0.rear, store: store)) }
            ?? Intended.lampLevel(light, store: store)
        let on = level >= 0.5
        let unavailable = light.availability == .unavailable
        let failed = store.pending(.lightPower(light.id))?.phase.isFailed == true
            || store.pending(.lightBrightness(light.id))?.phase.isFailed == true
        return LampTile(
            // Hem's lamp names: under Ljus, beside a lamp, "Säng" says it.
            name: Text(verbatim: zones?.name ?? Copy.shortLightName(light)),
            value: unavailable ? Text("Svarar inte") : (on ? Text("\(Int(level)) %") : Text("Av")),
            valueColour: unavailable ? LugnColor.bad : nil,
            badge: light.overridden.isEmpty ? nil : "hand.raised",
            symbol: RoomLook.lampSymbol(light),
            colour: RoomLook.colour(light),
            level: level,
            unavailable: unavailable,
            onToggle: {
                if let zones {
                    let on = Intended.isOn(zones.front, store: store) || Intended.isOn(zones.rear, store: store)
                    for zone in [zones.front, zones.rear] where zone.availability != .unavailable {
                        store.send(.setLightPower(zone.id, on: !on))
                    }
                } else {
                    LampControl.toggle(light, store: store)
                }
            },
            onOpen: { open(.lamp(light.id)) },
            onChange: { percent, _ in store.send(.setLightBrightness(light.id, percent: percent)) }
        )
        // The puck already showed the change: say so when the room refuses it.
        .haptic(trigger: failed) { old, new in new && !old ? .failed : nil }
    }

    private func windowTile(_ window: WindowSettingsView) -> some View {
        let lit = window.status.lit
        let value: Text = if lit { window.status.brightness.map { Text("\($0) %") } ?? Text("Tänt") } else { Text("Släckt") }
        return tile(.windowLighting, name: Text("Fönsterljus"), value: value, badge: window.status.seasonLoop ? "sparkles" : nil) {
            GlyphDisc(symbol: "window.casement", tint: lit ? active : nil)
        }
    }

    // MARK: Music

    private func speakerTile(_ target: MusicTargetView) -> some View {
        let playing = Intended.isPlaying(target, store: store)
        let unavailable = target.availability == .unavailable
        return tile(
            .speaker(target.id),
            name: Text(verbatim: Copy.playerName(target)),
            value: unavailable ? Text("Svarar inte") : Copy.playback(playing ? .playing : target.observed.playback == .playing ? .paused : target.observed.playback),
            valueColour: unavailable ? LugnColor.bad : nil
        ) {
            GlyphDisc(symbol: "hifispeaker.fill", tint: playing ? active : nil)
        }
    }

    // MARK: Routines

    private func bedtimeTile(_ bedtime: BedtimeView) -> some View {
        let running = Bedtime.isRunning(room)
        let value: Text = running ? Text("Pågår") : (bedtime.plan.map { Text("Väcker \($0.time)") } ?? Text("Ingen väckning"))
        return tile(.routine(.bedtimeNight), name: Text("Godnatt"), value: value) {
            GlyphDisc(symbol: running ? "moon.zzz.fill" : "moon.fill", tint: running ? active : nil)
        }
    }

    private func wakeTile(_ wake: WakeView) -> some View {
        let label = WakeLabel(wake)
        return tile(.wake, name: Text("Väckning"), value: label.text) {
            GlyphDisc(symbol: label.symbol, tint: label.isOn ? active : nil)
        }
    }

    private func routineTile(_ routine: OtherRoutines.Item) -> some View {
        let value: Text = routine.running ? Text("Pågår") : (routine.next.map { Text(verbatim: LugnFormat.dayAndTime($0)) } ?? Text(verbatim: "–"))
        return tile(.routine(routine.id), name: Text(verbatim: routine.name), value: value) {
            GlyphDisc(symbol: routine.kind == .goodMorning ? "sunrise.fill" : "clock.arrow.circlepath", tint: routine.running ? active : nil)
        }
    }

    // MARK: Sensors

    private var presenceTile: some View {
        tile(.presence, name: Text("Närvaro"), value: PresenceDetail.short(room.presence)) {
            GlyphDisc(symbol: Presence.symbol(room.presence), tint: room.presence.state == .occupied ? active : nil)
        }
    }

    private func airTile(_ environment: EnvironmentView) -> some View {
        let now = Date()
        let level = environment.airLevel(at: now)
        let co2 = environment.co2.freshValue(at: now)
        let colour: Color? = switch level {
        case .elevated?: LugnColor.warn
        case .poor?: LugnColor.bad
        default: nil
        }
        return tile(.air, name: Text("Luft"), value: co2.map { Text("\(LugnFormat.integer($0)) ppm") } ?? Text(verbatim: "–"), valueColour: colour) {
            GlyphDisc(symbol: "aqi.medium")
        }
    }

    // MARK: Computer, screens, printer

    private func computerTile(_ computer: ComputerView, index: Int) -> some View {
        let online = computer.availability == .online
        return tile(.computer(computer.deviceId), name: Text(verbatim: ComputerDetail.name(computer, index: index)), value: online ? ComputerDetail.activity(computer.activity) : Text("Offline")) {
            GlyphDisc(symbol: ComputerDetail.symbol(computer), tint: online && computer.activity != .idle ? active : nil)
        }
    }

    private func hubTile(_ hub: HubView) -> some View {
        tile(.hub(hub.id), name: Text(verbatim: HubDetail.shortName(hub)), value: HubDetail.state(hub.state), valueColour: HubDetail.stateColour(hub.state)) {
            GlyphDisc(symbol: "ipad.landscape", tint: hub.state == .live ? active : nil)
        }
    }

    private func printerTile(_ printer: PrinterView) -> some View {
        tile(.printer, name: Text(verbatim: printer.name), value: PrinterDetail.status(printer), valueColour: PrinterDetail.statusColour(printer)) {
            GlyphDisc(symbol: "printer.fill", tint: printer.isActive ? active : nil)
        }
    }

    /// The server, full width at the end: how it is, and what it decided.
    private var lugnRow: some View {
        let ok = room.health.status == .ok && !store.connection.isStaleOrOffline
        return wideRow(.lugn, name: Text("Lugn och adaptrar"), value: ok ? Text("Fungerar") : Text("Delvis"), valueColour: ok ? nil : LugnColor.warn) {
            GlyphDisc(symbol: "server.rack")
        }
    }
}

/// A switch (Ljusstakar, a plug): one tap switches it (`switch.set`); the
/// chevron opens its page with the timer.
private struct SwitchTile: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let item: SwitchView

    var body: some View {
        let pending = store.pending(.switchPower(item.id))
        let on = SwitchDetail.shownOn(item, pending: pending)
        Button {
            store.send(.setSwitch(item.id, on: !(on ?? false)))
        } label: {
            DeviceTile(
                name: Text(verbatim: item.name),
                value: SwitchDetail.value(item, on: on),
                valueColour: item.isAvailable ? nil : LugnColor.bad
            ) {
                GlyphDisc(symbol: SwitchDetail.symbol(item, on: on), tint: on == true ? RoomLook.active(store, scheme: scheme) : nil)
            }
            .overlay(alignment: .trailing) { PhaseGlyph(command: pending).padding(.trailing, 44) }
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!item.isAvailable)
        .accessibilityLabel(Text(verbatim: item.name))
        .accessibilityValue(on.map { $0 ? Text("på") : Text("av") } ?? Text("okänt"))
        .accessibilityHint(Text("Slår av eller på"))
        .overlay(alignment: .trailing) {
            NavigationLink(value: DeviceRoute.switchDevice(item.id)) {
                Image(systemName: "chevron.right").lugnIcon(13, weight: .semibold)
                    .foregroundStyle(LugnColor.ink3)
                    .frame(width: 44, height: DeviceTileMetrics.height)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Timer och mer för \(item.name)"))
        }
    }
}
