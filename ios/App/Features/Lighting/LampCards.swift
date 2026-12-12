import LugnDesign
import LugnKit
import SwiftUI

// A lamp's page as cards: one card per light, with its level in the voice,
// its switch and a level bar; Värme and Färg as two smaller cards that open
// their drawers (or, on a lamp with zones, as rows inside the zone's card).
// A card shows only what the lamp can do: no bar on a lamp that does not
// dim, no Värme without white, no Färg without colour. Few words: the
// numbers, the names and the switches say it.

// MARK: Card

extension View {
    /// The lamp page's one card: the raised surface and its lit edge, washed
    /// from the top corner by `light`, as strongly as `lit` (0–1).
    func lampCard(_ light: RGB? = nil, lit: Double = 0) -> some View {
        modifier(LampCardSurface(light: light, lit: lit))
    }
}

private struct LampCardSurface: ViewModifier {
    let light: RGB?
    let lit: Double
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.tile, style: .continuous)
        let dark = scheme == .dark
        content
            .padding(Space.x2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                ZStack {
                    shape.fill(LugnColor.raised)
                    if let light, lit > 0 {
                        shape.fill(RadialGradient(
                            colors: [light.color(opacity: (dark ? 0.08 : 0.06) + (dark ? 0.24 : 0.14) * lit), .clear],
                            center: .topLeading,
                            startRadius: 0,
                            endRadius: 360
                        ))
                    }
                }
            }
            .overlay { shape.strokeBorder(.surfaceEdge, lineWidth: 1) }
            .animation(LugnMotion.reglage, value: lit)
    }
}

// MARK: Light

/// A light: its level in the voice and its switch, the level bar, the
/// quick levels on a lamp's own page, then `footer` (a zone's Värme or
/// Färg). Not answering, the card stays but nothing in it acts.
struct LightCard<Footer: View>: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    let light: LightView
    var zone: Text?
    var dimmable = true
    var levels = false
    @ViewBuilder var footer: Footer
    @State private var draft: Int?
    @State private var toggles = 0

    var body: some View {
        let on = draft != nil || Intended.isOn(light, store: store)
        let level = draft.map(Double.init) ?? Intended.lampLevel(light, store: store)
        let colour = LampColourState.shown(light, store: store)
        let accent = LampColourState.accent(light, store: store, scheme: scheme)
        let unavailable = light.availability == .unavailable
        VStack(alignment: .leading, spacing: Space.x2) {
            HStack(alignment: .center, spacing: Space.x1) {
                VStack(alignment: .leading, spacing: 0) {
                    if let zone { zone.lugnStyle(.value).foregroundStyle(LugnColor.ink2) }
                    readout(on: on, level: level)
                }
                .accessibilityHidden(true)
                Spacer(minLength: Space.x1)
                Toggle(isOn: Binding(get: { on }, set: { @MainActor _ in
                    toggles += 1
                    LampControl.toggle(light, store: store)
                })) {
                    zone.map { Text("Ström \($0)") } ?? Text("Ström")
                }
                .labelsHidden()
                .tint(accent.color)
            }
            if dimmable {
                LevelBar(light: light, draft: $draft, colour: colour, label: zone.map { Text("Ljusstyrka \($0)") } ?? Text("Ljusstyrka"))
                if levels { QuickLevels(light: light, tint: accent) }
            }
            footer
        }
        .disabled(unavailable)
        .opacity(unavailable ? 0.55 : 1)
        .haptic(.transport, trigger: toggles)
        .lampCard(colour, lit: on && !unavailable ? 0.35 + 0.65 * BrightnessCurve.lamp.position(of: level) : 0)
    }

    private func readout(on: Bool, level: Double) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 3) {
            if on, dimmable {
                Text("\(Int(level.rounded()))")
                    .lugnStyle(.voiceState)
                    .contentTransition(.numericText())
                Text(verbatim: "%").lugnStyle(.value).foregroundStyle(LugnColor.ink2)
            } else {
                Text(on ? "På" : "Av").lugnStyle(.voiceState)
            }
        }
        .foregroundStyle(LugnColor.ink)
        .lineLimit(1)
        .animation(LugnMotion.siffra, value: Int(level.rounded()))
    }
}

