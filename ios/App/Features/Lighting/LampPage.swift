import LugnDesign
import LugnKit
import SwiftUI

// A lamp's page as cards (LampCards.swift): the light's card (level, switch,
// level bar on the lamp curve, never below 1 %; only the switch turns it
// off), then Värme and/or Färg after what the lamp can do, each opening its
// drawer. A lamp on Lugn's firmware with a rear (lamp15) is one device with
// two zones: a card for Fram and one for Bak. The values a lamp has in a
// scene live in the scene editor; the "…" menu saves the lamp as it is now
// into a scene.

// MARK: Page

/// A lamp's page: two zones for a lamp with a rear, otherwise one.
struct LampDetail: View {
    @Environment(RoomStore.self) private var store
    let light: LightView

    var body: some View {
        if let room = store.snapshot, let zones = LampZones(light.id, room: room) {
            LampZonesPage(zones: zones)
        } else {
            LampCardsPage(light: light)
        }
    }
}

/// Which drawer is open.
private enum LampDrawer: Identifiable {
    case white(LightID)
    case colour(LightID)
    case rear
    case save

    var id: String {
        switch self {
        case let .white(id): "white-\(id.rawValue)"
        case let .colour(id): "colour-\(id.rawValue)"
        case .rear: "rear"
        case .save: "save"
        }
    }
}

/// One lamp: its light card with quick levels, Värme and Färg as two small
/// cards, its looks and what its firmware reports when it runs Lugn's own.
struct LampCardsPage: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicType
    let light: LightView
    @State private var drawer: LampDrawer?

    var body: some View {
        let ability = LampAbility(light, store: store)
        let firmware = store.snapshot?.firmwareLamp(driving: light.id)
        let unavailable = light.availability == .unavailable
        // At accessibility sizes Värme and Färg stack: half the width cut
        // their words.
        let layout = dynamicType.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: LugnMetric.cardGap)) : AnyLayout(HStackLayout(spacing: LugnMetric.cardGap))
        DetailPage {
            LampHeader(name: Copy.lightName(light), lights: [light], unavailable: unavailable)
            VStack(spacing: LugnMetric.cardGap) {
                LightCard(light: light, dimmable: ability.dimmable, levels: true)
                if ability.white != nil || ability.colour {
                    layout {
                        if let range = ability.white {
                            WhiteCard(light: light, range: range) { drawer = .white(light.id) }
                        }
                        if ability.colour {
                            ColourCard(light: light) { drawer = .colour(light.id) }
                        }
                    }
                    .disabled(unavailable)
                }
            }
            if let modes = firmware?.modes { LampLooks(modes: modes, tint: RoomLook.colour(light)) }
            if let firmware { FirmwarePanel(lamp: firmware) }
            LampIdentity(lights: [light])
        }
        .lampPageChrome(lights: [light], drawer: $drawer, zones: nil)
    }
}

/// A lamp with a rear, as one device: a card for Fram with its Värme and
/// one for Bak with its Färg, the rear's looks, and what the firmware
/// reports.
struct LampZonesPage: View {
    @Environment(RoomStore.self) private var store
    let zones: LampZones
    @State private var drawer: LampDrawer?
    @State private var toggles = 0

