import SwiftUI

/// What a vertical fader's track shows.
public enum FaderTrack: Equatable, Sendable {
    /// A fill from the bottom in the light's colour (brightness).
    case level(RGB)
    /// A gradient track with a bar thumb (warmth, colour). Bottom to top.
    case gradient([RGB])
}

/// Shared drag handling: the engine, haptics, throttle and the optimistic
/// value that stays until the room reports it (or 3 s pass).
@MainActor
@Observable
final class FaderDriver {
    var draft: Double?
    var overshoot: CGFloat = 0
    var dragging = false
    @ObservationIgnored var engine: FaderEngine?
    @ObservationIgnored var throttle = SendThrottle()
    @ObservationIgnored var releaseTask: Task<Void, Never>?
    #if canImport(UIKit)
    @ObservationIgnored let haptics = HapticPlayer()
    #endif

    func begin(spec: FaderSpec, current: Double, raw: Double, time: TimeInterval) {
        releaseTask?.cancel()
        var engine = FaderEngine(spec: spec, value: current)
        engine.begin(raw: raw, at: time)
        self.engine = engine
        dragging = true
        #if canImport(UIKit)
        haptics.prepare()
        #endif
    }

    /// Returns a value to send now, if the throttle allows.
    func drag(raw: Double, time: TimeInterval, overshoot: CGFloat, quantum: Double) -> Double? {
        guard var engine else { return nil }
        let event = engine.drag(raw: raw, at: time)
        self.engine = engine
        #if canImport(UIKit)
        if let event { haptics.play(event) }
        #endif
        let value = (engine.value / quantum).rounded() * quantum
        draft = value
        self.overshoot = overshoot
        return throttle.shouldSend(value, at: time) ? value : nil
    }

    /// Returns the final value to send, if it did not already go out.
    func end(quantum: Double, animation: Animation) -> Double? {
        guard var engine else { return nil }
        let settled = (engine.end() / quantum).rounded() * quantum
        self.engine = nil
        withAnimation(animation) {
            draft = settled
            overshoot = 0
            dragging = false
        }
        // Keep the finger's value a moment, until the room catches up.
        releaseTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.3)) { self?.draft = nil }
        }
        return throttle.shouldSendFinal(settled) ? settled : nil
    }

    /// The room reported a value: drop the optimistic one once they agree.
    func reported(_ value: Double, tolerance: Double) {
        guard !dragging, let draft, abs(draft - value) <= tolerance else { return }
        releaseTask?.cancel()
        self.draft = nil
    }
}

/// A vertical fader: brightness (fill), warmth and colour (gradient + bar).
/// Follows the finger 1:1, never animates during a drag, rubber-bands past
/// the ends, and sends at most every 120 ms plus once on release.
public struct VerticalFader: View {
    private let value: Double
    private let reported: Double?
    private let spec: FaderSpec
    private let track: FaderTrack
    private let active: Bool
    private let quantum: Double
    private let label: Text
    private let spokenValue: (Double) -> Text
    private let onChange: (Double, Bool) -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @State private var driver = FaderDriver()

    /// - Parameters:
    ///   - value: the intended value (optimistic, in spec units).
    ///   - reported: what the room reports; marked on the edge when it differs.
    ///   - active: gradient faders: the inactive one of warmth/colour dims.
    ///   - quantum: the value's resolution (1 %, 50 K, 0.005 hue).
    ///   - onChange: `(value, isFinal)`.
    public init(value: Double, reported: Double? = nil, spec: FaderSpec, track: FaderTrack, active: Bool = true, quantum: Double = 1, label: Text, spokenValue: @escaping (Double) -> Text, onChange: @escaping (Double, Bool) -> Void) {
        self.value = value
        self.reported = reported
        self.spec = spec
        self.track = track
        self.active = active
        self.quantum = quantum
        self.label = label
        self.spokenValue = spokenValue
        self.onChange = onChange
    }

    /// The value on screen: the finger's while dragging.
    public var shown: Double { driver.draft ?? value }

    private var fraction: Double { (min(max(shown, spec.range.lowerBound), spec.range.upperBound) - spec.range.lowerBound) / spec.span }