extension LightCard where Footer == EmptyView {
    init(light: LightView, zone: Text? = nil, dimmable: Bool = true, levels: Bool = false) {
        self.init(light: light, zone: zone, dimmable: dimmable, levels: levels) { EmptyView() }
    }
}

/// The level as a bar filled with the lamp's light along the lamp curve.
/// Drag sideways anywhere on it; a vertical swipe scrolls the page. Never
/// below 1 %: only the switch turns the lamp off.
private struct LevelBar: View {
    @Environment(RoomStore.self) private var store
    let light: LightView
    @Binding var draft: Int?
    let colour: RGB
    let label: Text
    @State private var start: Double?
    /// nil until the drag has a direction; false for a vertical one.
    @State private var sideways: Bool?
    @State private var lastSent: TimeInterval = 0
    @State private var edges = 0

    var body: some View {
        let intended = Intended.lampLevel(light, store: store)
        let level = draft.map(Double.init) ?? intended
        let on = draft != nil || intended >= 0.5
        let shape = RoundedRectangle(cornerRadius: Radius.small, style: .continuous)
        GeometryReader { proxy in
            let width = proxy.size.width
            let position = on ? BrightnessCurve.lamp.position(of: level) : 0
            ZStack(alignment: .leading) {
                shape.fill(LugnColor.raised2)
                if on {
                    // 1 % keeps a sliver, so the floor never reads as off.
                    Rectangle()
                        .fill(LinearGradient(colors: [colour.color(opacity: 0.78), colour.color], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(width * position, 30))
                        .overlay(alignment: .trailing) {
                            Capsule()
                                .fill(colour.luminance > 0.6 ? Color.black.opacity(0.32) : Color.white.opacity(0.9))
                                .frame(width: 4, height: 20)
                                .padding(.trailing, 11)
                        }
                }
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(.surfaceEdge, lineWidth: 1) }
            .contentShape(shape)
            .animation(LugnMotion.reglage, value: level)
            .simultaneousGesture(drag(span: width))
        }
        .frame(height: 52)
        .haptic(.faderEnd, trigger: edges)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(on ? Text("\(Int(level)) procent") : Text("av"))
        .accessibilityAdjustableAction { direction in
            store.send(.setLightBrightness(light.id, percent: BrightnessCurve.lamp.adjusted(on ? level : 0, up: direction == .increment)))
        }
    }

    /// Relative: the bar's width runs the whole curve. Measured on screen,
    /// not in the bar, which moves with the page while it scrolls.
    private func drag(span: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 6, coordinateSpace: .global)
            .onChanged { gesture in
                let direction = sideways ?? (abs(gesture.translation.width) > abs(gesture.translation.height))
                sideways = direction
                guard direction else { return }
                let curve = BrightnessCurve.lamp
                let begin = start ?? {
                    let level = Intended.lampLevel(light, store: store)
                    return level >= 0.5 ? curve.position(of: level) : 0
                }()
                start = begin
                let percent = curve.percent(at: begin + Double(gesture.translation.width / max(span, 1)))
                if percent != draft, percent == 1 || percent == 100 { edges += 1 }
                draft = percent
                let now = gesture.time.timeIntervalSinceReferenceDate
                if now - lastSent > 0.12 {
                    lastSent = now
                    store.send(.setLightBrightness(light.id, percent: percent))
                }
            }
            .onEnded { _ in
                if sideways == true, let draft { store.send(.setLightBrightness(light.id, percent: draft)) }
                start = nil
                sideways = nil
                draft = nil
            }
    }
}

/// Quick levels as a row of small chips.
private struct QuickLevels: View {
    @Environment(RoomStore.self) private var store
    let light: LightView
    let tint: RGB
    @State private var choices = 0
    static let levels = [1, 10, 25, 50, 100]