    var body: some View {
        let front = zones.front, rear = zones.rear
        let frontAbility = LampAbility(front, store: store)
        let rearAbility = LampAbility(rear, store: store)
        let anyOn = Intended.isOn(front, store: store) || Intended.isOn(rear, store: store)
        let unavailable = front.availability == .unavailable && rear.availability == .unavailable
        DetailPage {
            LampHeader(name: zones.name, lights: [front, rear], unavailable: unavailable) {
                Button {
                    toggles += 1
                    for light in [front, rear] where light.availability != .unavailable {
                        store.send(.setLightPower(light.id, on: !anyOn))
                    }
                } label: {
                    Label { anyOn ? Text("Släck båda") : Text("Tänd båda") } icon: { Image(systemName: "power") }
                        .lugnStyle(.value)
                        .foregroundStyle(LugnColor.ink)
                        .lineLimit(1)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .contentShape(.capsule)
                }
                .buttonStyle(PressScaleButtonStyle())
                .glassEffect(.regular.interactive(), in: .capsule)
                .disabled(unavailable)
                .haptic(.transport, trigger: toggles)
            }
            VStack(spacing: LugnMetric.cardGap) {
                LightCard(light: front, zone: Text("Fram"), dimmable: frontAbility.dimmable) {
                    if let range = frontAbility.white {
                        let kelvin = LampColourState.kelvin(front, store: store)
                        CardRow(title: Text("Värme"), value: kelvin.map { Text("\($0) K") }, active: LampColourState.showsWhite(front, store: store)) {
                            drawer = .white(front.id)
                        } picture: {
                            KelvinBar(range: range, kelvin: kelvin.map(Double.init), height: 6, knob: 14).frame(width: 52)
                        }
                    }
                }
                LightCard(light: rear, zone: Text("Bak"), dimmable: rearAbility.dimmable) {
                    let mode = zones.firmware.rear?.mode
                    let driven = mode == "ambilight" || mode == "music"
                    let rgb = LampColourState.rgb(rear, store: store)
                    CardRow(
                        title: Text("Färg"),
                        value: driven ? (mode == "music" ? Text("Musik") : Text("Ambilight")) : rgb.map { Text(verbatim: LampColourState.name($0)) },
                        active: driven || LampColourState.showsColour(rear, store: store)
                    ) {
                        drawer = FirmwareLamp.takesColourByHand(zones.firmware, light: rear) ? .colour(rear.id) : .rear
                    } picture: {
                        ColourSwatch(rgb: rgb, mode: driven ? mode : nil).frame(width: 52)
                    }
                }
            }
            if let modes = zones.firmware.modes {
                LampLooks(modes: modes, tint: RoomLook.colour(rear))
            } else if let mode = zones.firmware.rear {
                RearModes(rear: mode, light: rear, tint: RoomLook.colour(rear))
            }
            FirmwarePanel(lamp: zones.firmware)
            LampIdentity(lights: [front, rear])
        }
        .lampPageChrome(lights: [front, rear], drawer: $drawer, zones: zones)
    }
}

// MARK: What a lamp is

/// A lamp on Lugn's firmware with a rear: one device, two zones.
struct LampZones {
    let firmware: LampFirmwareView
    let front: LightView
    let rear: LightView

    init?(_ id: LightID, room: StateView) {
        guard let firmware = room.firmwareLamp(driving: id), let rear = firmware.rear,
              let frontLight = room.lighting.lights.first(where: { $0.id == firmware.lightId }),
              let rearLight = room.lighting.lights.first(where: { $0.id == rear.lightId })
        else { return nil }
        self.firmware = firmware
        front = frontLight
        self.rear = rearLight
    }

    /// The device's name: lamp15 lights the screen.
    var name: String {
        firmware.kind == "lamp15" ? String(localized: "Skärmljus") : Copy.lightName(front)
    }

    /// Whether `id` is the rear of such a lamp: Enheter lists the lamp once.
    static func isRear(_ id: LightID, room: StateView) -> Bool {
        room.firmware?.contains { $0.rear?.lightId == id } == true
    }
}

/// What a lamp takes by hand: a white range and/or colour. The server says
/// so in `settings.sceneLights` once the lamp has reported. Unknown never
/// hides a control: a lamp the list leaves out, or whose white range is
/// `null`, gets the design's 2000–6500 K; colour follows `LightAbility`
/// (unknown means colour unless the lamp is a `…_cct` strip). Only a
/// firmware rear (lamp15) is colour only, and lamp15's front white only.
@MainActor
struct LampAbility {
    let white: ClosedRange<Double>?
    let colour: Bool
    /// Only a lamp the server says cannot dim (a plain on/off light) loses
    /// its level bar; unknown dims.
    let dimmable: Bool

