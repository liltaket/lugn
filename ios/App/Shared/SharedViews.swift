import LugnDesign
import LugnKit
import SwiftUI

/// live / stale / offline, as a pill. Used in Inställningar.
struct ConnectionBadge: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store

    var body: some View {
        if model.transportKind == .mock {
            // Fixture data must never look like the live room.
            LugnStatusPill(Text("Exempel"), tone: .neutral)
        } else if model.needsPairing {
            LugnStatusPill(Text("Inte ihopparad"), tone: .neutral)
        } else {
            LugnStatusPill(
                Copy.connection(store.connection, source: store.source),
                tone: Copy.connectionTone(store.connection)
            )
        }
    }
}

/// Shown when there is no room to show: first run (pair, or look at the
/// example room), or a paired phone that has not reached Lugn yet.
struct RoomPlaceholder: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet

    var body: some View {
        if model.needsPairing {
            welcome
        } else {
            waiting
        }
    }

    /// First run: the app's mark in the room's own light, and the two ways
    /// in where the thumb is.
    private var welcome: some View {
        VStack(spacing: 0) {
            Spacer(minLength: Space.x4)
            VStack(spacing: Space.x2) {
                WelcomeMark()
                VStack(spacing: 4) {
                    Text("Lugn")
                        .lugnStyle(.voiceMoment)
                        .foregroundStyle(LugnColor.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("Ditt rum, i fickan.")
                        .lugnStyle(.text)
                        .foregroundStyle(LugnColor.inkField2)
                        .multilineTextAlignment(.center)
                }
            }
            Spacer(minLength: Space.x4)
            Spacer(minLength: 0)
            GlassEffectContainer(spacing: Space.x1) {
                VStack(spacing: Space.x1) {
                    Button { openSheet(.pairing) } label: {
                        Label { Text("Para ihop") } icon: { Image(systemName: "qrcode.viewfinder") }
                            .lugnStyle(.name)
                            .foregroundStyle(LugnColor.emberInk)
                            .frame(maxWidth: .infinity, minHeight: 34)
                    }
                    .buttonStyle(.glassProminent)
                    .accessibilityIdentifier("pair-start")
                    Button { model.select(.mock) } label: {
                        Text("Visa exempel")
                            .lugnStyle(.name)
                            .frame(maxWidth: .infinity, minHeight: 34)
                    }
                    .buttonStyle(.glass)
                    .tint(LugnColor.ink)
                }
            }
            .frame(maxWidth: 420)
            .padding(.bottom, Space.x3)
        }
        .padding(.horizontal, Space.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var waiting: some View {
        ContentUnavailableView {
            Label {
                if store.lastError == nil { Text("Hämtar rummet") } else { Text("Når inte Lugn") }
            } icon: {
                Image(systemName: store.lastError == nil ? "house" : "wifi.slash")
            }
        } description: {
            if let error = store.lastError { Copy.transportProblem(error) }
        } actions: {
            if store.lastError != nil {
                Button { store.retryNow() } label: { Text("Försök igen") }
                    .buttonStyle(.glass)
            }
        }
        .foregroundStyle(LugnColor.ink2)
    }
}

/// The app's mark: the icon's crescent as a lamp that is on.
private struct WelcomeMark: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let ember = SceneLook.softLight.ember(scheme)
        ZStack {
            Circle()
                .fill(RadialGradient(colors: [ember.color(opacity: scheme == .dark ? 0.42 : 0.30), ember.color(opacity: 0)], center: .center, startRadius: 20, endRadius: 110))
                .frame(width: 220, height: 220)
            Circle()
                .fill(LinearGradient(colors: [RGB(0xFFB873).color, RGB(0xF0934A).color], startPoint: .top, endPoint: .bottom))
                .frame(width: 92, height: 92)
                .shadow(color: ember.color(opacity: 0.5), radius: 24)
            Image(systemName: "moon.stars.fill")
                .font(.system(size: 36, weight: .regular))
                .foregroundStyle(SceneLook.softLight.litInk.color)
        }
        .frame(height: 150)
        .accessibilityHidden(true)
    }
}

/// The example-data mark: a glyph and one word, the same on every tab.
struct ExampleBadge: View {
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "testtube.2").lugnIcon(Icon.small)
            Text("Exempel").lugnStyle(.value)
        }
        .foregroundStyle(LugnColor.ink2)
        .padding(.horizontal, 6)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Exempeldata"))
    }
}

/// A room page: scrolls under the system toolbar, 20 pt gutters, the sky
/// behind, and room to clear the floating tab bar.
struct RoomPage<Content: View>: View {
    var spacing: CGFloat = Space.x3
    var backdrop: Backdrop = .room
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: spacing) {
                content
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.x1)
        }
        .contentMargins(.bottom, Space.x3, for: .scrollContent)
        .scrollIndicators(.hidden)
        .fadesUnderBar()
        .lugnBackground(backdrop)
    }
}

