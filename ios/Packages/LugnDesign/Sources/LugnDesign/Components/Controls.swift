import SwiftUI

// v2 controls: one anatomy for everything you drag (FillBar), one for every
// lamp (LightPuck), one for every device (DeviceTile). Content surfaces are
// plain fills; Liquid Glass stays in the system chrome and a few buttons.

// MARK: Fill bar

/// A bar that is its own slider: drag anywhere on it, sideways, to set the
/// value; the fill shows the level in the room's own light colour. The
/// leading content may hold a button (play/pause, power), which taps
/// through: the drag only claims mostly horizontal travel past 8 pt, so
/// pages still scroll.
///
/// Follows the finger 1:1 (no animation during a drag), plays the spec's
/// detent haptics, sends at most every 120 ms plus once on release, and
/// keeps the finger's value until the room reports it.
///
/// With a `curve` the bar is a lamp's brightness: the fill and the finger
/// follow the curve (the dim end gets most of the travel), the far left is
/// the curve's floor, so a drag never turns a lamp off, and VoiceOver steps
/// through `BrightnessCurve.stops`.
public struct FillBar<Leading: View, Trailing: View>: View {
    private let value: Double
    private let colour: RGB
    private let spec: FaderSpec
    private let enabled: Bool
    private let valueText: Text
    private let label: Text
    private let spokenValue: (Double) -> Text
    private let leading: Leading
    private let trailing: Trailing
    private let height: CGFloat
    private let curve: BrightnessCurve?
    private let onChange: (Double, Bool) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var driver = FaderDriver()
    @State private var start: Double?
    @State private var horizontal: Bool?
    @State private var lastSent: Double?

    /// - Parameters:
    ///   - value: 0–100.
    ///   - colour: the fill; pass a contrast-safe colour for the appearance.
    ///   - onChange: the value and whether it is the final one (release).
    ///   - trailing: a button after the value (play/pause); it taps through.
    ///   - curve: a brightness curve; `spec` then counts in positions 0–100
    ///     (use `.lampCurve`), while `value` and `onChange` stay in percent.
    public init(value: Double, colour: RGB, spec: FaderSpec = .lampRow, enabled: Bool = true, height: CGFloat = 64, curve: BrightnessCurve? = nil, valueText: Text, label: Text, spokenValue: @escaping (Double) -> Text, onChange: @escaping (Double, Bool) -> Void, @ViewBuilder leading: () -> Leading, @ViewBuilder trailing: () -> Trailing) {
        self.value = value
        self.curve = curve
        self.colour = colour
        self.spec = spec
        self.enabled = enabled
        self.valueText = valueText
        self.label = label
        self.spokenValue = spokenValue
        self.leading = leading()
        self.trailing = trailing()
        self.height = height
        self.onChange = onChange
    }

    /// A value (percent) as a position 0–100 along the bar.
    private func position(_ value: Double) -> Double { curve.map { $0.position(of: value) * 100 } ?? value }
    /// A position 0–100 as the value to send.
    private func level(_ position: Double) -> Double { curve.map { Double($0.percent(at: position / 100)) } ?? position }

