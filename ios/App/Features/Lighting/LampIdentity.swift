import LugnDesign
import LugnKit
import SwiftUI

/// What a lamp is, as the server reports it: its id, availability, who has
/// it, what it reports beside what Lugn asks of it, and its adapter when
/// the room view names one (lamps on Lugn's own firmware). The server does
/// not let a phone rename a lamp or change its adapter, so this is read-only
/// and says so.
struct LampIdentity: View {
    @Environment(RoomStore.self) private var store
    let lights: [LightView]

    var body: some View {
        let room = store.snapshot
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Enhet"))
            ForEach(lights) { light in
                let firmware = room?.firmwareLamp(driving: light.id)
                PlainGroup {
                    InfoRow("number", Text("Id"), value: Text(verbatim: light.id.rawValue))
                    InfoRow("dot.radiowaves.left.and.right", Text("Tillgänglighet"), value: LampIdentity.availability(light.availability), valueColour: light.availability == .available ? nil : LugnColor.warn)
                    InfoRow("hand.point.up.left", Text("Styrs av"), value: LampIdentity.owner(light, room: room, store: store))
                    InfoRow("eye", Text("Rapporterat"), value: LampIdentity.values(light.observed))
                    InfoRow("target", Text("Lugn vill"), value: LampIdentity.values(light.intent))
                    if let matches = light.matchesIntent {
                        InfoRow(matches ? "checkmark.circle" : "arrow.triangle.2.circlepath", Text("Stämmer"), value: matches ? Text("Ja") : Text("Inte än"), valueColour: matches ? nil : LugnColor.warn)
                    }
                    InfoRow("cpu", Text("Adapter"), value: firmware.map { Text(verbatim: "\(LampIdentity.kind($0.kind)) · \(LampIdentity.link($0.link))") } ?? Text("Rapporteras inte"))
                    if let version = firmware?.firmware {
                        InfoRow("shippingbox", Text("Firmware"), value: Text(verbatim: version))
                    }
                }
            }
            Text("Namn och adapter ställs in på Lugn-servern. Servern låter inte telefonen ändra dem.")
                .lugnStyle(.value)
                .foregroundStyle(LugnColor.ink2)
        }
    }

    static func availability(_ availability: Availability) -> Text {
        switch availability {
        case .available: Text("Svarar")
        case .degraded: Text("Svarar ojämnt")
        case .unavailable: Text("Svarar inte")
        }
    }

    @MainActor
    static func owner(_ light: LightView, room: StateView?, store: RoomStore) -> Text {
        if light.externalControl { return Text("En effekt") }
        if !light.overridden.isEmpty { return Text("Dig (för hand)") }
        if let scene = room?.lighting.scene(store.intendedScene) { return Text(verbatim: scene.name) }
        return Text("Ingen scen")
    }

    /// "På · 72 % · 2 700 K", "Av", or "Okänt" when nothing is known.
    static func values(_ values: LightValues) -> Text {
        var parts: [String] = []
        switch values.power {
        case true?: parts.append(String(localized: "På"))
        case false?: return Text("Av")
        case nil: break
        }
        if let brightness = values.brightness { parts.append("\(brightness) %") }
        if let rgb = values.rgb, rgb.count == 3 {
            parts.append(LampColourState.name(RGB(bytes: rgb)))
        } else if let kelvin = values.colorTemperature {
            parts.append(LugnFormat.kelvin(kelvin))
        }
        return parts.isEmpty ? Text("Okänt") : Text(verbatim: parts.joined(separator: " · "))
    }

    static func kind(_ kind: String) -> String {
        switch kind {
        case "lamp15": "lamp15"
        case "lb100": "LB100"
        default: kind
        }
    }

    static func link(_ link: String) -> String {
        switch link {
        case "native": String(localized: "Lugns protokoll")
        case "fallback": String(localized: "Reservläge")
        case "down": String(localized: "Nere")
        default: String(localized: "Okänd länk")
        }
    }
}