    init(_ light: LightView, store: RoomStore) {
        let described = store.snapshot?.settings?.sceneLights ?? []
        let firmware = store.snapshot?.firmwareLamp(driving: light.id)
        dimmable = described.first { $0.id == light.id }?.brightness != false
        colour = firmware.map { FirmwareLamp.takesColour($0, light: light, store: store) }
            ?? LightAbility.supportsColour(light, described: described)
        white = Self.white(described.first { $0.id == light.id }, isRear: firmware?.rear?.lightId == light.id)
    }

    /// The white range a lamp's Värme tile covers, `nil` for none.
    nonisolated static func white(_ entry: SceneLightView?, isRear: Bool) -> ClosedRange<Double>? {
        if isRear { return nil }
        guard let range = entry?.colorTemperature else { return KelvinRamp.range }
        return Double(range.min)...Double(max(range.max, range.min + 100))
    }
}

/// What the lamp's colour is about to be: a command in flight first.
@MainActor
enum LampColourState {
    static func current(_ light: LightView, store: RoomStore) -> LightColour? {
        if let pending = store.pending(.lightColour(light.id)), !pending.phase.isFailed, case let .setLightColour(_, colour) = pending.command {
            return colour
        }
        let values = light.isObservedOn ? light.observed : light.intent
        if let rgb = values.rgb ?? light.intent.rgb, rgb.count == 3, values.colorTemperature == nil {
            return .rgb(rgb[0], rgb[1], rgb[2])
        }
        if let k = values.colorTemperature ?? light.intent.colorTemperature { return .kelvin(k) }
        return nil
    }

    /// The lamp's light, a colour in flight first, so the tiles follow at once.
    static func shown(_ light: LightView, store: RoomStore) -> RGB {
        guard let pending = store.pending(.lightColour(light.id)), !pending.phase.isFailed, case let .setLightColour(_, colour) = pending.command else {
            return RoomLook.colour(light)
        }
        switch colour {
        case let .kelvin(k): return KelvinRamp.color(Double(k))
        case let .rgb(r, g, b): return RGB(bytes: [r, g, b])
        }
    }

    /// `shown`, darkened on Dimma where a pale light would vanish.
    static func accent(_ light: LightView, store: RoomStore, scheme: ColorScheme) -> RGB {
        let colour = shown(light, store: store)
        guard scheme == .light else { return colour }
        return colour.luminance > 0.55 ? colour.mix(LugnPalette.light.ink, 0.35) : colour
    }

    /// The last white the lamp had, for the Värme tile while it shows colour.
    static func kelvin(_ light: LightView, store: RoomStore) -> Int? {
        if case let .kelvin(k)? = current(light, store: store) { return k }
        return light.intent.colorTemperature ?? light.observed.colorTemperature
    }

    /// The last colour the lamp had, for the Färg tile while it shows white.
    static func rgb(_ light: LightView, store: RoomStore) -> RGB? {
        if case let .rgb(r, g, b)? = current(light, store: store) { return RGB(bytes: [r, g, b]) }
        return (light.intent.rgb ?? light.observed.rgb).flatMap { $0.count == 3 ? RGB(bytes: $0) : nil }
    }

    /// Whether the lamp shows a white now (Värme is in use).
    static func showsWhite(_ light: LightView, store: RoomStore) -> Bool {
        if case .kelvin? = current(light, store: store) { return true }
        return false
    }

    /// Whether the lamp shows a colour now (Färg is in use).
    static func showsColour(_ light: LightView, store: RoomStore) -> Bool {
        if case .rgb? = current(light, store: store) { return true }
        return false
    }

    /// The nearest of the eight named hues.
    static func name(_ rgb: RGB) -> String {
        Copy.hueName(hueIndex(rgb))
    }