    /// The position on screen: the finger's while dragging.
    private var shownPosition: Double { driver.draft ?? position(value) }
    /// The value on screen.
    private var shown: Double { driver.draft.map(level) ?? value }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        let shape = RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
        let tint = colour.over(palette.raised, alpha: scheme == .dark ? 0.40 : 0.34)
        // A curve bar says the finger's level while it moves.
        let text = curve != nil && driver.draft != nil ? Text("\(Int(shown)) %") : valueText
        GeometryReader { proxy in
            let w = proxy.size.width
            let fillWidth = w * min(max(shownPosition, 0), 100) / 100
            ZStack(alignment: .leading) {
                shape.fill(palette.raised.color)
                if shown > 0, enabled {
                    Rectangle()
                        .fill(tint.color)
                        .frame(width: fillWidth)
                }
                HStack(spacing: Space.x1) {
                    leading
                    Spacer(minLength: Space.x1)
                    text
                        .lugnStyle(.valueStrong)
                        .foregroundStyle(shown > 0 && enabled ? palette.ink.color : palette.ink3.color)
                        .contentTransition(.numericText())
                        .padding(.trailing, Trailing.self == EmptyView.self ? Space.x2 : 4)
                    trailing
                        .padding(.trailing, 10)
                }
                .padding(.leading, 10)
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(.surfaceEdge, lineWidth: 1) }
            .contentShape(shape)
            .simultaneousGesture(drag(width: w), including: enabled ? .all : .subviews)
        }
        .frame(height: height)
        .onChange(of: value) { _, new in driver.reported(position(new), tolerance: 1.5) }
        .accessibilityElement(children: .contain)
        // The buttons at either end stay reachable beside the slider.
        .accessibilityRepresentation {
            HStack {
                leading
                if let curve {
                    Color.clear
                        .accessibilityElement()
                        .accessibilityLabel(label)
                        .accessibilityValue(spokenValue(shown))
                        .accessibilityAdjustableAction { direction in
                            guard enabled else { return }
                            onChange(Double(curve.adjusted(shown, up: direction == .increment)), true)
                        }
                } else {
                    Slider(value: Binding(get: { shown }, set: { onChange($0.rounded(), true) }), in: 0...100, step: 5) { label }
                        .accessibilityValue(spokenValue(shown))
                        .disabled(!enabled)
                }
                trailing
            }
        }
    }

    /// Sends `position` as a value, unless that value just went out (a curve
    /// maps several positions to one percent).
    private func send(_ position: Double, final: Bool) {
        let value = level(position)
        guard value != lastSent || final else { return }
        lastSent = value
        onChange(value, final)
    }

    private var quantum: Double { curve == nil ? 1 : 0.1 }

    private func drag(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .local)
            .onChanged { gesture in
                if horizontal == nil { horizontal = abs(gesture.translation.width) > abs(gesture.translation.height) }
                guard horizontal == true else { return }
                let time = gesture.time.timeIntervalSinceReferenceDate
                if start == nil {
                    start = shownPosition
                    lastSent = nil
                    driver.begin(spec: spec, current: shownPosition, raw: shownPosition, time: time)
                }
                let raw = (start ?? 0) + Double(gesture.translation.width / max(width, 1)) * 100
                if let position = driver.drag(raw: raw, time: time, overshoot: 0, quantum: quantum) { send(position, final: false) }
            }
            .onEnded { _ in
                defer {
                    start = nil
                    horizontal = nil
                }
                guard horizontal == true else { return }
                let position = driver.end(quantum: quantum, animation: LugnMotion.reglage)
                if curve != nil {
                    // The release always goes out, so the receiver knows the
                    // drag ended (the room dimmer measures afresh).
                    if let draft = driver.draft { send(draft, final: true) }
                } else if let position {
                    send(position, final: true)
                }
            }
    }
}

extension FillBar where Trailing == EmptyView {
    public init(value: Double, colour: RGB, spec: FaderSpec = .lampRow, enabled: Bool = true, height: CGFloat = 64, curve: BrightnessCurve? = nil, valueText: Text, label: Text, spokenValue: @escaping (Double) -> Text, onChange: @escaping (Double, Bool) -> Void, @ViewBuilder leading: () -> Leading) {
        self.init(value: value, colour: colour, spec: spec, enabled: enabled, height: height, curve: curve, valueText: valueText, label: label, spokenValue: spokenValue, onChange: onChange, leading: leading) { EmptyView() }
    }
}

// MARK: Light puck

/// A lamp as a disc of its own light: filled in the lamp's colour and
/// brighter the higher it is set, a ring when off, dashed when it does not
/// answer. The glyph picks dark or light ink for contrast.
public struct LightPuck: View {
    private let symbol: String
    private let colour: RGB?
    private let level: Double?
    private let unavailable: Bool
    private let size: CGFloat

    @Environment(\.colorScheme) private var scheme