    var body: some View {
        let level = Intended.lampLevel(light, store: store)
        let on = level >= 0.5
        HStack(spacing: 6) {
            ForEach(Self.levels, id: \.self) { percent in
                let chosen = on && Int(level.rounded()) == percent
                Button {
                    choices += 1
                    store.send(.setLightBrightness(light.id, percent: percent))
                } label: {
                    Text("\(percent) %")
                        .lugnStyle(.value)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .foregroundStyle(chosen ? LugnColor.ink : LugnColor.ink2)
                        .frame(maxWidth: .infinity, minHeight: 36)
                        .lugnChip(chosen: chosen, tint: tint)
                        .padding(.vertical, 4)
                        .contentShape(.rect)
                }
                .buttonStyle(PressScaleButtonStyle())
                .accessibilityLabel(Text("\(percent) procent"))
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
        .padding(.vertical, -4)
        .haptic(.choice, trigger: choices)
    }
}

// MARK: Värme and Färg

/// Värme as a small card: the lamp's white, its name, and where it sits in
/// the lamp's range. Opens the Värme drawer.
struct WhiteCard: View {
    @Environment(RoomStore.self) private var store
    let light: LightView
    let range: ClosedRange<Double>
    let action: () -> Void

    var body: some View {
        let kelvin = LampColourState.kelvin(light, store: store)
        let active = LampColourState.showsWhite(light, store: store)
        ChoiceCard(
            title: Text("Värme"),
            value: kelvin.map { Text("\($0) K") },
            detail: kelvin.map { Text(verbatim: Copy.kelvinName(Double($0)).capitalized) },
            active: active,
            tint: kelvin.map { KelvinRamp.color(Double($0)) } ?? RoomLook.colour(light),
            action: action
        ) {
            KelvinBar(range: range, kelvin: kelvin.map(Double.init))
        }
        .accessibilityLabel(Text("Värme"))
        .accessibilityValue(kelvin.map { Text("\($0) kelvin, \(Copy.kelvinName(Double($0)))") } ?? Text(verbatim: "–"))
        .accessibilityHint(Text("Öppnar värmen"))
    }
}

/// Färg as a small card: the colour's name over the eight named hues, the
/// nearest ringed. Opens the Färg drawer.
struct ColourCard: View {
    @Environment(RoomStore.self) private var store
    let light: LightView
    let action: () -> Void

    var body: some View {
        let rgb = LampColourState.rgb(light, store: store)
        let active = LampColourState.showsColour(light, store: store)
        ChoiceCard(
            title: Text("Färg"),
            value: rgb.map { Text(verbatim: LampColourState.name($0)) },
            detail: nil,
            active: active,
            tint: rgb ?? RoomLook.colour(light),
            action: action
        ) {
            HueDots(chosen: rgb.map(LampColourState.hueIndex))
        }
        .accessibilityLabel(Text("Färg"))
        .accessibilityValue(rgb.map { Text(verbatim: LampColourState.name($0)) } ?? Text(verbatim: "–"))
        .accessibilityHint(Text("Öppnar färgerna"))
    }
}

/// A small card that opens a drawer: its word on top, a dot of its light
/// while it is what the lamp shows, the value and a small picture below.
private struct ChoiceCard<Picture: View>: View {
    let title: Text
    let value: Text?
    let detail: Text?
    let active: Bool
    let tint: RGB
    let action: () -> Void
    @ViewBuilder var picture: Picture

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    title.lugnStyle(.name).foregroundStyle(LugnColor.ink)
                    Spacer(minLength: 4)
                    if active {
                        Circle()
                            .fill(tint.color)
                            .frame(width: 7, height: 7)
                            .shadow(color: tint.color(opacity: 0.8), radius: 4)
                    }
                }
                Spacer(minLength: Space.x2)
                // No value yet (a colour never chosen): the picture alone.
                if let value {
                    value
                        .lugnStyle(.valueStrong)
                        .foregroundStyle(active ? LugnColor.ink : LugnColor.ink2)
                        .contentTransition(.numericText())
                }
                if let detail { detail.lugnStyle(.value).foregroundStyle(LugnColor.ink2) }
                picture.padding(.top, 10)
            }
            .lineLimit(1)
            .minimumScaleFactor(0.75)
            .frame(maxWidth: .infinity, minHeight: 112, alignment: .topLeading)
            .lampCard()
            .contentShape(.rect(cornerRadius: Radius.tile, style: .continuous))
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// A zone's Värme or Färg as a row inside its card: a small picture, the
/// word and the value, opening its drawer.
struct CardRow<Picture: View>: View {
    let title: Text
    let value: Text?
    let active: Bool
    let action: () -> Void
    @ViewBuilder var picture: Picture

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                picture
                title.lugnStyle(.text).foregroundStyle(LugnColor.ink)
                Spacer(minLength: Space.x1)
                if let value {
                    value.lugnStyle(.value)
                        .foregroundStyle(active ? LugnColor.ink : LugnColor.ink2)
                        .contentTransition(.numericText())
                }
                Image(systemName: "chevron.right")
                    .lugnIcon(12, weight: .semibold)
                    .foregroundStyle(LugnColor.ink3)
                    .accessibilityHidden(true)
            }
            .lineLimit(1)
            .frame(minHeight: Space.hit)
            .contentShape(.rect)
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(value ?? Text(verbatim: "–"))
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// The white range as a thin bar, a dot where the lamp sits.
struct KelvinBar: View {
    let range: ClosedRange<Double>
    let kelvin: Double?
    var height: CGFloat = 8
    var knob: CGFloat = 18

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            Capsule()
                .fill(LinearGradient(
                    colors: [KelvinRamp.color(range.lowerBound).color, KelvinRamp.color((range.lowerBound + range.upperBound) / 2).color, KelvinRamp.color(range.upperBound).color],
                    startPoint: .leading,
                    endPoint: .trailing
                ))
                .frame(height: height)
                .frame(maxHeight: .infinity)
                .overlay(alignment: .leading) {
                    if let kelvin {
                        let x = (min(max(kelvin, range.lowerBound), range.upperBound) - range.lowerBound) / (range.upperBound - range.lowerBound)
                        Circle()
                            .fill(KelvinRamp.color(kelvin).color)
                            .overlay { Circle().strokeBorder(.white, lineWidth: 2) }
                            .frame(width: knob, height: knob)
                            .shadow(color: .black.opacity(0.3), radius: 2)
                            .offset(x: x * (width - knob))
                    }
                }
        }
        .frame(height: knob)
        .accessibilityHidden(true)
    }
}

