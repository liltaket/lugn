import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: Backdrop

/// The sky at the top of a screen: the time of day, the light at its
/// horizon, stars at night, fading into the page (or, in a sheet, into the
/// sheet's own glass) by a third of the way down.
///
/// Cost: one static 3 × 4 `MeshGradient` and a `Canvas` of stars drawn once.
/// It redraws only while a change cross-fades (1.2 s, at most 20 frames a
/// second, while visible and in front); with Reduce Motion or in Low Power
/// Mode a change is drawn at once and nothing runs.
public struct Sky: View {
    /// What the sky fades into.
    public enum Floor: Sendable { case page, clear }

    public var state: SkyState
    public var floor: Floor

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.scenePhase) private var scenePhase
    @State private var transition = FieldTransition()
    @State private var visible = false
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    public init(state: SkyState, floor: Floor = .page) {
        self.state = state
        self.floor = floor
    }

    private var increased: Bool { contrast == .increased }

    private var target: [RGB] { SkyModel.colors(state, scheme: scheme, increasedContrast: increased) }

    private var animates: Bool { transition.isRunning && visible && scenePhase == .active }

    public var body: some View {
        let target = self.target
        let page = LugnPalette.for(scheme).page
        ZStack {
            if floor == .page { page.color }
            Group {
                if animates {
                    TimelineView(.animation(minimumInterval: 1.0 / 20, paused: false)) { context in
                        mesh(at: context.date, target: target)
                    }
                } else {
                    mesh(at: Date(), target: target)
                }
                Stars(strength: SkyModel.stars(state.phase, scheme: scheme, increasedContrast: increased), height: SkyModel.rowY(tall: state.tall)[2])
                    .animation(reduceMotion || lowPower ? nil : .easeInOut(duration: 1.2), value: state.phase)
            }
            .mask { floorMask }
            if floor == .page {
                ReadingFloor(page: page, tall: state.tall)
            }
            Grain()
                .opacity(scheme == .dark ? 0.06 : 0.04)
                .blendMode(.overlay)
                .mask { floorMask }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear {
            visible = true
            transition.settle(at: target)
        }
        .onDisappear { visible = false }
        .onChange(of: target) { old, new in
            let motion = SkyModel.motion(reduceMotion: reduceMotion, lowPower: lowPower, reverting: state.light?.reverting == true)
            guard case let .crossfade(duration) = motion, visible, scenePhase == .active else {
                transition.settle(at: new)
                return
            }
            transition.begin(from: transition.current(at: Date()) ?? old, to: new, duration: duration, at: Date())
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(duration + 0.05))
                transition.finishIfDone(at: Date())
            }
        }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name.NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        #endif
    }

    /// In a sheet the sky fades out instead of into the page.
    @ViewBuilder private var floorMask: some View {
        if floor == .clear {
            LinearGradient(
                stops: SkyModel.floorStops(tall: state.tall).map { .init(color: .black.opacity(1 - $0.alpha), location: $0.location) },
                startPoint: .top,
                endPoint: .bottom
            )
        } else {
            Color.black
        }
    }

    private func mesh(at date: Date, target: [RGB]) -> some View {
        let colors = transition.current(at: date) ?? target
        return MeshGradient(
            width: SkyModel.columns,
            height: SkyModel.rows,
            points: SkyModel.points(tall: state.tall),
            colors: colors.map(\.color),
            background: LugnPalette.for(scheme).page.color,
            smoothsColors: true
        )
    }
}

/// The stars: drawn once per phase, never twinkling.
struct Stars: View {
    /// 0–1; 0 draws nothing.
    let strength: Double
    /// How far down the screen the stars reach, as a fraction of its height.
    let height: Double

    var body: some View {
        Canvas { context, size in
            guard strength > 0 else { return }
            let h = size.height * height
            for star in SkyModel.starField {
                // Fainter towards the horizon.
                let alpha = strength * star.a * (1 - 0.7 * star.y)
                let centre = CGPoint(x: star.x * size.width, y: star.y * h)
                let r = star.r
                let dot = CGRect(x: centre.x - r / 2, y: centre.y - r / 2, width: r, height: r)
                context.fill(Path(ellipseIn: dot), with: .color(.white.opacity(alpha)))
            }
        }
        .opacity(strength > 0 ? 1 : 0)
    }
}

// MARK: Card

