import LugnDesign
import LugnKit
import SwiftUI

/// The four main tabs, in the tab bar's order.
enum MainTab: String, CaseIterable, Identifiable, Hashable {
    case home, lights, music, routines

    var id: String { rawValue }

    var title: Text {
        switch self {
        case .home: Text("Hem")
        case .lights: Text("Ljus")
        case .music: Text("Musik")
        case .routines: Text("Rutiner")
        }
    }

    /// The header's words: Hem is the room itself.
    var heading: Text {
        self == .home ? Text("Rummet") : title
    }

    var symbol: String {
        switch self {
        case .home: "house"
        case .lights: "lightbulb"
        case .music: "music.note"
        case .routines: "clock"
        }
    }
}

/// Header, the selected tab's page, the mini player and the tab bar. The
/// player and the bar stay put while the page scrolls; the Musik tab is the
/// full player, so the mini player steps aside there.
struct MainShell: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var selection: MainTab
    @State private var direction: CGFloat = 1

    var body: some View {
        VStack(spacing: 0) {
            ShellHeader(tab: selection)
            page
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if selection != .music, let room = store.snapshot, let target = room.music.primary {
                MiniPlayer(target: target)
                    .padding(.horizontal, 14)
                    .padding(.top, 6)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            ShellTabBar(selection: Binding(get: { selection }, set: select))
        }
        .background(LugnColor.page.ignoresSafeArea())
        .animation(reduceMotion ? nil : .smooth(duration: 0.28), value: selection == .music)
    }

    @ViewBuilder
    private var page: some View {
        Group {
            if store.snapshot != nil {
                switch selection {
                case .home: HomeTab()
                case .lights: LightsTab()
                case .music: MusicTab()
                case .routines: RoutinesTab()
                }
            } else {
                RoomPlaceholder()
            }
        }
        .id(selection)
        .transition(reduceMotion ? .identity : .asymmetric(
            insertion: .opacity.combined(with: .offset(x: 10 * direction)),
            removal: .opacity
        ))
    }

    private func select(_ tab: MainTab) {
        guard tab != selection else { return }
        let from = MainTab.allCases.firstIndex(of: selection) ?? 0
        let to = MainTab.allCases.firstIndex(of: tab) ?? 0
        direction = to > from ? 1 : -1
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.245)) { selection = tab }
    }
}

// MARK: Header

/// The tab's glyph and name, the data state when it is not live, and two
/// round buttons: Enheter and Inställningar.
struct ShellHeader: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store
    @Environment(\.openSheet) private var openSheet
    let tab: MainTab

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: tab.symbol)
                .font(.system(size: 19, weight: .regular))
                .foregroundStyle(LugnColor.ink)
                .accessibilityHidden(true)
            tab.heading
                .modifier(HeaderTitle())
                .foregroundStyle(LugnColor.ink)
                .accessibilityAddTraits(.isHeader)
            if StatusPill.content(model: model, store: store) != nil {
                StatusPill()
            }
            Spacer(minLength: 0)
            HStack(spacing: 0) {
                RoundIconButton(symbol: "square.grid.2x2", label: Text("Enheter")) { openSheet(.devices) }
                    .accessibilityIdentifier("devices-button")
                RoundIconButton(symbol: "gearshape", label: Text("Inställningar")) { openSheet(.settings) }
                    .accessibilityIdentifier("settings-button")
            }
            .padding(.trailing, -10)
        }
        .padding(.horizontal, ShellMetrics.gutter)
        .padding(.top, 4)
        .frame(height: 56)
    }
}

/// 19 pt, semibold, tight: the header's words.
private struct HeaderTitle: ViewModifier {
    func body(content: Content) -> some View {
        content.lugnStyle(LugnTextStyle.ui(19, line: 24, tracking: -0.57, weight: .semibold, relativeTo: .headline))
    }
}

/// A 44 pt round glyph button that darkens softly while pressed.
struct RoundIconButton: View {
    let symbol: String
    let label: Text
    var size: CGFloat = 21
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size, weight: .regular))
                .foregroundStyle(LugnColor.ink)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(SoftCircleButtonStyle())
        .accessibilityLabel(label)
    }
}

struct SoftCircleButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? LugnColor.soft : .clear, in: .circle)
            .scaleEffect(configuration.isPressed ? LugnMotion.pressScale : 1)
            .animation(LugnMotion.quick, value: configuration.isPressed)
    }
}

/// Scale-down on press, like the design's buttons (0.965).
struct PressDownButtonStyle: ButtonStyle {
    var scale: CGFloat = LugnMotion.pressScale

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? scale : 1)
            .animation(LugnMotion.quick, value: configuration.isPressed)
    }
}

enum ShellMetrics {
    /// The design's side padding (5.7 % of a 406 pt phone).
    static let gutter: CGFloat = 22
}