    /// The index of the nearest of the eight named hues.
    static func hueIndex(_ rgb: RGB) -> Int {
        let hue = rgb.hue
        return (0..<HueRamp.stops.count).min { a, b in
            hueDistance(HueRamp.stops[a].hue, hue) < hueDistance(HueRamp.stops[b].hue, hue)
        } ?? 0
    }

    private static func hueDistance(_ a: Double, _ b: Double) -> Double {
        let d = abs(a - b)
        return min(d, 1 - d)
    }
}

// MARK: Header

/// The lamp's glow beside its name, and under the name what acts on the
/// whole device; a lamp with zones shows both glows.
private struct LampHeader<Trailing: View>: View {
    @Environment(RoomStore.self) private var store
    let name: String
    let lights: [LightView]
    let unavailable: Bool
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: Space.x2) {
            HStack(spacing: -44) {
                ForEach(lights) { light in
                    LampGlow(colour: LampColourState.shown(light, store: store), level: Intended.lampLevel(light, store: store), unavailable: light.availability == .unavailable, size: 84)
                        .frame(width: 84, height: 68)
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                // Whole on one line if it fits; otherwise split between
                // words into at most two lines that shrink rather than
                // break a word ("Skrivbordslam / pa").
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: name).lineLimit(1)
                    Text(verbatim: LampName.lines(name)).lineLimit(LampName.lineCount(name)).minimumScaleFactor(0.5)
                }
                .lugnStyle(.display)
                .foregroundStyle(LugnColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: name))
                .accessibilityAddTraits(.isHeader)
                if unavailable {
                    Text("Svarar inte").lugnStyle(.value).foregroundStyle(LugnColor.bad)
                }
                trailing
            }
            Spacer(minLength: 0)
        }
    }
}

/// A lamp's name as a display heading: never broken inside a word.
enum LampName {
    /// The name in at most two lines, cut between the words where the longer
    /// line is shortest; one word stays one line.
    static func lines(_ name: String) -> String {
        let words = name.split(separator: " ").map(String.init)
        guard words.count > 1 else { return name }
        var best = name, longest = Int.max
        for cut in 1..<words.count {
            let first = words[..<cut].joined(separator: " "), second = words[cut...].joined(separator: " ")
            if max(first.count, second.count) < longest {
                longest = max(first.count, second.count)
                best = first + "\n" + second
            }
        }
        return best
    }

    static func lineCount(_ name: String) -> Int { lines(name).contains("\n") ? 2 : 1 }
}

/// The sky behind a lamp's page: the time of day, lit by the lamp (both
/// zones of a lamp with a rear), as bright as it is. Off or not answering,
/// the bare sky.
@MainActor
enum LampSky {
    static func state(_ id: LightID, room: StateView, store: RoomStore, phase: SkyPhase) -> SkyState {
        let lights: [LightView]
        if let zones = LampZones(id, room: room) {
            lights = [zones.front, zones.rear]
        } else {
            lights = room.lighting.lights.filter { $0.id == id }
        }
        let lit = lights.filter { $0.availability != .unavailable && Intended.isOn($0, store: store) }
        guard !lit.isEmpty else { return SkyState(phase: phase) }
        let level = lit.map { BrightnessCurve.lamp.position(of: Intended.lampLevel($0, store: store)) }.max() ?? 0
        return SkyState(phase: phase, light: .lamp(lit.map { LampColourState.shown($0, store: store) }, level: quantised(level)), lightShare: SkyState.lamp)
    }

    /// Steps of 5 %, so a drag on the brightness tile moves the sky in a few
    /// cross-fades rather than one per frame.
    static func quantised(_ level: Double) -> Double {
        (min(max(level, 0), 1) * 20).rounded() / 20
    }
}

extension LampHeader where Trailing == EmptyView {
    init(name: String, lights: [LightView], unavailable: Bool) {
        self.init(name: name, lights: lights, unavailable: unavailable) { EmptyView() }
    }
}