/// The eight named hues as dots, the chosen one ringed.
private struct HueDots: View {
    let chosen: Int?

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(HueRamp.stops.enumerated()), id: \.offset) { index, stop in
                Circle()
                    .fill(stop.color)
                    .frame(width: 13, height: 13)
                    .overlay {
                        if index == chosen {
                            Circle().strokeBorder(.white, lineWidth: 2).frame(width: 19, height: 19)
                        }
                    }
                    .frame(maxWidth: .infinity)
            }
        }
        .frame(height: 19)
        .accessibilityHidden(true)
    }
}

/// The rear's colour as a swatch, or the look that drives it.
struct ColourSwatch: View {
    let rgb: RGB?
    /// "ambilight" or "music" while one drives the colour.
    var mode: String?

    var body: some View {
        Group {
            if let mode {
                Image(systemName: mode == "music" ? "music.note" : "display")
                    .lugnIcon(Icon.small, weight: .semibold)
                    .foregroundStyle(LugnColor.ink)
                    .frame(width: 28, height: 28)
                    .background(LugnColor.raised2, in: .circle)
            } else if let rgb {
                Circle().fill(rgb.color).frame(width: 24, height: 24)
                    .overlay { Circle().strokeBorder(.white.opacity(0.5), lineWidth: 1.5) }
                    .frame(width: 28, height: 28)
            } else {
                Circle().fill(AngularGradient(colors: HueRamp.stops.map(\.color) + [HueRamp.stops[0].color], center: .center))
                    .frame(width: 24, height: 24)
                    .frame(width: 28, height: 28)
            }
        }
        .accessibilityHidden(true)
    }
}
