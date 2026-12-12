import LugnDesign
import LugnKit
import SwiftUI

/// Brightness, warmth and colour side by side, for a set of lamps. Labels
/// are icon + value only. Starts from what the lamps report and then
/// follows the finger; whichever of warmth and colour was touched last is
/// the one in use.
struct LightDesk: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicType
    /// The lamps a change goes to.
    let targets: [LightView]
    var editable = true
    /// The colour fader; off for lamps that are white only.
    var showsColour = true
    /// The brightness fader; off where a page has its own.
    var showsBrightness = true
    /// Brightness to show when no lamp reports one.
    var fallbackBrightness: Double = 50

    @State private var brightness: Double = 50
    @State private var kelvin: Double = 2700
    @State private var hue: Double = 0
    @State private var colourActive = false

    private var lightColour: RGB { colourActive ? HueRamp.color(hue) : KelvinRamp.color(kelvin) }

    var body: some View {
        let height: CGFloat = showsBrightness ? (dynamicType.isAccessibilitySize ? 240 : 280) : (dynamicType.isAccessibilitySize ? 200 : 220)
        // Without brightness, warmth and colour share the width.
        let side: CGFloat = showsBrightness ? 72 : 112
        VStack(alignment: .leading, spacing: Space.x2) {
            HStack(alignment: .bottom, spacing: Space.x2) {
                if showsBrightness {
                    Color.clear.frame(width: 16, height: 1)
                    readout("sun.max", Text(brightness < 0.5 ? "Av" : "\(Int(brightness)) %"), width: 136)
                }
                readout("thermometer.medium", colourActive ? Text(verbatim: "–") : Text("\(Int(kelvin)) K"), width: side, dim: colourActive)
                if showsColour {
                    readout("paintpalette", colourActive ? Text(Copy.hueName(HueRamp.band(hue))) : Text(verbatim: "–"), width: side, dim: !colourActive)
                }
            }
            HStack(alignment: .top, spacing: Space.x2) {
                if showsBrightness {
                    FaderScale(fraction: brightness / 100)
                        .frame(height: height)
                    VerticalFader(
                        value: brightness, reported: reportedBrightness, spec: .brightness, track: .level(lightColour),
                        label: Text("Ljusstyrka"), spokenValue: { Text("\(Int($0)) procent") }
                    ) { value, _ in
                        // The bottom is 1 %: a drag never turns the lamps off.
                        let percent = BrightnessCurve.lamp.clamped(value)
                        brightness = Double(percent)
                        for light in targets { store.send(.setLightBrightness(light.id, percent: percent)) }
                    }
                    .frame(width: 136, height: height)
                }
                VerticalFader(
                    value: kelvin, spec: .warmth, track: .gradient(KelvinRamp.stops.map(\.rgb)), active: !colourActive, quantum: 50,
                    label: Text("Värme"), spokenValue: { Text("\(Int($0)) kelvin, \(Copy.kelvinName($0))") }
                ) { value, _ in
                    kelvin = value
                    colourActive = false
                    for light in targets { store.send(.setLightColour(light.id, .kelvin(Int(value)))) }
                }
                .frame(width: side, height: height)
                if showsColour {
                    VerticalFader(
                        value: hue, spec: .hue, track: .gradient(HueRamp.stops), active: colourActive, quantum: 0.005,
                        label: Text("Färg"), spokenValue: { Text(Copy.hueName(HueRamp.band($0))) }
                    ) { value, _ in
                        hue = value
                        colourActive = true
                        let rgb = HueRamp.color(value).bytes
                        for light in targets { store.send(.setLightColour(light.id, .rgb(rgb[0], rgb[1], rgb[2]))) }
                    }
                    .frame(width: side, height: height)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .disabled(!editable)
        .opacity(editable ? 1 : 0.45)
        .task(id: targets.map(\.id)) { load() }
    }

    private func readout(_ symbol: String, _ value: Text, width: CGFloat, dim: Bool = false) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol).lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2)
            value
                .lugnStyle(.valueStrong)
                .foregroundStyle(dim ? LugnColor.ink3 : LugnColor.ink)
                .contentTransition(.numericText())
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(width: width, alignment: .leading)
        .accessibilityHidden(true)
    }

    private var reportedBrightness: Double? {
        let on = targets.filter(\.isObservedOn).compactMap(\.observed.brightness)
        guard !on.isEmpty else { return nil }
        return Double(on.reduce(0, +)) / Double(on.count)
    }

    /// Start from what the lamps in scope report.
    private func load() {
        let lit = targets.filter(\.isObservedOn)
        let source = lit.isEmpty ? targets : lit
        let levels = lit.compactMap { $0.observed.brightness ?? $0.intent.brightness }
        brightness = lit.isEmpty ? 0 : (levels.isEmpty ? fallbackBrightness : Double(levels.reduce(0, +) / levels.count))
        let temps = source.compactMap { $0.observed.colorTemperature ?? $0.intent.colorTemperature }
        kelvin = temps.isEmpty ? 2700 : Double(temps.reduce(0, +) / temps.count)
        if let rgb = source.compactMap({ $0.observed.rgb ?? $0.intent.rgb }).first(where: { $0.count == 3 }) {
            let target = RGB(bytes: rgb)
            hue = (0...200).map { Double($0) / 200 }.min { a, b in
                HueRamp.color(a).distance(to: target) < HueRamp.color(b).distance(to: target)
            } ?? 0
            colourActive = true
        } else {
            colourActive = false
        }
    }
}