/// The lamp's light as a soft glowing shape: its colour, as bright as the
/// eye sees the level, a quiet ring when off.
struct LampGlow: View {
    let colour: RGB
    /// 0–100, 0 when off.
    let level: Double
    var unavailable = false
    var size: CGFloat = 220

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let palette = LugnPalette.for(scheme)
        let lit = level >= 0.5 && !unavailable
        // How bright it looks: the curve's position, so 5 % is not a void.
        let seen = lit ? 0.22 + 0.78 * BrightnessCurve.lamp.position(of: level) : 0
        ZStack {
            if lit {
                if !reduceTransparency {
                    Circle()
                        .fill(RadialGradient(colors: [colour.color(opacity: 0.75 * seen), colour.color(opacity: 0.22 * seen), .clear], center: .center, startRadius: 0, endRadius: size * 0.62))
                        .frame(width: size * 1.5, height: size * 1.5)
                        .blur(radius: size * 0.08)
                }
                Circle()
                    .fill(RadialGradient(colors: [colour.mix(RGB(0xFFFFFF), 0.55 * seen).color, colour.color(opacity: 0.85 + 0.15 * seen)], center: .init(x: 0.45, y: 0.4), startRadius: 0, endRadius: size * 0.24))
                    .frame(width: size * 0.38, height: size * 0.38)
                    .shadow(color: colour.color(opacity: 0.8 * seen), radius: size * 0.12)
            } else {
                Circle()
                    .fill(palette.ink.color(opacity: scheme == .dark ? 0.05 : 0.04))
                    .frame(width: size * 0.38, height: size * 0.38)
                Circle()
                    .strokeBorder(unavailable ? palette.bad.color(opacity: 0.6) : palette.ink3.color(opacity: 0.6), style: StrokeStyle(lineWidth: 1, dash: unavailable ? [4, 5] : []))
                    .frame(width: size * 0.38, height: size * 0.38)
            }
        }
        .frame(width: size, height: size * 0.8)
        .animation(LugnMotion.reglage, value: level)
        .accessibilityHidden(true)
    }
}

// MARK: Drawers

/// Värme: the lamp's white range as a strip, and named whites under it.
private struct WhiteDrawer: View {
    @Environment(RoomStore.self) private var store
    let id: LightID
    let range: ClosedRange<Double>
    @State private var finger: Double?
    @State private var lastSent: TimeInterval = 0
    @State private var choices = 0

    private static let named = [2200, 2700, 4000, 5000, 6500]