    /// - Parameters:
    ///   - colour: the lamp's colour, `nil` when off.
    ///   - level: 0–1 brightness when on (unknown counts as full).
    public init(symbol: String, colour: RGB?, level: Double?, unavailable: Bool = false, size: CGFloat = 52) {
        self.symbol = symbol
        self.colour = colour
        self.level = level
        self.unavailable = unavailable
        self.size = size
    }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        ZStack {
            if unavailable {
                Circle().fill(palette.raised.color)
                Circle().strokeBorder(palette.bad.color(opacity: 0.7), style: StrokeStyle(lineWidth: 1.5, dash: [3, 3]))
                Image(systemName: symbol).lugnIcon(size * 0.4).foregroundStyle(palette.ink3.color)
            } else if let colour {
                let level = min(max(level ?? 1, 0), 1)
                // Low levels mix toward the surface, so 5 % reads dimmer than 80 %.
                let lit = colour.over(palette.raised2, alpha: 0.78 + 0.22 * level)
                Circle()
                    .fill(RadialGradient(colors: [lit.mix(RGB(0xFFFFFF), 0.18 * level).color, lit.color], center: .init(x: 0.4, y: 0.35), startRadius: 0, endRadius: size * 0.7))
                    .shadow(color: colour.color(opacity: scheme == .dark ? 0.45 * level : 0.30 * level), radius: size * 0.22)
                Image(systemName: symbol).lugnIcon(size * 0.4)
                    .foregroundStyle(lit.luminance > 0.30 ? RGB(0x1A1208).color : RGB(0xFFFFFF).color)
            } else {
                Circle().fill(palette.raised2.color)
                Circle().strokeBorder(palette.lineBase.color(opacity: palette.lineStrongAlpha), lineWidth: 1)
                Image(systemName: symbol).lugnIcon(size * 0.4).foregroundStyle(palette.ink2.color)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: Power button

/// A lamp's power on its page: a large disc that is the lamp's light when
/// on (its colour, a glow that grows with the level) and an empty ring when
/// off. The same anatomy as `LightPuck`, so the page reads as the tile, big.
public struct PowerButton: View {
    private let on: Bool
    private let colour: RGB
    private let level: Double
    private let unavailable: Bool
    private let size: CGFloat
    private let action: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    /// - Parameters:
    ///   - colour: the lamp's light colour.
    ///   - level: 0–1 when on.
    public init(on: Bool, colour: RGB, level: Double, unavailable: Bool = false, size: CGFloat = 96, action: @escaping () -> Void) {
        self.on = on
        self.colour = colour
        self.level = level
        self.unavailable = unavailable
        self.size = size
        self.action = action
    }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        let level = min(max(level, 0), 1)
        // A dim lamp still glows a little, so on never looks like off.
        let glow = 0.35 + 0.65 * level
        Button(action: action) {
            ZStack {
                if on, !unavailable {
                    if !reduceTransparency {
                        Circle()
                            .fill(colour.color(opacity: (scheme == .dark ? 0.30 : 0.22) * glow))
                            .frame(width: size * 1.5, height: size * 1.5)
                            .blur(radius: size * 0.2)
                    }
                    let lit = colour.over(palette.raised2, alpha: 0.82 + 0.18 * level)
                    Circle()
                        .fill(RadialGradient(colors: [lit.mix(RGB(0xFFFFFF), 0.22 * glow).color, lit.color], center: .init(x: 0.4, y: 0.32), startRadius: 0, endRadius: size * 0.72))
                        .shadow(color: colour.color(opacity: (scheme == .dark ? 0.55 : 0.35) * glow), radius: size * 0.18)
                    Image(systemName: "power").lugnIcon(size * 0.32, weight: .semibold)
                        .foregroundStyle(lit.luminance > 0.30 ? RGB(0x1A1208).color : RGB(0xFFFFFF).color)
                } else {
                    Circle().fill(palette.raised2.color)
                    Circle().strokeBorder(unavailable ? palette.bad.color(opacity: 0.7) : palette.lineBase.color(opacity: palette.lineStrongAlpha), style: StrokeStyle(lineWidth: 1.5, dash: unavailable ? [4, 4] : []))
                    Image(systemName: "power").lugnIcon(size * 0.32, weight: .semibold)
                        .foregroundStyle((unavailable ? palette.ink3 : palette.ink2).color)
                }
            }
            .frame(width: size, height: size)
            .contentShape(.circle)
            .animation(LugnMotion.reglage, value: on)
        }
        .buttonStyle(PressScaleButtonStyle())
        // Room for the glow, so it never lies over the text around it.
        .padding(size * 0.18)
        .disabled(unavailable)
        .accessibilityLabel(Text("Ström"))
        .accessibilityValue(on ? Text("på") : Text("av"))
        .accessibilityAddTraits(.isToggle)
    }
}

// MARK: Glyph disc

/// A device's icon in a disc: the glyph in the room's colour on a faint wash
/// of it when the device is active, grey otherwise. Only light (a lamp's
/// puck, a lit scene) gets a full fill, so a filled disc always means "this
/// is shining".
public struct GlyphDisc: View {
    private let symbol: String
    private let tint: RGB?
    private let size: CGFloat

    @Environment(\.colorScheme) private var scheme

    /// - Parameter tint: the active colour, `nil` for an idle device.
    public init(symbol: String, tint: RGB? = nil, size: CGFloat = 40) {
        self.symbol = symbol
        self.tint = tint
        self.size = size
    }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        ZStack {
            if let tint {
                Circle().fill(tint.color(opacity: scheme == .dark ? 0.18 : 0.16))
                Circle().strokeBorder(tint.color(opacity: 0.28), lineWidth: 1)
                Image(systemName: symbol).lugnIcon(size * 0.42).foregroundStyle(tint.color)
            } else {
                Circle().fill(palette.ink.color(opacity: scheme == .dark ? 0.08 : 0.06))
                Image(systemName: symbol).lugnIcon(size * 0.42).foregroundStyle(palette.ink2.color)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: Device tile

/// One device in Enheter: icon, name and its one value on one row, so a
/// whole room fits a screen. An optional badge (trailing) marks what needs
/// a look: changed by hand, not answering.
public struct DeviceTile<Glyph: View>: View {
    private let name: Text
    private let value: Text
    private let valueColour: Color?
    private let badge: String?
    private let badgeColour: Color?
    private let icon: Glyph

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicType

    public init(name: Text, value: Text, valueColour: Color? = nil, badge: String? = nil, badgeColour: Color? = nil, @ViewBuilder icon: () -> Glyph) {
        self.name = name
        self.value = value
        self.valueColour = valueColour
        self.badge = badge
        self.badgeColour = badgeColour
        self.icon = icon()
    }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        HStack(spacing: DeviceTileMetrics.spacing) {
            icon
            VStack(alignment: .leading, spacing: 1) {
                name
                    .lugnStyle(.rowTitle)
                    .foregroundStyle(palette.ink.color)
                    // Two columns: a long name shrinks a little. One column
                    // (accessibility sizes): it has the row and may wrap.
                    .lineLimit(dynamicType.isAccessibilitySize ? 2 : 1)
                    .minimumScaleFactor(dynamicType.isAccessibilitySize ? 1 : 0.8)
                // The badge rides with the value, so it never takes the
                // name's width.
                HStack(spacing: 5) {
                    value
                        .lugnStyle(.status)
                        .foregroundStyle(valueColour ?? palette.ink2.color)
                        .lineLimit(1)
                        .contentTransition(.numericText())
                    if let badge {
                        Image(systemName: badge).lugnIcon(Icon.small - 3)
                            .foregroundStyle(badgeColour ?? palette.ink2.color)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.leading, DeviceTileMetrics.leading)
        .padding(.trailing, DeviceTileMetrics.trailing)
        .frame(maxWidth: .infinity, minHeight: DeviceTileMetrics.height, alignment: .leading)
        .lugnSurface(Radius.row)
    }
}

// MARK: Lamp tile

/// A lamp in Enheter: a `DeviceTile` with three gestures. The puck is a
/// power button; a sideways drag on the name sets the brightness live (the
/// tile fills like a level bar and says the %); a tap opens the lamp's page.
///
/// The drag follows `curve`, so its far left is the floor (1 %), never off.
/// It claims only mostly horizontal travel past 10 pt, so the list scrolls
/// as usual, and sends at most every 120 ms plus once on release.
public struct LampTile: View {
    private let name: Text
    private let value: Text
    private let valueColour: Color?
    private let badge: String?
    private let symbol: String
    private let colour: RGB
    private let level: Double
    private let unavailable: Bool
    private let curve: BrightnessCurve
    private let onToggle: () -> Void
    private let onOpen: () -> Void
    private let onChange: (Int, Bool) -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var driver = FaderDriver()
    @State private var start: Double?
    @State private var horizontal: Bool?
    @State private var lastSent: Int?
    @State private var width: CGFloat = 160
    @State private var toggles = 0

    /// - Parameters:
    ///   - colour: the lamp's light colour (also the drag fill).
    ///   - level: the intended level 0–100, 0 when off.
    ///   - onChange: the level in percent and whether it is the final one.
    public init(name: Text, value: Text, valueColour: Color? = nil, badge: String? = nil, symbol: String, colour: RGB, level: Double, unavailable: Bool = false, curve: BrightnessCurve = .lamp, onToggle: @escaping () -> Void, onOpen: @escaping () -> Void, onChange: @escaping (Int, Bool) -> Void) {
        self.name = name
        self.value = value
        self.valueColour = valueColour
        self.badge = badge
        self.symbol = symbol
        self.colour = colour
        self.level = level
        self.unavailable = unavailable
        self.curve = curve
        self.onToggle = onToggle
        self.onOpen = onOpen
        self.onChange = onChange
    }

    /// The level on screen: the finger's while dragging.
    private var shown: Double { driver.draft.map { Double(curve.percent(at: $0 / 100)) } ?? level }
    private var lit: Bool { shown >= 0.5 }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        let shape = RoundedRectangle(cornerRadius: Radius.row, style: .continuous)
        let filling = driver.draft != nil
        HStack(spacing: DeviceTileMetrics.spacing) {
            Button {
                toggles += 1
                onToggle()
            } label: {
                LightPuck(symbol: symbol, colour: lit ? colour : nil, level: shown / 100, unavailable: unavailable, size: DeviceTileMetrics.glyph)
                    .frame(width: 44, height: 44)
                    .contentShape(.circle)
            }
            .buttonStyle(PressScaleButtonStyle())
            .disabled(unavailable)
            .accessibilityLabel(lit ? Text("Släck \(name)") : Text("Tänd \(name)"))
            VStack(alignment: .leading, spacing: 1) {
                name
                    .lugnStyle(.rowTitle)
                    .foregroundStyle(palette.ink.color)
                    .lineLimit(dynamicType.isAccessibilitySize ? 2 : 1)
                    .minimumScaleFactor(dynamicType.isAccessibilitySize ? 1 : 0.8)
                (filling ? Text("\(Int(shown)) %") : value)
                    .lugnStyle(.status)
                    .foregroundStyle(filling ? palette.ink.color : (valueColour ?? palette.ink2.color))
                    .lineLimit(1)
                    .contentTransition(.numericText())
            }
            Spacer(minLength: 0)
            if let badge {
                Image(systemName: badge).lugnIcon(Icon.small)
                    .foregroundStyle(palette.ink2.color)
            }
        }
        // The puck's 44 pt hit area sits 2 pt inside the glyph column.
        .padding(.leading, DeviceTileMetrics.leading - 2)
        .padding(.trailing, DeviceTileMetrics.trailing)
        .frame(maxWidth: .infinity, minHeight: DeviceTileMetrics.height, alignment: .leading)
        .background {
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    palette.raised.color
                    if filling {
                        Rectangle()
                            .fill(colour.over(palette.raised, alpha: scheme == .dark ? 0.40 : 0.34).color)
                            .frame(width: proxy.size.width * min(max(driver.draft ?? 0, 0), 100) / 100)
                            .transition(.opacity)
                    }
                }
            }
        }
        .clipShape(shape)
        .overlay { shape.strokeBorder(.surfaceEdge, lineWidth: 1) }
        .contentShape(shape)
        .onTapGesture(perform: onOpen)
        .haptic(.transport, trigger: toggles)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .simultaneousGesture(drag, including: unavailable ? .subviews : .all)
        .onChange(of: level) { _, new in driver.reported(curve.position(of: new) * 100, tolerance: 1.5) }
        // One element: activate opens the page, swipe up/down sets the
        // brightness, the actions rotor has on/off.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(filling ? Text("\(Int(shown)) %") : value)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(.default, onOpen)
        .accessibilityAction(named: lit ? Text("Släck") : Text("Tänd"), onToggle)
        .accessibilityAdjustableAction { direction in
            guard !unavailable else { return }
            onChange(curve.adjusted(lit ? shown : 0, up: direction == .increment), true)
        }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .local)
            .onChanged { gesture in
                if horizontal == nil {
                    // Mostly sideways, or the list keeps the touch.
                    horizontal = abs(gesture.translation.width) > abs(gesture.translation.height) * 1.4
                }
                guard horizontal == true else { return }
                let time = gesture.time.timeIntervalSinceReferenceDate
                if start == nil {
                    // From off, the drag starts at the floor.
                    let from = lit ? curve.position(of: shown) * 100 : 0
                    start = from
                    lastSent = nil
                    driver.begin(spec: .lampCurve, current: from, raw: from, time: time)
                }
                let raw = (start ?? 0) + Double(gesture.translation.width / max(width, 1)) * 100
                if let position = driver.drag(raw: raw, time: time, overshoot: 0, quantum: 0.1) { send(position, final: false) }
            }
            .onEnded { _ in
                defer {
                    start = nil
                    horizontal = nil
                }
                guard horizontal == true else { return }
                _ = driver.end(quantum: 0.1, animation: LugnMotion.reglage)
                if let draft = driver.draft { send(draft, final: true) }
            }
    }

    private func send(_ position: Double, final: Bool) {
        let percent = curve.percent(at: position / 100)
        // A curve maps several positions to one percent: send each once.
        // The release always goes out, so the receiver knows the drag ended.
        guard percent != lastSent || final else { return }
        lastSent = percent
        onChange(percent, final)
    }
}

/// One rhythm for every one-row device tile (Enheter, Lägen, Lugn): the
/// glyph column, the gaps and the height are the same in each.
public enum DeviceTileMetrics {
    public static let height: CGFloat = 64
    /// Glyph disc or lamp puck.
    public static let glyph: CGFloat = 40
    public static let spacing: CGFloat = 12
    public static let leading: CGFloat = 12
    public static let trailing: CGFloat = 14
}

/// Press feedback for tiles and rows: a small, quick scale.
public struct PressScaleButtonStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(configuration.isPressed ? LugnMotion.tryckNed : LugnMotion.tryckUpp, value: configuration.isPressed)
    }
}

// MARK: Section title

/// A section heading in a list of devices: sentence case, no eyebrow.
public struct SectionTitle: View {
    private let title: Text