    public var body: some View {
        GeometryReader { proxy in
            let h = proxy.size.height
            let stretch = FaderEngine.rubberBand(driver.overshoot, dimension: h)
            trackView(width: proxy.size.width, height: h)
                .scaleEffect(x: 1, y: 1 + abs(stretch) / h, anchor: stretch < 0 ? .bottom : .top)
                .contentShape(Rectangle())
                .gesture(drag(height: h))
        }
        .opacity(active ? 1 : 0.38)
        .onChange(of: value) { _, new in driver.reported(new, tolerance: quantum * 1.5) }
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(spokenValue(shown))
        .accessibilityAdjustableAction { direction in
            let step = spec.span / 20
            let next = min(max(shown + (direction == .increment ? step : -step), spec.range.lowerBound), spec.range.upperBound)
            onChange((next / quantum).rounded() * quantum, true)
        }
    }

    private func drag(height h: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { gesture in
                let y = gesture.location.y
                let raw = spec.range.lowerBound + Double(1 - y / h) * spec.span
                let over: CGFloat = y < 0 ? -y : (y > h ? -(y - h) : 0)
                let time = gesture.time.timeIntervalSinceReferenceDate
                if driver.engine == nil { driver.begin(spec: spec, current: shown, raw: raw, time: time) }
                if let send = driver.drag(raw: raw, time: time, overshoot: -over, quantum: quantum) { onChange(send, false) }
            }
            .onEnded { _ in
                if let send = driver.end(quantum: quantum, animation: LugnMotion.reglage) { onChange(send, true) }
            }
    }

    @ViewBuilder
    private func trackView(width: CGFloat, height: CGFloat) -> some View {
        let palette = LugnPalette.for(scheme)
        let shape = RoundedRectangle(cornerRadius: Radius.tile, style: .continuous)
        let lineAlpha = contrast == .increased ? palette.lineStrongAlpha : palette.lineAlpha
        switch track {
        case let .level(colour):
            ZStack(alignment: .bottom) {
                shape.fill(palette.raised3.color)
                Rectangle()
                    .fill(colour.color)
                    .frame(height: height * fraction)
                // Grip: sits 12 pt under the fill's top edge, fades out below 8 %.
                Capsule()
                    .fill(Color.black.opacity(0.28))
                    .frame(width: 32, height: 4)
                    .offset(y: -(height * fraction - 12))
                    .opacity(min(1, max(0, (fraction - 0.08) * 20)))
                if let reported, abs(reported - shown) > spec.span * 0.02 {
                    let rf = (min(max(reported, spec.range.lowerBound), spec.range.upperBound) - spec.range.lowerBound) / spec.span
                    Capsule()
                        .fill(palette.ink.color(opacity: 0.55))
                        .frame(width: 12, height: 2)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(.trailing, 8)
                        .offset(y: -(height * rf - 1))
                }
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(palette.lineBase.color(opacity: lineAlpha), lineWidth: 1) }
        case let .gradient(stops):
            ZStack(alignment: .bottom) {
                shape.fill(LinearGradient(colors: stops.map(\.color), startPoint: .bottom, endPoint: .top))
                // Bar thumb, inset 8 pt.
                let travel = height - 16 - 12
                Capsule()
                    .fill(active ? Color.white : Color.clear)
                    .overlay { Capsule().strokeBorder(Color.black.opacity(active ? 0.5 : 0.55), lineWidth: 1.5) }
                    .frame(height: 12)
                    .padding(.horizontal, 8)
                    .offset(y: -(8 + travel * fraction))
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(palette.lineBase.color(opacity: lineAlpha), lineWidth: 1) }
        }
    }
}

/// The 21-tick scale beside the brightness fader: short every 5 %, longer
/// every 25 %, longest and in `ink` on the detent the value sits on.
public struct FaderScale: View {
    let fraction: Double
    @Environment(\.colorScheme) private var scheme