    var body: some View {
        let light = store.snapshot?.lighting.lights.first { $0.id == id }
        let kelvin = finger ?? light.flatMap { LampColourState.kelvin($0, store: store) }.map(Double.init)
        let presets = Self.named.filter { range.contains(Double($0)) }
        VStack(alignment: .leading, spacing: Space.x2) {
            HStack(alignment: .firstTextBaseline) {
                Text("Värme").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
                Spacer()
                if let kelvin {
                    Text("\(Int(kelvin)) K").lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink2).contentTransition(.numericText())
                }
            }
            GeometryReader { proxy in
                let w = proxy.size.width
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(LinearGradient(stops: stops, startPoint: .leading, endPoint: .trailing))
                        .overlay { Capsule().strokeBorder(.white.opacity(0.14), lineWidth: 1) }
                    if let kelvin {
                        Circle()
                            .strokeBorder(.white, lineWidth: 3)
                            .background(Circle().fill(.black.opacity(0.08)))
                            .frame(width: 40, height: 40)
                            .shadow(color: .black.opacity(0.35), radius: 4)
                            .offset(x: min(max(fraction(kelvin) * w - 20, 6), w - 46))
                    }
                }
                .contentShape(Capsule())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { gesture in
                            let k = value(at: gesture.location.x / max(w, 1))
                            finger = k
                            let now = gesture.time.timeIntervalSinceReferenceDate
                            if now - lastSent > 0.12 {
                                lastSent = now
                                send(k)
                            }
                        }
                        .onEnded { gesture in
                            send(value(at: gesture.location.x / max(w, 1)))
                            choices += 1
                            finger = nil
                        }
                )
            }
            .frame(height: 52)
            .accessibilityElement()
            .accessibilityLabel(Text("Värme"))
            .accessibilityValue(kelvin.map { Text("\(Int($0)) kelvin, \(Copy.kelvinName($0))") } ?? Text(verbatim: "–"))
            .accessibilityAdjustableAction { direction in
                let step = (range.upperBound - range.lowerBound) / 20
                send(min(max((kelvin ?? range.lowerBound) + (direction == .increment ? step : -step), range.lowerBound), range.upperBound))
            }
            HStack(spacing: Space.x1) {
                ForEach(presets, id: \.self) { k in
                    let chosen = kelvin.map { abs($0 - Double(k)) < 60 } ?? false
                    Button {
                        choices += 1
                        send(Double(k))
                    } label: {
                        VStack(spacing: 4) {
                            Circle().fill(KelvinRamp.color(Double(k)).color).frame(width: 18, height: 18)
                            Text(verbatim: Copy.kelvinName(Double(k)).capitalized)
                                .lugnStyle(.unit)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                                .foregroundStyle(LugnColor.ink)
                        }
                        .frame(maxWidth: .infinity, minHeight: 58)
                        .background(LugnColor.raised, in: .rect(cornerRadius: Radius.small, style: .continuous))
                        .overlay {
                            if chosen { RoundedRectangle(cornerRadius: Radius.small, style: .continuous).strokeBorder(KelvinRamp.color(Double(k)).color, lineWidth: 2) }
                        }
                    }
                    .buttonStyle(PressScaleButtonStyle())
                    .accessibilityLabel(Text("\(k) kelvin, \(Copy.kelvinName(Double(k)))"))
                    .accessibilityAddTraits(chosen ? .isSelected : [])
                }
            }
        }
        .haptic(.choice, trigger: choices)
        .disabled(light?.availability == .unavailable)
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.x3)
        .presentationDetents([.height(250)])
        .presentationBackgroundInteraction(.enabled)
    }

    private var stops: [Gradient.Stop] {
        (0...8).map { i in
            let t = Double(i) / 8
            return Gradient.Stop(color: KelvinRamp.color(range.lowerBound + t * (range.upperBound - range.lowerBound)).color, location: t)
        }
    }

    private func fraction(_ k: Double) -> Double {
        (min(max(k, range.lowerBound), range.upperBound) - range.lowerBound) / (range.upperBound - range.lowerBound)
    }

    private func value(at x: Double) -> Double {
        let k = range.lowerBound + min(max(x, 0), 1) * (range.upperBound - range.lowerBound)
        return (k / 50).rounded() * 50
    }

    private func send(_ k: Double) {
        store.send(.setLightColour(id, .kelvin(Int(k))))
    }
}

/// Färg: hue across, saturation down, and eight colours to tap.
private struct ColourDrawer: View {
    @Environment(RoomStore.self) private var store
    let id: LightID
    @State private var finger: (hue: Double, saturation: Double)?
    @State private var lastSent: TimeInterval = 0
    @State private var choices = 0