extension View {
    /// Scrolled content fades out just under the toolbar, so rows never show
    /// through between its buttons (at large text sizes they did, readably).
    /// Apply before the background: the sky stays whole.
    func fadesUnderBar() -> some View {
        modifier(FadeUnderBar())
    }
}

/// The fade sits at the toolbar's lower edge, measured from the window's top:
/// the scroll view's own safe area also holds a large title, which must stay.
private struct FadeUnderBar: ViewModifier {
    @Environment(\.windowTopInset) private var top

    func body(content: Content) -> some View {
        content
            .scrollEdgeEffectHidden(true, for: .top)
            .mask {
                VStack(spacing: 0) {
                    Color.clear.frame(height: top + 42)
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: 12)
                    Color.black
                }
                .ignoresSafeArea()
            }
    }
}

extension EnvironmentValues {
    /// The window's top safe area (status bar or island), set by the root.
    @Entry var windowTopInset: CGFloat = 0
}

/// What the data is, as a toolbar item: a glyph and a word or a time.
/// Nothing at all when the room is live.
struct StatusPill: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet

    var body: some View {
        switch StatusPill.content(model: model, store: store) {
        case .example?:
            ExampleBadge()
        case .pair?:
            Button { openSheet(.pairing) } label: {
                Label { Text("Para ihop") } icon: { Image(systemName: "link") }
                    .labelStyle(.titleAndIcon)
            }
            .tint(LugnColor.ink)
        case let .time(symbol, time, tone, spoken)?:
            HStack(spacing: 6) {
                Image(systemName: symbol).lugnIcon(Icon.small)
                Text(verbatim: LugnFormat.time(time)).lugnStyle(.value)
            }
            .foregroundStyle(tone)
            .padding(.horizontal, 6)
            .fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken)
        case nil:
            EmptyView()
        }
    }

    enum Content {
        case example
        /// Not paired (any more) while an old room is on screen.
        case pair
        case time(symbol: String, Date, tone: Color, spoken: Text)
    }

    @MainActor
    static func content(model: AppModel, store: RoomStore) -> Content? {
        if model.transportKind == .mock { return .example }
        // Without a room the placeholder itself offers pairing.
        if model.needsPairing { return store.snapshot == nil ? nil : .pair }
        switch store.connection {
        case .live: return nil
        case .connecting:
            if case let .cache(savedAt) = store.source, Date().timeIntervalSince(savedAt) > 60 {
                return .time(symbol: "clock", savedAt, tone: LugnColor.ink2, spoken: Text("Sparat läge från \(LugnFormat.time(savedAt))"))
            }
            return nil
        case let .stale(last):
            return .time(symbol: "clock", last, tone: LugnColor.ink2, spoken: Text("Inaktuellt sedan \(LugnFormat.time(last))"))
        case let .offline(since):
            return .time(symbol: "wifi.slash", since, tone: LugnColor.warn, spoken: Text("Offline sedan \(LugnFormat.time(since))"))
        }
    }
}

extension ConnectionState {
    var isStaleOrOffline: Bool {
        switch self {
        case .stale, .offline: true
        case .connecting, .live: false
        }
    }

    var isOffline: Bool {
        if case .offline = self { return true }
        return false
    }
}

/// Acted is a mint disc, let-be a ring, observed a small grey disc, failed
/// a coral disc.
struct OutcomeDot: View {
    let outcome: WhyOutcome

    var body: some View {
        Group {
            switch outcome {
            case .acted: Circle().fill(LugnColor.mint).frame(width: 8, height: 8)
            case .skipped: Circle().strokeBorder(LugnColor.ink2, lineWidth: 1.6).frame(width: 8, height: 8)
            case .failed: Circle().fill(LugnColor.bad).frame(width: 8, height: 8)
            case .observed, .unknown: Circle().fill(LugnColor.ink3).frame(width: 6, height: 6)
            }
        }
        .frame(width: 12, height: 12)
        .accessibilityHidden(true)
    }
}

/// The phase of this phone's own command, as one small glyph: a spinner
/// while sending, an hourglass when slow, a check, or a coral mark.
struct PhaseGlyph: View {
    let command: PendingCommand?

    var body: some View {
        Group {
            switch command?.phase {
            case .sending?, .waiting?: ProgressView().controlSize(.small)
            case .slow?: Image(systemName: "hourglass").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2)
            case .confirmed?: Image(systemName: "checkmark").lugnIcon(Icon.small, weight: .semibold).foregroundStyle(LugnColor.ink2)
            case .failed(.superseded)?, nil: EmptyView()
            case .failed?: Image(systemName: "exclamationmark.circle").lugnIcon(Icon.small).foregroundStyle(LugnColor.bad)
            }
        }
        .frame(width: 20, height: 20)
        .transition(.opacity)
        .animation(LugnMotion.quick, value: command?.phase)
        .accessibilityElement()
        .accessibilityLabel(command.map(Copy.phase) ?? Text(verbatim: ""))
        .lugnHaptic(trigger: command?.phase) { Copy.haptic($0) }
    }
}