// MARK: Tab bar

/// Four tabs, a glyph over a word; a soft lilac pill slides behind the
/// selected glyph.
struct ShellTabBar: View {
    @Binding var selection: MainTab
    @Namespace private var pill
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 0) {
            ForEach(MainTab.allCases) { tab in
                let selected = tab == selection
                Button { selection = tab } label: {
                    VStack(spacing: 6) {
                        Image(systemName: tab.symbol)
                            .font(.system(size: 21, weight: selected ? .semibold : .regular))
                            .frame(width: 50, height: 30)
                            .accessibilityHidden(true)
                            .background {
                                if selected {
                                    Capsule()
                                        .fill(LugnColor.tint)
                                        .matchedGeometryEffect(id: "pill", in: pill)
                                }
                            }
                        tab.title
                            .lugnStyle(LugnTextStyle.ui(13, line: 16, tracking: 0, weight: selected ? .semibold : .medium, relativeTo: .caption))
                    }
                    .foregroundStyle(selected ? LugnColor.lilac : LugnColor.ink2)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .contentShape(.rect)
                }
                .buttonStyle(PressDownButtonStyle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selected ? [.isButton, .isSelected] : [.isButton])
                .accessibilityIdentifier("tab-\(tab.rawValue)")
            }
        }
        .animation(reduceMotion ? nil : .timingCurve(0.22, 0.85, 0.23, 1, duration: 0.35), value: selection)
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 2)
        .sensoryFeedback(.selection, trigger: selection)
    }
}

// MARK: Mini player