/// The richer sky a hero card stands on (Hem's Dynamisk, Jag's last night;
/// Väckning's sunrise is its own): the phase from zenith to a lit horizon,
/// the light as a glow rising from the lower trailing corner, and stars
/// while the phase has them. `lit` false greys it down. Always dark: white
/// text sits in its upper half.
public struct SkyCardBackground: View {
    private let phase: SkyPhase
    private let pools: [RGB]
    private let lit: Bool
    private let glowAt: UnitPoint

    @Environment(\.colorSchemeContrast) private var contrast

    /// - Parameters:
    ///   - pools: the light's colours; empty for the sky alone.
    ///   - lit: false: the card is the same sky, quiet (off, skipped).
    ///   - glowAt: where the light rises from.
    public init(phase: SkyPhase, pools: [RGB], lit: Bool = true, glowAt: UnitPoint = UnitPoint(x: 0.82, y: 1.18)) {
        self.phase = phase
        self.pools = pools
        self.lit = lit
        self.glowAt = glowAt
    }

    public var body: some View {
        let stops = SkyCardModel.gradient(phase)
        let glow = SkyCardModel.glow(pools, phase: phase)
        GeometryReader { proxy in
            let size = proxy.size
            let radius = max(size.width, size.height) * 0.78
            ZStack {
                LinearGradient(
                    stops: zip(stops, SkyCardModel.locations).map { .init(color: $0.0.color, location: $0.1) },
                    startPoint: .top,
                    endPoint: .bottom
                )
                if lit, !pools.isEmpty {
                    RadialGradient(
                        stops: [
                            .init(color: glow.core.color(opacity: 0.78), location: 0),
                            .init(color: glow.edge.color(opacity: 0.50), location: 0.42),
                            .init(color: glow.edge.color(opacity: 0), location: 1),
                        ],
                        center: glowAt,
                        startRadius: 0,
                        endRadius: radius
                    )
                }
                Stars(strength: contrast == .increased ? 0 : min(1, phase.stars + 0.3), height: 0.6)
            }
            .frame(width: size.width, height: size.height)
        }
        // Off, the card is the same sky without the light, a little deeper.
        .brightness(lit ? 0 : -0.035)
        .accessibilityHidden(true)
    }
}

// MARK: Band

/// A span of time as a strip of sky: Soluppgång's run from dark to the
/// chosen white, the night from falling asleep to waking. Stars sit in its
/// dark part.
public struct SkyBand<Content: View>: View {
    private let colours: [RGB]
    private let stars: Double
    private let height: CGFloat
    private let content: Content

    /// - Parameters:
    ///   - colours: left to right, evenly spaced.
    ///   - stars: 0–1, drawn over the darker part.
    public init(colours: [RGB], stars: Double = 0, height: CGFloat = 56, @ViewBuilder content: () -> Content) {
        self.colours = colours
        self.stars = stars
        self.height = height
        self.content = content()
    }

    public var body: some View {
        ZStack {
            Capsule().fill(LinearGradient(colors: colours.map(\.color), startPoint: .leading, endPoint: .trailing))
            if stars > 0 {
                Stars(strength: stars, height: 1)
                    .mask(LinearGradient(colors: [.black, .black, .clear], startPoint: .leading, endPoint: .trailing))
                    .clipShape(.capsule)
            }
            Capsule().strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
            content
        }
        .frame(height: height)
        .environment(\.colorScheme, .dark)
    }
}

extension SkyBand where Content == EmptyView {
    public init(colours: [RGB], stars: Double = 0, height: CGFloat = 56) {
        self.init(colours: colours, stars: stars, height: height) { EmptyView() }
    }
}

extension EnvironmentValues {
    /// The sky phase for now, set once at the root.
    @Entry public var skyPhase: SkyPhase = .evening
    /// The room's sky (phase and the room's light), set once at the root.
    @Entry public var roomSky: SkyState?
    /// Content sits on a sky, not a surface: faint inks step up one.
    @Entry public var onSky = false
}

#Preview("Himmel") {
    @Previewable @State var index = 0
    let phases = SkyPhase.allCases
    ZStack(alignment: .topLeading) {
        Sky(state: SkyState(phase: phases[index], light: FieldState(look: .softLight)))
        Text(verbatim: phases[index].rawValue)
            .lugnStyle(.display)
            .foregroundStyle(LugnColor.ink)
            .padding(.top, 120)
            .padding(.horizontal, 20)
    }
    .onTapGesture { index = (index + 1) % phases.count }
}
