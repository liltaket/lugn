import SwiftUI

/// Where a scene tile is in its life (DESIGN.md section 11, "Commands").
public enum TilePhase: Equatable, Sendable {
    case idle
    /// 0 to 0.26 s after touch-up.
    case sending
    /// Accepted (or 0.26 s passed), lamps not matching yet.
    case waiting
    /// 2.5 s without confirmation. Still lit; still in flight.
    case slow
    case confirmed
    case failed
    /// Offline or stale data: outline only. The room may not be like this.
    case stale

    public var isLit: Bool {
        switch self {
        case .sending, .waiting, .slow, .confirmed: true
        case .idle, .failed, .stale: false
        }
    }

    /// The runner moves only while a reply is due (up to 2.5 s); a slow
    /// command shows the still hourglass instead of looping.
    var showsRunner: Bool { self == .waiting }
}

/// A scene button: icon and name. Its state is shape, never words: the fill
/// spreads from the fingertip, a check marks confirmation, an outline means
/// "last known", a glyph marks slow, failed or refused.
///
/// Tap does the scene; holding 0.38 s opens the hold sheet instead.
public struct SceneTile: View {
    /// How a tile shows its light.
    public enum Style: Equatable, Sendable {
        /// The scene's own fill spreads from the fingertip.
        case fill
        /// A hero card on a sky (Hem's Dynamisk): the phase's sky, quiet
        /// while off; lit, the scene's light rises from its horizon, from
        /// the fingertip. White ink in both.
        case sky(SkyPhase)
    }

    private let name: String
    private let initial: String?
    private let look: SceneLook
    private let isAllOff: Bool
    private let phase: TilePhase
    private let refusals: Int
    private let compact: Bool
    private let detail: Text?
    private let accessibilityState: Text
    private let adjustLabel: Text
    private let style: Style
    private let onTap: () -> Void
    private let onHold: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var origin = UnitPoint.center
    @State private var size = CGSize(width: 180, height: 96)
    @State private var pressed = false
    @State private var held = false
    @State private var presses = 0
    @State private var holds = 0
    @State private var refusedVisible = false
    /// "Väntar": the runner appears 0.26 s into sending.
    @State private var sendingLong = false

    /// - Parameters:
    ///   - initial: set for user scenes without a pictogram; they show a drop of
    ///     their light in the icon circle.
    ///   - refusals: increment when a tap was refused (offline): the tile
    ///     pushes back and shows the offline glyph for 2 s.
    ///   - compact: one row (icon, name) instead of the tall tile: a whole
    ///     room's scenes on one screen. State glyphs take the icon's place.
    ///   - detail: a short line under the name, for the one large tile that
    ///     leads a screen (Hem's Dynamisk). The tile grows to carry it.
    ///   - accessibilityState: the phase in words, for VoiceOver.
    ///   - style: `.sky` for the hero card that leads Hem.
    public init(name: String, initial: String? = nil, look: SceneLook, isAllOff: Bool, phase: TilePhase, refusals: Int = 0, compact: Bool = false, detail: Text? = nil, accessibilityState: Text, adjustLabel: Text, style: Style = .fill, onTap: @escaping () -> Void, onHold: @escaping () -> Void) {
        self.name = name
        self.initial = initial
        self.look = look
        self.isAllOff = isAllOff
        self.phase = phase
        self.refusals = refusals
        self.compact = compact
        self.detail = detail
        self.accessibilityState = accessibilityState
        self.adjustLabel = adjustLabel
        self.style = style
        self.onTap = onTap
        self.onHold = onHold
    }