    var body: some View {
        let light = store.snapshot?.lighting.lights.first { $0.id == id }
        let current = light.flatMap { LampColourState.rgb($0, store: store) }
        let point = finger ?? current.map { ($0.hue, Self.saturation($0)) }
        VStack(alignment: .leading, spacing: Space.x2) {
            HStack(alignment: .firstTextBaseline) {
                Text("Färg").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
                Spacer()
                if let point {
                    Text(verbatim: LampColourState.name(RGB.hue(point.hue, saturation: point.saturation))).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink2)
                }
            }
            GeometryReader { proxy in
                let size = proxy.size
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
                        .fill(LinearGradient(colors: (0...12).map { RGB.hue(Double($0) / 12).color }, startPoint: .leading, endPoint: .trailing))
                    RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
                        .fill(LinearGradient(colors: [.white.opacity(0), .white], startPoint: .top, endPoint: .bottom))
                    if let point {
                        Circle()
                            .strokeBorder(.white, lineWidth: 3)
                            .background(Circle().fill(RGB.hue(point.hue, saturation: point.saturation).color))
                            .frame(width: 36, height: 36)
                            .shadow(color: .black.opacity(0.35), radius: 4)
                            .offset(x: point.hue * size.width - 18, y: (1 - point.saturation) * size.height - 18)
                    }
                }
                .contentShape(.rect(cornerRadius: Radius.row, style: .continuous))
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { gesture in
                            let picked = pick(gesture.location, in: size)
                            finger = picked
                            let now = gesture.time.timeIntervalSinceReferenceDate
                            if now - lastSent > 0.12 {
                                lastSent = now
                                send(RGB.hue(picked.hue, saturation: picked.saturation))
                            }
                        }
                        .onEnded { gesture in
                            let picked = pick(gesture.location, in: size)
                            send(RGB.hue(picked.hue, saturation: picked.saturation))
                            choices += 1
                            finger = nil
                        }
                )
            }
            .frame(height: 168)
            .accessibilityElement()
            .accessibilityLabel(Text("Färg"))
            .accessibilityValue(point.map { Text(verbatim: LampColourState.name(RGB.hue($0.hue, saturation: $0.saturation))) } ?? Text(verbatim: "–"))
            .accessibilityAdjustableAction { direction in
                let hue = (point?.hue ?? 0) + (direction == .increment ? 1.0 / 24 : -1.0 / 24)
                send(RGB.hue(hue < 0 ? hue + 1 : hue.truncatingRemainder(dividingBy: 1), saturation: point?.saturation ?? 1))
            }
            HStack(spacing: 0) {
                ForEach(Array(HueRamp.stops.enumerated()), id: \.offset) { index, rgb in
                    let chosen = current.map { $0.distance(to: rgb) < 0.08 } ?? false
                    Button {
                        choices += 1
                        send(rgb)
                    } label: {
                        Circle()
                            .fill(rgb.color)
                            .overlay { Circle().strokeBorder(.white, lineWidth: chosen ? 3 : 0) }
                            .frame(width: 34, height: 34)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(PressScaleButtonStyle())
                    .accessibilityLabel(Text(verbatim: Copy.hueName(index)))
                    .accessibilityAddTraits(chosen ? .isSelected : [])
                }
            }
        }
        .haptic(.choice, trigger: choices)
        .disabled(light?.availability == .unavailable)
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.x3)
        .presentationDetents([.height(360)])
        .presentationBackgroundInteraction(.enabled)
    }

    static func saturation(_ rgb: RGB) -> Double {
        let high = max(rgb.r, rgb.g, rgb.b), low = min(rgb.r, rgb.g, rgb.b)
        return high > 0 ? (high - low) / high : 0
    }

    private func pick(_ location: CGPoint, in size: CGSize) -> (hue: Double, saturation: Double) {
        let hue = min(max(location.x / max(size.width, 1), 0), 0.999)
        let saturation = 1 - min(max(location.y / max(size.height, 1), 0), 1)
        return (hue, max(saturation, 0.05))
    }

    private func send(_ rgb: RGB) {
        let b = rgb.bytes
        store.send(.setLightColour(id, .rgb(b[0], b[1], b[2])))
    }
}

/// Why the rear's colour is not set here now, and its modes; once Färg
/// takes it back, the colour picker.
private struct RearDrawer: View {
    @Environment(RoomStore.self) private var store
    let zones: LampZones

    var body: some View {
        let room = store.snapshot
        let rear = room.flatMap { LampZones(zones.rear.id, room: $0) } ?? zones
        if FirmwareLamp.takesColourByHand(rear.firmware, light: rear.rear) {
            // Taken back to its own colour: the picker.
            ColourDrawer(id: rear.rear.id)
        } else {
            modes(rear)
        }
    }

