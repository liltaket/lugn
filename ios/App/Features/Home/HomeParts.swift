import LugnDesign
import LugnKit
import SwiftUI

/// The scene name Hem shows.
enum HomeHero {
    /// The intended scene, or what the lamps are when no scene is.
    @MainActor
    static func title(_ room: StateView, store: RoomStore) -> String {
        if let scene = room.lighting.scene(store.intendedScene) { return scene.name }
        return room.lighting.lights.contains(where: \.isObservedOn) ? String(localized: "Eget ljus") : String(localized: "Släckt")
    }
}

enum Presence {
    static func symbol(_ presence: PresenceView) -> String {
        if presence.exitPending != nil { return "figure.walk.departure" }
        switch presence.state {
        case .unknown: return "person.fill.questionmark"
        case .confirmedEmpty: return "person.slash"
        case .occupied:
            switch presence.personCount ?? 1 {
            case ...1: return "person.fill"
            case 2: return "person.2.fill"
            default: return "person.3.fill"
            }
        }
    }

    static func spoken(_ presence: PresenceView) -> Text {
        if presence.exitPending != nil { return Text("Rummet verkar tomt") }
        switch presence.state {
        case .unknown: return Text("Vet inte om någon är här")
        case .confirmedEmpty: return Text("Rummet är tomt")
        case .occupied:
            guard let count = presence.personCount, count > 1 else { return Text("En person här") }
            return Text(verbatim: SwedishCount.people(count, capitalized: true) + " " + String(localized: "här"))
        }
    }
}

/// What a player has on: the words, the cover and its colour, in one place
/// for Hem and the speaker's page. While Spotify is what the player plays,
/// Spotify's track, artists, list and cover lead.
struct Track {
    let target: MusicTargetView
    /// Spotify on this player, only while it is what the player plays.
    let spotify: SpotifyTarget?

    init(_ target: MusicTargetView, spotify: SpotifyTarget? = nil) {
        self.target = target
        let live = target.availability != .unavailable && spotify?.active == true && spotify?.track != nil
        self.spotify = live ? spotify : nil
    }

    private var item: SpotifyTrack? { spotify?.track }

    var title: Text {
        if target.availability == .unavailable { return Text("Svarar inte") }
        if let item { return Text(verbatim: item.title) }
        if let title = target.observed.title { return Text(verbatim: title) }
        if let source = target.observed.source { return Text(verbatim: source) }
        return Copy.playback(target.observed.playback)
    }

    /// The artist, else the source when a title is shown above it.
    var line: String? {
        guard target.availability != .unavailable else { return nil }
        if let item, !item.artists.isEmpty { return item.artistLine }
        if let artist = target.observed.artist { return artist }
        return target.observed.title == nil ? nil : target.observed.source
    }

    /// The playlist, album or show Spotify plays from.
    var from: String? { spotify?.context?.name }

    /// What a drawn cover is drawn from: the album, so its tracks share a cover.
    var seed: String {
        guard target.availability != .unavailable else { return "" }
        if let item { return item.album ?? item.title }
        return target.observed.album ?? target.observed.title ?? ""
    }

    /// Spotify's picture of the cover, when there is one.
    var artwork: SpotifyArtwork? { item?.artwork }

    /// The cover's colour, kept readable as a fill in this appearance: the
    /// picture's own once it has loaded, else the drawn cover's.
    @MainActor func tint(_ scheme: ColorScheme) -> RGB {
        let colour: RGB
        if let url = artwork?.url, let picture = ArtworkCache.shared.tints[url] {
            colour = picture
        } else {
            guard !seed.isEmpty else { return LugnPalette.for(scheme).ink2 }
            colour = CoverArt.tint(seed)
        }
        let light = colour.luminance
        return scheme == .dark
            ? colour.mix(RGB(0xFFFFFF), light < 0.08 ? 0.45 : 0.25)
            : colour.mix(RGB(0x000000), light > 0.5 ? 0.35 : 0.15)
    }
}

/// The cover for a track: Spotify's picture, else one drawn from the album.
struct TrackCover: View {
    let track: Track
    var size: CGFloat = 52
    var dimmed = false

    var body: some View {
        RemoteCover(artwork: track.artwork, seed: track.seed, size: size, dimmed: dimmed)
    }
}

// MARK: Printer

/// The print under way: how far, what, and when it is done. Shown only
/// while there is a job (or one just ended); opens the printer.
struct PrinterRow: View {
    @Environment(\.openDevice) private var openDevice
    let printer: PrinterView

