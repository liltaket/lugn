import LugnDesign
import LugnKit
import SwiftUI

// The parts of a lamp page that only a lamp on Lugn's own firmware has
// (`state.firmware`): what lamp15's rear shows, and what the firmware is
// doing inside. Without the section the lamp page is the plain one.
//
// There is no rear-mode command. Each mode has its owner: Av and Färg are
// the rear's power and colour (`lighting.set`; Färg from ambilight or music
// sends the rear's colour, which holds it as its own), Musik is the Hub's
// "Bakljuset följer musiken" (`settings.quick` `musicLight`), and Ambilight
// is Dynamisk's decision, shown and never set here.

// MARK: Rear

/// lamp15's rear: Av and Färg act, Musik is the Hub's switch, Ambilight is
/// a status Dynamisk owns.
struct RearModes: View {
    @Environment(RoomStore.self) private var store
    let rear: LampFirmwareView.Rear
    let light: LightView
    let tint: RGB
    @State private var choices = 0

    private var musicSetting: QuickSetting? { store.snapshot?.settings?.quick("musicLight") }

    /// The music switch, a save in flight first.
    private var musicEnabled: Bool? {
        if let write = store.settingWrite(.quick("musicLight")), write.isSaving, case let .quick(_, .bool(value)) = write.change { return value }
        if case let .bool(value)? = musicSetting?.value { return value }
        return rear.musicEnabled
    }

    /// What the rear shows, a power command in flight first.
    private var mode: String? {
        if let pending = store.pending(.lightPower(light.id)), !pending.phase.isFailed, case let .setLightPower(_, on) = pending.command {
            return on ? (rear.mode == "off" ? "solid" : rear.mode) : "off"
        }
        if store.pending(.lightColour(light.id)).map({ !$0.phase.isFailed }) == true { return "solid" }
        return rear.mode
    }

    var body: some View {
        let mode = mode
        let unavailable = light.availability == .unavailable
        VStack(alignment: .leading, spacing: Space.x1) {
            HStack(spacing: Space.x1) {
                ModeChip(symbol: "power", title: Text("Av"), chosen: mode == "off", tint: tint) {
                    choices += 1
                    store.send(.setLightPower(light.id, on: false))
                }
                .disabled(unavailable)
                ModeChip(symbol: "paintpalette", title: Text("Färg"), chosen: mode == "solid" || mode == "accent", tint: tint) {
                    choices += 1
                    if mode == "ambilight" || mode == "music" {
                        // A colour by hand takes the rear back from the mode:
                        // its last colour, or the light it shows now.
                        let rgb = (light.intent.rgb ?? light.observed.rgb).flatMap { $0.count == 3 ? $0 : nil } ?? RoomLook.colour(light).bytes
                        store.send(.setLightColour(light.id, .rgb(rgb[0], rgb[1], rgb[2])))
                    } else {
                        store.send(.setLightPower(light.id, on: true))
                    }
                }
                .disabled(unavailable)
                if let musicSetting, musicSetting.kind == .toggle {
                    ModeChip(symbol: "music.note", title: Text("Musik"), chosen: musicEnabled == true, tint: tint) {
                        choices += 1
                        store.change(.quick(id: musicSetting.id, value: .bool(!(musicEnabled ?? false))))
                    }
                    .disabled(!store.canChangeSettings)
                    .accessibilityLabel(Text("Bakljuset följer musiken"))
                    .accessibilityValue(musicEnabled == true ? Text("på") : Text("av"))
                } else {
                    StatusChip(symbol: "music.note", title: Text("Musik"), on: mode == "music")
                }
                StatusChip(symbol: "display", title: Text("Ambilight"), on: mode == "ambilight")
            }
            .haptic(.choice, trigger: choices)
        }
    }

}

/// A chip that acts: icon over a word, lit when chosen.
struct ModeChip: View {
    let symbol: String
    let title: Text
    let chosen: Bool
    let tint: RGB
    let action: () -> Void
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: symbol).lugnIcon(Icon.small, weight: .semibold)
                title.lugnStyle(.unit).lineLimit(1).minimumScaleFactor(0.8)
            }
            .foregroundStyle(chosen ? LugnColor.ink : LugnColor.ink2)
            .frame(maxWidth: .infinity, minHeight: 56)
            .background(chosen ? AnyShapeStyle(tint.color(opacity: 0.2)) : AnyShapeStyle(LugnColor.raised), in: .rect(cornerRadius: Radius.small, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: Radius.small, style: .continuous)
                    .strokeBorder(chosen ? AnyShapeStyle(tint.color(opacity: 0.62)) : AnyShapeStyle(.surfaceEdge), lineWidth: chosen ? 1.5 : 1)
            }
            .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}