/// What plays, always in reach above the tabs: the cover and the words
/// (tap for the Musik tab, swipe sideways to skip), play or pause, next,
/// and the volume. The wash takes the cover's colour.
struct MiniPlayer: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openTab) private var openTab
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let target: MusicTargetView
    @State private var nudge: CGFloat = 0

    private var available: Bool { target.availability == .available && !store.connection.isOffline }

    var body: some View {
        let spot = store.snapshot?.spotify?.target(target.id)
        let track = Track(target, spotify: spot)
        let playing = Intended.isPlaying(target, store: store)
        let tint = track.tint(.dark)
        VStack(spacing: 0) {
            HStack(spacing: 2) {
                Button { openTab(.music) } label: {
                    HStack(spacing: 13) {
                        TrackCover(track: track, size: 50, dimmed: !playing)
                            .offset(x: nudge)
                        VStack(alignment: .leading, spacing: 3) {
                            track.title
                                .lugnStyle(LugnTextStyle.ui(18, line: 22, tracking: -0.45, weight: .semibold, relativeTo: .headline))
                                .foregroundStyle(.white)
                            Text(verbatim: MiniPlayer.line(track: track, target: target))
                                .lugnStyle(LugnTextStyle.ui(14, line: 18, tracking: 0, relativeTo: .subheadline))
                                .foregroundStyle(RGB(0xD1D1E1).color)
                        }
                        .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(PressDownButtonStyle(scale: 0.985))
                .highPriorityGesture(swipe(enabled: available && playing))
                .accessibilityLabel(Text("\(track.title), \(Text(verbatim: MiniPlayer.line(track: track, target: target)))"))
                .accessibilityHint(Text("Öppnar Musik. Svep åt sidan för att byta låt."))
                .accessibilityAction(named: Text("Nästa låt")) { skip(.next) }
                .accessibilityAction(named: Text("Föregående låt")) { skip(.previous) }

                Button { store.send(.setPlayback(target.id, playing: !playing)) } label: {
                    Image(systemName: playing ? "pause.fill" : "play.fill")
                        .font(.system(size: 25, weight: .regular))
                        .contentTransition(.symbolEffect(.replace))
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(PressDownButtonStyle())
                .disabled(!available)
                .accessibilityLabel(playing ? Text("Pausa") : Text("Spela"))
                .sensoryFeedback(.impact(weight: .light), trigger: playing)

                Button { skip(.next) } label: {
                    Image(systemName: "forward.end.fill")
                        .font(.system(size: 20, weight: .regular))
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(PressDownButtonStyle())
                .disabled(!available || !playing)
                .accessibilityLabel(Text("Nästa låt"))
            }
            .foregroundStyle(.white)
            VolumeRow(target: target, tint: .white, track: .white.opacity(0.26), textColour: .white)
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.top, 12)
        .padding(.bottom, 2)
        .background {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(LinearGradient(
                    stops: [.init(color: tint.mix(RGB(0x17182A), 0.52).color, location: 0), .init(color: RGB(0x1C1E30).color, location: 0.8)],
                    startPoint: UnitPoint(x: 0, y: 0.3),
                    endPoint: UnitPoint(x: 1, y: 0.7)
                ))
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.6), value: tint)
        }
        .shadow(color: RGB(0x191840).color(opacity: 0.35), radius: 10, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Minispelare"))
    }

    /// "Artist · Högtalarna", or the player alone.
    static func line(track: Track, target: MusicTargetView) -> String {
        let player = Copy.playerName(target)
        guard let artist = track.line, !artist.isEmpty else { return player }
        return "\(artist) · \(player)"
    }

    private func swipe(enabled: Bool) -> some Gesture {
        DragGesture(minimumDistance: 20)
            .onChanged { value in
                guard enabled, !reduceMotion else { return }
                nudge = max(-12, min(12, value.translation.width / 6))
            }
            .onEnded { value in
                let dx = value.translation.width, dy = value.translation.height
                withAnimation(.easeOut(duration: 0.28)) { nudge = 0 }
                guard enabled, abs(dx) > 48, abs(dx) > abs(dy) * 1.6 else { return }
                skip(dx < 0 ? .next : .previous)
            }
    }

    private func skip(_ step: TrackStep) {
        guard available else { return }
        store.send(.skipTrack(target.id, step))
    }
}

/// The volume as a thin bar: the speaker, the bar, the percentage. The bar
/// follows the finger; the readout shows the room's reported volume once
/// the request settles. Unknown volume is shown as such, never as 0.
struct VolumeRow: View {
    @Environment(RoomStore.self) private var store
    let target: MusicTargetView
    var tint: Color = LugnColor.lilac
    var track: Color = LugnColor.line
    var textColour: Color = LugnColor.ink
    @State private var dragging: Double?
    @State private var lastSent: Double?

    private var available: Bool { target.availability == .available && !store.connection.isOffline }

    var body: some View {
        let volume = dragging ?? Intended.volume(target, store: store)
        HStack(spacing: 12) {
            Image(systemName: (volume ?? 0) < 0.005 ? "speaker.slash" : "speaker.wave.2")
                .font(.system(size: 16, weight: .regular))
                .frame(width: 22)
                .accessibilityHidden(true)
            ThinSlider(value: volume ?? 0, tint: tint, track: track, enabled: available && volume != nil, label: Text("Volym")) { value, final in
                dragging = final ? nil : value
                let level = (value * 100).rounded() / 100
                if final || lastSent == nil || abs(level - (lastSent ?? 0)) >= 0.02 {
                    lastSent = final ? nil : level
                    store.send(.setVolume(target.id, level: level))
                }
            }
            Text(verbatim: volume.map { "\(LugnFormat.volume($0)) %" } ?? "–")
                .lugnStyle(LugnTextStyle.ui(15, line: 20, tracking: 0, relativeTo: .subheadline, digits: true))
                .frame(minWidth: 40, alignment: .trailing)
                .contentTransition(.numericText())
        }
        .foregroundStyle(textColour)
    }
}

/// A 5 pt track with a 17 pt knob, 44 pt tall to hit. Reads as a slider to
/// VoiceOver, in steps of 5 %.
struct ThinSlider: View {
    let value: Double
    var tint: Color = LugnColor.lilac
    var track: Color = LugnColor.line
    var enabled = true
    let label: Text
    var spoken: (Double) -> Text = { Text("\(Int(($0 * 100).rounded())) procent") }
    let onChange: (Double, Bool) -> Void
    @State private var pressed = false

    var body: some View {
        GeometryReader { geo in
            let width = geo.size.width
            let x = CGFloat(min(max(value, 0), 1)) * width
            ZStack(alignment: .leading) {
                Capsule().fill(track).frame(height: 5)
                Capsule().fill(tint).frame(width: max(x, 0), height: 5)
                Circle()
                    .fill(tint)
                    .frame(width: 17, height: 17)
                    .shadow(color: .black.opacity(0.18), radius: 2.5, y: 1)
                    .scaleEffect(pressed ? 1.32 : 1)
                    .offset(x: min(max(x - 8.5, -2), width - 15))
                    .animation(LugnMotion.quick, value: pressed)
            }
            .frame(maxHeight: .infinity)
            .contentShape(.rect)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { drag in
                        guard enabled else { return }
                        pressed = true
                        onChange(min(max(drag.location.x / max(width, 1), 0), 1), false)
                    }
                    .onEnded { drag in
                        guard enabled else { return }
                        pressed = false
                        onChange(min(max(drag.location.x / max(width, 1), 0), 1), true)
                    }
            )
        }
        .frame(height: 44)
        .opacity(enabled ? 1 : 0.38)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(spoken(value))
        .accessibilityAdjustableAction { direction in
            guard enabled else { return }
            let step = direction == .increment ? 0.05 : -0.05
            onChange(min(max(value + step, 0), 1), true)
        }
    }
}