    public init(_ title: Text) { self.title = title }

    public var body: some View {
        title
            .lugnStyle(.section)
            .foregroundStyle(LugnColor.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: Plain group

/// A plain-filled group for sheet content: rows separated by hairlines.
public struct PlainGroup<Content: View>: View {
    private let content: Content

    public init(@ViewBuilder content: () -> Content) { self.content = content() }

    public var body: some View {
        VStack(spacing: 0) {
            Group(subviews: content) { subviews in
                ForEach(Array(subviews.enumerated()), id: \.offset) { index, subview in
                    if index > 0 {
                        Rectangle().fill(LugnColor.line).frame(height: 1).padding(.leading, Space.x2)
                    }
                    subview
                }
            }
        }
        .lugnSurface(Radius.row)
    }
}

/// One row in a `PlainGroup`: icon, name, value.
public struct InfoRow: View {
    private let symbol: String
    private let name: Text
    private let value: Text?
    private let valueColour: Color?

    public init(_ symbol: String, _ name: Text, value: Text? = nil, valueColour: Color? = nil) {
        self.symbol = symbol
        self.name = name
        self.value = value
        self.valueColour = valueColour
    }

    public var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).lugnIcon(Icon.small)
                .foregroundStyle(LugnColor.ink2)
                .frame(width: 24)
            name.lugnStyle(.text).foregroundStyle(LugnColor.ink)
            Spacer(minLength: Space.x1)
            if let value {
                value.lugnStyle(.value).foregroundStyle(valueColour ?? LugnColor.ink2)
                    .multilineTextAlignment(.trailing)
            }
        }
        .padding(.horizontal, Space.x2)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
    }
}