    private func modes(_ rear: LampZones) -> some View {
        VStack(alignment: .leading, spacing: Space.x2) {
            Text("Färg bak").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
            if let mode = rear.firmware.rear {
                RearModes(rear: mode, light: rear.rear, tint: RoomLook.colour(rear.rear))
                Text("Välj Färg för att sätta en egen färg.")
                    .lugnStyle(.value)
                    .foregroundStyle(LugnColor.ink3)
            }
        }
        .padding(.horizontal, Space.gutter)
        .padding(.top, Space.x3)
        .presentationDetents([.height(280)])
    }
}

// MARK: Menu

/// The page's "…" menu, its drawers and the save haptic.
private struct LampPageChrome: ViewModifier {
    @Environment(RoomStore.self) private var store
    let lights: [LightView]
    @Binding var drawer: LampDrawer?
    let zones: LampZones?

    func body(content: Content) -> some View {
        content
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if let scenes = store.snapshot?.settings?.scenes, !scenes.isEmpty {
                            Button { drawer = .save } label: {
                                Label("Spara i ett läge…", systemImage: "square.and.arrow.down")
                            }
                            .disabled(!store.canChangeSettings)
                        }
                        if lights.contains(where: { !$0.overridden.isEmpty }) {
                            Button { store.send(.reapplyScene) } label: {
                                Label("Låt Lugn styra igen", systemImage: "arrow.uturn.backward")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis").accessibilityLabel(Text("Mer"))
                    }
                    .tint(LugnColor.ink)
                }
            }
            .sheet(item: $drawer) { drawer in
                switch drawer {
                case let .white(id):
                    if let light = lights.first(where: { $0.id == id }), let range = LampAbility(light, store: store).white {
                        WhiteDrawer(id: id, range: range)
                    }
                case let .colour(id):
                    ColourDrawer(id: id)
                case .rear:
                    if let zones { RearDrawer(zones: zones) }
                case .save:
                    LampSaveSheet(ids: lights.map(\.id))
                }
            }
    }
}

extension View {
    fileprivate func lampPageChrome(lights: [LightView], drawer: Binding<LampDrawer?>, zones: LampZones?) -> some View {
        modifier(LampPageChrome(lights: lights, drawer: drawer, zones: zones))
    }
}

/// The lamps as they are now, into a scene.
@MainActor
enum LampSceneSave {
    /// Power, level and white or colour of each lamp into `scene`, in one
    /// change. A lamp whose Govee effect the scene runs keeps no colour.
    /// The write's id, `nil` when the scene already holds the lamps so.
    @discardableResult
    static func save(_ lights: [LightView], into scene: SceneSettings, store: RoomStore) -> CommandID? {
        var lighting = scene.lighting
        for light in lights {
            lighting[light.id.rawValue] = values(light, in: scene, store: store)
        }
        guard lighting != scene.lighting else { return nil }
        return store.change(.scene(scene.sceneId, lighting: lighting, expectedGeneration: scene.generation))
    }

    static func values(_ light: LightView, in scene: SceneSettings, store: RoomStore) -> LightValues {
        let level = Intended.lampLevel(light, store: store)
        let on = level >= 0.5
        var lamp = scene.lighting[light.id.rawValue] ?? LightValues()
        lamp.power = on
        if on { lamp.brightness = BrightnessCurve.lamp.clamped(level) }
        if on, scene.govee(for: light.id)?.effect == nil {
            switch LampColourState.current(light, store: store) {
            case let .kelvin(k)?:
                lamp.colorTemperature = k
                lamp.rgb = nil
            case let .rgb(r, g, b)?:
                lamp.rgb = [r, g, b]
                lamp.colorTemperature = nil
            case nil:
                break
            }
        }
        return lamp
    }
}