    public init(fraction: Double) { self.fraction = fraction }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        GeometryReader { proxy in
            ForEach(0..<21, id: \.self) { i in
                let major = i % 5 == 0
                let at = major && abs(Double(i) / 20 - fraction) < 0.005
                Capsule()
                    .fill(at ? palette.ink.color : (major ? palette.ink2.color : palette.ink3.color))
                    .frame(width: at ? 16 : (major ? 12 : 6), height: at ? 2 : 1.5)
                    .position(x: proxy.size.width - (at ? 8 : (major ? 6 : 3)), y: proxy.size.height * (1 - Double(i) / 20))
            }
        }
        .frame(width: 16)
        .accessibilityHidden(true)
    }
}

/// A row that is its own dimmer: tap toggles, a sideways drag dims. It only
/// claims the drag after 8 pt of mostly horizontal travel, so lists scroll.
public struct DimmerRow<Leading: View>: View {
    private let value: Double
    private let colour: RGB
    private let enabled: Bool
    private let valueText: Text
    private let label: Text
    private let spokenValue: (Double) -> Text
    private let leading: Leading
    private let onToggle: () -> Void
    private let onChange: (Double, Bool) -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var driver = FaderDriver()
    @State private var start: Double?
    @State private var horizontal: Bool?

    public init(value: Double, colour: RGB, enabled: Bool = true, valueText: Text, label: Text, spokenValue: @escaping (Double) -> Text, onToggle: @escaping () -> Void, onChange: @escaping (Double, Bool) -> Void, @ViewBuilder leading: () -> Leading) {
        self.value = value
        self.colour = colour
        self.enabled = enabled
        self.valueText = valueText
        self.label = label
        self.spokenValue = spokenValue
        self.leading = leading()
        self.onToggle = onToggle
        self.onChange = onChange
    }

    private var shown: Double { driver.draft ?? value }

    public var body: some View {
        let palette = LugnPalette.for(scheme)
        let shape = RoundedRectangle(cornerRadius: Radius.small, style: .continuous)
        GeometryReader { proxy in
            let w = proxy.size.width
            ZStack(alignment: .leading) {
                shape.fill(palette.raised.color)
                if shown > 0, enabled {
                    Rectangle()
                        .fill(colour.over(palette.raised, alpha: 0.30).color)
                        .frame(width: w * shown / 100)
                        .overlay(alignment: .trailing) { Rectangle().fill(colour.color).frame(width: 2) }
                }
                HStack(spacing: Space.x1) {
                    leading
                    Spacer(minLength: Space.x1)
                    valueText
                        .lugnStyle(.value)
                        .foregroundStyle(shown > 0 && enabled ? palette.ink.color : palette.ink3.color)
                        .contentTransition(.numericText())
                }
                .padding(.horizontal, Space.x2)
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(palette.lineBase.color(opacity: palette.lineAlpha), lineWidth: 1) }
            .contentShape(shape)
            .onTapGesture { if enabled { onToggle() } }
            .simultaneousGesture(drag(width: w), including: enabled ? .all : .none)
        }
        .frame(height: 56)
        .onChange(of: value) { _, new in driver.reported(new, tolerance: 1.5) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label)
        .accessibilityValue(spokenValue(shown))
        .accessibilityAddTraits(.isButton)
        .accessibilityAdjustableAction { direction in
            guard enabled else { return }
            onChange(min(100, max(0, shown + (direction == .increment ? 5 : -5))), true)
        }
    }

    private func drag(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 8, coordinateSpace: .local)
            .onChanged { gesture in
                if horizontal == nil { horizontal = abs(gesture.translation.width) > abs(gesture.translation.height) }
                guard horizontal == true else { return }
                let time = gesture.time.timeIntervalSinceReferenceDate
                if start == nil {
                    start = shown
                    driver.begin(spec: .lampRow, current: shown, raw: shown, time: time)
                }
                let raw = (start ?? 0) + Double(gesture.translation.width / width) * 100
                if let send = driver.drag(raw: raw, time: time, overshoot: 0, quantum: 1) { onChange(send, false) }
            }
            .onEnded { _ in
                defer {
                    start = nil
                    horizontal = nil
                }
                guard horizontal == true else { return }
                if let send = driver.end(quantum: 1, animation: LugnMotion.reglage) { onChange(send, true) }
            }
    }
}