    private var palette: LugnPalette { .for(scheme) }
    private var lit: Bool { phase.isLit }
    private var skyPhase: SkyPhase? {
        if case let .sky(phase) = style, !compact { return phase }
        return nil
    }
    private var fills: Bool { skyPhase != nil || (look.fills && !isAllOff) }
    private var litInk: RGB { skyPhase != nil ? RGB(0xFFFFFF) : (fills ? look.litInk : palette.ink) }
    /// The name's ink: white on a sky, else lit ink or plain ink.
    private var nameInk: Color { skyPhase != nil ? .white : (lit ? litInk.color : palette.ink.color) }
    private var radius: CGFloat { skyPhase != nil ? Radius.hero : (compact ? Radius.row : Radius.tile) }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: radius, style: .continuous) }

    public var body: some View {
        layout
        .background { background }
        .overlay { stroke }
        .overlay(alignment: .bottom) { runner }
        .clipShape(shape)
        .contentShape(shape)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
        .scaleEffect(pressed ? LugnMotion.pressScale : 1)
        .keyframeAnimator(initialValue: 1.0, trigger: refusals) { view, scale in
            view.scaleEffect(scale)
        } keyframes: { _ in
            KeyframeTrack {
                CubicKeyframe(0.97, duration: 0.13)
                CubicKeyframe(1.012, duration: 0.13)
                SpringKeyframe(1, duration: 0.16)
            }
        }
        .onTapGesture(coordinateSpace: .local) { location in
            guard !held else { return }
            origin = UnitPoint(x: location.x / max(size.width, 1), y: location.y / max(size.height, 1))
            onTap()
        }
        .onLongPressGesture(minimumDuration: 0.38, maximumDistance: 10) {
            held = true
            holds += 1
            withAnimation(LugnMotion.tryckUpp(reduced: reduceMotion)) { pressed = false }
            onHold()
        } onPressingChanged: { pressing in
            if pressing {
                held = false
                presses += 1
                withAnimation(LugnMotion.tryckNed) { pressed = true }
            } else {
                withAnimation(LugnMotion.tryckUpp(reduced: reduceMotion)) { pressed = false }
            }
        }
        .haptic(.tileDown, trigger: presses)
        .haptic(.holdOpened, trigger: holds)
        .haptic(.refused, trigger: refusals)
        .task(id: phase) {
            sendingLong = false
            guard phase == .sending else { return }
            try? await Task.sleep(for: LugnMotion.waitingAfter)
            if !Task.isCancelled { withAnimation(.easeOut(duration: 0.2)) { sendingLong = true } }
        }
        .onChange(of: refusals) {
            refusedVisible = true
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                refusedVisible = false
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: name))
        .accessibilityValue(accessibilityState)
        .accessibilityAddTraits(phase == .confirmed ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { onTap() }
        .accessibilityAction(named: adjustLabel) { onHold() }
    }

    // MARK: Parts

    @ViewBuilder private var layout: some View {
        if compact {
            HStack(spacing: 10) {
                icon
                Text(verbatim: name)
                    .lugnStyle(.name)
                    .foregroundStyle(nameInk)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 9)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        } else if skyPhase != nil {
            // A hero card: the words in the dark top of the sky, the light
            // rising below them, the glyph where the light is.
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        // No scale factor: it clips Newsreader's overhang.
                        Text(verbatim: name)
                            .lugnStyle(.titleVoice)
                            .foregroundStyle(nameInk)
                            .lineLimit(2)
                            .padding(.trailing, 3)
                        if let detail {
                            detail
                                .lugnStyle(.value)
                                .foregroundStyle(Color.white.opacity(0.8))
                                .lineLimit(2)
                                .contentTransition(.opacity)
                        }
                    }
                    Spacer(minLength: Space.x1)
                    stateGlyph
                }
                Spacer(minLength: Space.x3)
                icon
            }
            .padding(Space.gutter)
            .frame(maxWidth: .infinity, minHeight: dynamicType.isAccessibilitySize ? 240 : 184, alignment: .topLeading)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top) {
                    icon
                    Spacer(minLength: Space.x1)
                    stateGlyph
                }
                Spacer(minLength: Space.x2)
                Text(verbatim: name)
                    .lugnStyle(detail == nil ? .name : .titleVoice)
                    .foregroundStyle(nameInk)
                    .lineLimit(2)
                    .minimumScaleFactor(0.9)
                if let detail {
                    detail
                        .lugnStyle(.value)
                        .foregroundStyle(lit ? litInk.color(opacity: 0.78) : palette.ink2.color)
                        .lineLimit(2)
                        .padding(.top, 2)
                }
            }
            .padding(Space.x2)
            .frame(maxWidth: .infinity, minHeight: detail == nil ? 104 : 152, alignment: .topLeading)
        }
    }

    /// The glyph that replaces a compact tile's icon while something is up.
    private var compactState: (symbol: String, colour: Color)? {
        if refusedVisible { return ("wifi.slash", palette.warn.color) }
        switch phase {
        case .slow: return ("hourglass", litInk.color(opacity: 0.86))
        case .failed: return ("exclamationmark", palette.bad.color)
        default: return nil
        }
    }

    private var icon: some View {
        let ember = look.ember(scheme)
        let onSky = skyPhase != nil
        let glyphColour: Color = onSky ? .white : (lit ? litInk.color : (isAllOff ? palette.ink2.color : ember.color))
        let circle: Color = onSky
            ? Color.white.opacity(lit ? 0.18 : 0.10)
            : lit
            ? (fills ? Color.black.opacity(0.10) : palette.ink.color(opacity: 0.12))
            : (isAllOff ? palette.ink.color(opacity: 0.08) : ember.color(opacity: 0.15))
        return ZStack {
            Circle().fill(circle)
            if compact, let state = compactState {
                Image(systemName: state.symbol).lugnIcon(Icon.small, weight: .semibold)
                    .foregroundStyle(state.colour)
                    .transition(.opacity)
            } else if let pictogram = look.pictogram {
                Image(systemName: pictogram.symbol).lugnIcon(compact ? 17 : Icon.regular)
                    .symbolVariant(onSky && lit ? .fill : .none)
            } else if initial != nil {
                // A scene the Hubs have no icon for: a drop of its own light,
                // never a letter.
                Circle().frame(width: compact ? 10 : 12, height: compact ? 10 : 12)
            }
        }
        .foregroundStyle(glyphColour)
        .overlay { if onSky { Circle().strokeBorder(Color.white.opacity(0.14), lineWidth: 1) } }
        .frame(width: compact ? 34 : (onSky ? 44 : 40), height: compact ? 34 : (onSky ? 44 : 40))
        .animation(.easeOut(duration: 0.25), value: lit)
        .animation(.easeOut(duration: 0.2), value: compactState?.symbol)
    }

    @ViewBuilder
    private var stateGlyph: some View {
        Group {
            if refusedVisible {
                Image(systemName: "wifi.slash").lugnIcon(Icon.small).foregroundStyle(palette.warn.color)
            } else {
                switch phase {
                case .confirmed:
                    Image(systemName: "checkmark").lugnIcon(Icon.small, weight: .semibold)
                        .foregroundStyle(litInk.color)
                        .transition(.symbolEffect(.drawOn).combined(with: .opacity))
                case .slow:
                    Image(systemName: "hourglass").lugnIcon(Icon.small).foregroundStyle(litInk.color(opacity: 0.86))
                        .transition(.opacity)
                case .failed:
                    Image(systemName: "exclamationmark").lugnIcon(Icon.small, weight: .semibold).foregroundStyle(palette.bad.color)
                        .transition(.opacity)
                default:
                    EmptyView()
                }
            }
        }
        .frame(width: 24, height: 24)
        .animation(LugnMotion.bock, value: phase)
        .animation(.easeOut(duration: 0.2), value: refusedVisible)
    }

    @ViewBuilder private var background: some View {
        if let skyPhase {
            ZStack {
                SkyCardBackground(phase: skyPhase, pools: look.pools, lit: false)
                SkyCardBackground(phase: skyPhase, pools: look.pools, lit: true)
                    .mask { reveal(Color.black) }
            }
        } else {
            ZStack {
                shape.fill(lit && isAllOff ? palette.raised2.color : palette.raised.color)
                if fills { reveal(look.fillGradient(scheme)) }
            }
        }
    }

    /// The lit layer's shape: a circle from the fingertip that covers the
    /// tile when lit and shrinks to nothing when not.
    private func reveal<Fill: ShapeStyle>(_ fill: Fill) -> some View {
        GeometryReader { proxy in
            let w = proxy.size.width, h = proxy.size.height
            let x = origin.x * w, y = origin.y * h
            let far = max(hypot(x, y), hypot(w - x, y), hypot(x, h - y), hypot(w - x, h - y))
            Circle()
                .fill(fill)
                .frame(width: far * 2, height: far * 2)
                // Unlit, the fill shrinks below a tenth of a point,
                // so a wide tile shows no speck of it.
                .scaleEffect(reduceMotion ? 1 : (lit ? 1 : min(0.001, 0.1 / max(far * 2, 1))))
                .opacity(reduceMotion ? (lit ? 1 : 0) : 1)
                .position(x: x, y: y)
        }
        .animation(lit ? LugnMotion.sken(reduced: reduceMotion) : LugnMotion.rinnerUr(reduced: reduceMotion), value: lit)
    }

    @ViewBuilder private var stroke: some View {
        let increased = contrast == .increased
        let marked: (Color, CGFloat)? = {
            if phase == .stale { return (look.ember(scheme).color(opacity: 0.55), 1.5) }
            if skyPhase != nil { return (Color.white.opacity(increased ? 0.30 : 0.12), 1) }
            if lit, isAllOff { return (palette.ink.color, 1.5) }
            if lit, scheme == .light, look.fillLight != nil { return (palette.ink.color, 1.5) }
            if lit { return (Color.white.opacity(0.16), 1) }
            return nil
        }()
        if let marked {
            shape.strokeBorder(marked.0, lineWidth: marked.1)
        } else {
            // Unlit: the surface's own hairline.
            shape.strokeBorder(.surfaceEdge, lineWidth: increased ? 1.5 : 1)
        }
    }

    @ViewBuilder
    private var runner: some View {
        if phase.showsRunner || (phase == .sending && sendingLong) {
            Runner(colour: litInk.color(opacity: 0.5), reduceMotion: reduceMotion)
                .frame(height: 2)
                .transition(.opacity)
        }
    }
}

/// `lopare`: a 40 % bar sliding along the tile's base, 1.4 s ease-in-out.
/// It stands still (centred) with Reduce Motion, in Low Power Mode and while
/// the app is not active, so a slow command costs no frames there.
private struct Runner: View {
    let colour: Color
    let reduceMotion: Bool
    @Environment(\.scenePhase) private var scenePhase
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var travelled = false

    private var moving: Bool { !reduceMotion && !lowPower && scenePhase == .active }

    var body: some View {
        GeometryReader { proxy in
            let w = proxy.size.width
            Capsule()
                .fill(colour)
                .frame(width: w * 0.4)
                .offset(x: moving ? (travelled ? w * 1.04 : -w * 0.44) : w * 0.3)
                .id(moving)
        }
        .onAppear { if moving { travel() } }
        .onChange(of: moving) { _, moving in
            if moving { travel() } else { halt() }
        }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name.NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        #endif
    }

    /// `travelled` is false here: fresh, or reset by `halt()`.
    private func travel() {
        withAnimation(.easeInOut(duration: LugnMotion.runnerPeriod).repeatForever(autoreverses: false)) { travelled = true }
    }

    /// Replaces the repeating animation with none.
    private func halt() {
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) { travelled = false }
    }
}