    var body: some View {
        Button { openDevice(.printer) } label: {
            HStack(spacing: 12) {
                ProgressRing(fraction: (printer.progress ?? 0) / 100, colour: PrinterDetail.statusColour(printer) ?? LugnColor.ink, size: 44, lineWidth: 3.5) {
                    Image(systemName: PrinterRow.symbol(printer)).lugnIcon(Icon.small, weight: .semibold)
                        .foregroundStyle(PrinterDetail.statusColour(printer) ?? LugnColor.ink)
                }
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: printer.task ?? printer.name)
                        .lugnStyle(.name)
                        .foregroundStyle(LugnColor.ink)
                    // The end time goes first when the row is narrow.
                    ViewThatFits(in: .horizontal) {
                        PrinterRow.line(printer)
                        PrinterRow.line(printer, ends: false)
                    }
                    .lugnStyle(.value)
                    .foregroundStyle(PrinterDetail.statusColour(printer) ?? LugnColor.ink2)
                }
                .lineLimit(1)
                Spacer(minLength: Space.x1)
                if printer.isActive, let progress = printer.progress {
                    Text("\(Int(progress)) %")
                        .lugnStyle(.valueStrong)
                        .foregroundStyle(LugnColor.ink)
                        .contentTransition(.numericText())
                }
            }
            .padding(.leading, 10)
            .padding(.trailing, Space.x2)
            .frame(minHeight: 64)
            .lugnSurface(Radius.row)
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityElement(children: .combine)
    }

    static func symbol(_ printer: PrinterView) -> String {
        switch printer.status {
        case .paused: "pause.fill"
        case .finished: "checkmark"
        case .failed: "exclamationmark"
        default: "printer.fill"
        }
    }

    /// "1 h 13 min kvar · 15:22", or the status when no time is known.
    static func line(_ printer: PrinterView, ends showsEnd: Bool = true) -> Text {
        guard printer.status == .printing, let minutes = printer.remainingMinutes else {
            return printer.status == .printing ? Text("Skriver ut") : PrinterDetail.status(printer)
        }
        let left = Text("\(PrinterDetail.remaining(minutes)) kvar")
        guard showsEnd, let ends = printer.endsAt else { return left }
        return Text("\(left) · \(Text(verbatim: LugnFormat.time(ends)))")
    }
}

// MARK: Suggestion

/// A computer-context suggestion: what and why, yes or no. Nothing happens
/// without a tap.
struct SuggestionRow: View {
    @Environment(RoomStore.self) private var store
    let suggestion: Suggestion

    var body: some View {
        HStack(spacing: Space.x1) {
            GlyphDisc(symbol: suggestion.kind == .optical ? "cable.connector" : "sparkles", size: 44)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: suggestion.title).lugnStyle(.name).foregroundStyle(LugnColor.ink)
                Text(verbatim: suggestion.reason).lugnStyle(.value).foregroundStyle(LugnColor.ink2)
            }
            .lineLimit(1)
            Spacer(minLength: Space.x1)
            GlassEffectContainer(spacing: Space.x1) {
                HStack(spacing: Space.x1) {
                    Button { store.send(.respondToSuggestion(id: suggestion.id, .reject)) } label: {
                        Image(systemName: "xmark").lugnIcon(Icon.small, weight: .semibold).frame(width: 30, height: 30)
                    }
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel(Text("Nej tack"))
                    Button { store.send(.respondToSuggestion(id: suggestion.id, .accept)) } label: {
                        Image(systemName: "checkmark").lugnIcon(Icon.small, weight: .semibold).frame(width: 30, height: 30)
                            .foregroundStyle(LugnColor.emberInk)
                    }
                    .buttonStyle(.glassProminent)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel(Text("Ja"))
                }
            }
        }
        .padding(10)
        .padding(.trailing, 4)
        .lugnSurface(Radius.row)
    }
}

// MARK: Scenes for the hour

enum HomeScenes {
    static let dynamic = SceneID("scene.dynamic")
    static let music = SceneID("scene.music")

    /// Every scene, in the order the Hubs show them: a scene never moves,
    /// so the thumb learns where it is. Scenes the Hubs do not rank keep
    /// the server's order after them.
    static func ordered(_ scenes: [SceneView]) -> [SceneView] {
        let rank = ["scene.all_off", "scene.soft_light", "scene.everyday_light", "scene.movie_light", "scene.focus_light", "scene.music", "scene.dynamic"]
        return scenes.enumerated().sorted { a, b in
            let ra = rank.firstIndex(of: a.element.id.rawValue) ?? rank.count
            let rb = rank.firstIndex(of: b.element.id.rawValue) ?? rank.count
            return ra == rb ? a.offset < b.offset : ra < rb
        }.map(\.element)
    }

    /// The order the phone offers scenes in, as in the mobile design:
    /// Dynamisk first, then the Hubs' order, Helt släckt last.
    static func chooserOrder(_ scenes: [SceneView]) -> [SceneView] {
        let ordered = self.ordered(scenes)
        return ordered.filter { $0.id == dynamic } + ordered.filter { $0.id != dynamic && !$0.allOff } + ordered.filter(\.allOff)
    }

    /// The scene a "light on" turns on: Dynamisk, else the first of the
    /// hour's scenes that is not all off.
    static func lightOn(_ scenes: [SceneView], at date: Date) -> SceneView? {
        scenes.first { $0.id == dynamic } ?? pick(scenes, current: nil, at: date).first { !$0.allOff }
    }

    /// Four scenes for the hour, following the Hub roles: evening leads with
    /// Helt släckt and Mysljus, day with Fokus and Vardagsljus. The current
    /// scene is always among them.
    static func pick(_ scenes: [SceneView], current: SceneID?, at date: Date, calendar: Calendar = .current) -> [SceneView] {
        let hour = calendar.component(.hour, from: date)
        let evening = hour >= 18 || hour < 6
        let order: [SceneIcon] = evening ? [.power, .moon, .film, .sun] : [.deskLamp, .sun, .moon, .power]
        var picked = order.compactMap { icon in scenes.first { $0.icon == icon || (icon == .power && $0.allOff) } }
        for scene in scenes where picked.count < 4 && !picked.contains(scene) { picked.append(scene) }
        picked = Array(picked.prefix(4))
        if let current, !picked.contains(where: { $0.id == current }), let scene = scenes.first(where: { $0.id == current }) {
            picked[picked.count - 1] = scene
        }
        return picked
    }
}