/// A chip that only tells: an outline, filled with glass while on. Not a
/// button, so it never looks like one.
private struct StatusChip: View {
    let symbol: String
    let title: Text
    let on: Bool

    var body: some View {
        VStack(spacing: 4) {
            Image(systemName: symbol).lugnIcon(Icon.small, weight: .semibold)
            title.lugnStyle(.unit).lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(on ? LugnColor.ink : LugnColor.ink3)
        .frame(maxWidth: .infinity, minHeight: 58)
        .background {
            RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
                .strokeBorder(LugnColor.line, style: StrokeStyle(lineWidth: 1, dash: on ? [] : [4, 4]))
        }
        .glassEffect(on ? .regular : .identity, in: .rect(cornerRadius: Radius.row, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityValue(on ? Text("på") : Text("av"))
    }
}

/// What a firmware lamp's zone takes by hand.
@MainActor
enum FirmwareLamp {
    /// lamp15's front is white only; the rear and an LB100 take colour where
    /// the lamp otherwise does.
    static func takesColour(_ lamp: LampFirmwareView, light: LightView, store: RoomStore) -> Bool {
        if lamp.kind == "lamp15", lamp.lightId == light.id { return false }
        return LightAbility.supportsColour(light, described: store.snapshot?.settings?.sceneLights ?? [])
    }

    /// The rear runs on ambilight or music: a colour by hand would take it
    /// back, so the strip waits until it shows its own colour or is off.
    static func takesColourByHand(_ lamp: LampFirmwareView, light: LightView) -> Bool {
        guard let rear = lamp.rear, rear.lightId == light.id else { return true }
        return rear.mode != "ambilight" && rear.mode != "music"
    }
}

// MARK: Inside

/// What Lugn's own firmware reports, as a card: a seal and "Byggd för
/// Lugn" with the version, one short line only when something is off, then
/// the facts the lamp reports in two columns. Facts the lamp does not
/// report are left out.
struct FirmwarePanel: View {
    let lamp: LampFirmwareView

    var body: some View {
        VStack(alignment: .leading, spacing: Space.x2) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Image(systemName: Self.healthy(lamp) ? "checkmark.seal.fill" : "seal")
                        .lugnIcon(17, weight: .semibold)
                        .foregroundStyle(Self.healthy(lamp) ? LugnColor.good : LugnColor.warn)
                    Text("Byggd för Lugn").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                    Spacer(minLength: Space.x1)
                    if let version = lamp.firmware {
                        Text(verbatim: version).lugnStyle(.value).foregroundStyle(LugnColor.ink3)
                    }
                }
                if let status = Self.status(lamp) {
                    status.lugnStyle(.value).foregroundStyle(LugnColor.warn)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Self.accessibilityLabel(lamp))
            .accessibilityAddTraits(.isHeader)
            // Re-read each half minute so the dial's "för X sedan" ages.
            TimelineView(.periodic(from: .now, by: 30)) { context in
                LazyVGrid(columns: [GridItem(.flexible(), alignment: .topLeading), GridItem(.flexible(), alignment: .topLeading)], alignment: .leading, spacing: Space.x2) {
                    ForEach(Array(Self.facts(lamp, now: context.date).enumerated()), id: \.offset) { _, fact in
                        FactView(fact: fact)
                    }
                }
            }
        }
        .lampCard()
    }

    /// Native, answering and confirmed (or not yet asked to confirm).
    static func healthy(_ lamp: LampFirmwareView) -> Bool {
        lamp.link == "native" && lamp.confirmed != false
    }

    /// One short line when something is off; nothing when all is well.
    static func status(_ lamp: LampFirmwareView) -> Text? {
        switch lamp.link {
        case "native":
            return lamp.confirmed == false ? Text("Väntar på bekräftelse") : nil
        case "fallback":
            return Text("Via reservvägen")
        case "down":
            if let at = lamp.observedAt { return Text("Svarar inte, hörd \(at, format: .relative(presentation: .named))") }
            return Text("Svarar inte")
        default:
            return Text("Inte hörd än")
        }
    }

    static func accessibilityLabel(_ lamp: LampFirmwareView) -> Text {
        let built = lamp.firmware.map { Text("Byggd för Lugn, version \($0)") } ?? Text("Byggd för Lugn")
        guard let status = status(lamp) else { return built }
        return Text("\(built). \(status)")
    }

    struct Fact {
        let symbol: String
        let value: Text
        let label: Text
        var detail: Text?
    }

    static func facts(_ lamp: LampFirmwareView, now: Date = Date()) -> [Fact] {
        var facts: [Fact] = []
        if let seconds = lamp.uptimeSeconds {
            facts.append(Fact(symbol: "clock", value: uptime(Int(seconds)), label: Text("Igång")))
        }
        if let rssi = lamp.rssi {
            let quality: Text = rssi >= -60 ? Text("Wi-Fi, starkt") : (rssi >= -70 ? Text("Wi-Fi, bra") : Text("Wi-Fi, svagt"))
            facts.append(Fact(symbol: "wifi", value: Text("\(Int(rssi)) dBm"), label: quality))
        }
        if let temperature = lamp.chipTemperatureC {
            facts.append(Fact(symbol: "thermometer.medium", value: Text("\(temperature, format: .number.precision(.fractionLength(0...1))) °C"), label: thermal(lamp.thermal)))
        }
        if let source = lamp.stream?.source {
            facts.append(Fact(symbol: "waveform", value: stream(source), label: Text("Ljuskälla")))
        }
        if let reason = lamp.resetReason {
            facts.append(Fact(symbol: "arrow.counterclockwise", value: resetReason(reason), label: Text("Senaste omstart")))
        }
        if let dial = lamp.dial {
            facts.append(Fact(symbol: "dial.medium", value: Text(verbatim: dialValue(dial)), label: Text(verbatim: dialLabel(dial)), detail: dialDetail(dial, now: now).map { Text(verbatim: $0) }))
        }
        if let bytes = lamp.freeHeapBytes {
            facts.append(Fact(symbol: "memorychip", value: Text(verbatim: freeMemory(bytes)), label: Text("Ledigt minne")))
        }
        return facts
    }

    /// "14 händelser", "1 händelse": short enough for one line.
    static func dialValue(_ dial: LampFirmwareView.Dial) -> String {
        dial.events == 1 ? String(localized: "1 händelse") : String(localized: "\(dial.events) händelser")
    }

    /// "Vred", or with what it missed: "Vred, 2 missade", "Vred, 1 missad".
    static func dialLabel(_ dial: LampFirmwareView.Dial) -> String {
        guard dial.missed > 0 else { return String(localized: "Vred") }
        return dial.missed == 1 ? String(localized: "Vred, 1 missad") : String(localized: "Vred, \(dial.missed) missade")
    }

    /// "senast: höger för 3 min sedan"; `nil` before the first event. A
    /// gesture this version does not know is left unnamed.
    static func dialDetail(_ dial: LampFirmwareView.Dial, now: Date = Date()) -> String? {
        guard let at = dial.lastAt else { return nil }
        let ago = LugnFormat.relative(min(at, now), now: now)
        if let gesture = dial.lastEvent.flatMap(gesture) {
            return String(localized: "senast: \(gesture) \(ago)")
        }
        return String(localized: "senast \(ago)")
    }

    /// The dial's gesture in Swedish; `nil` for one this version does not know.
    static func gesture(_ event: String) -> String? {
        switch event {
        case "press": String(localized: "tryck")
        case "press_right": String(localized: "tryck + höger")
        case "press_left": String(localized: "tryck + vänster")
        case "right": String(localized: "höger")
        case "left": String(localized: "vänster")
        case "long_press": String(localized: "långt tryck")
        default: nil
        }
    }

    /// "44 kB" (1 kB = 1024 bytes), "812 B" below one.
    static func freeMemory(_ bytes: Int) -> String {
        if bytes < 1024 { return String(localized: "\(bytes) B") }
        let kilobytes = Int((Double(bytes) / 1024).rounded())
        return String(localized: "\(kilobytes) kB")
    }

    static func uptime(_ seconds: Int) -> Text {
        let days = seconds / 86_400
        let hours = seconds % 86_400 / 3600
        let minutes = seconds % 3600 / 60
        if days > 0 { return Text("\(days) d \(hours) h") }
        if hours > 0 { return Text("\(hours) h \(minutes) min") }
        return Text("\(minutes) min")
    }


    static func thermal(_ state: String?) -> Text {
        switch state {
        case "derated": Text("Chip, dämpat för värmen")
        case "cut": Text("Chip, släckt för värmen")
        default: Text("Chip")
        }
    }

    static func stream(_ source: String) -> Text {
        switch source {
        case "ambilight": Text("Ambilight")
        case "music": Text("Musik")
        case "lugn": Text("Lugn")
        case "none": Text("Ingen")
        default: Text("Annan")
        }
    }

    static func resetReason(_ reason: String) -> Text {
        switch reason {
        case "power_on": Text("Strömmen kom")
        case "reboot": Text("Omstart")
        case "watchdog": Text("Vakthunden")
        case "crash": Text("Krasch")
        default: Text("Annat")
        }
    }
}

private struct FactView: View {
    let fact: FirmwarePanel.Fact

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: fact.symbol).lugnIcon(Icon.small)
                .foregroundStyle(LugnColor.ink3)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 0) {
                fact.value.lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                fact.label.lugnStyle(.unit).foregroundStyle(LugnColor.ink3)
                if let detail = fact.detail {
                    detail.lugnStyle(.unit).foregroundStyle(LugnColor.ink3)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}
