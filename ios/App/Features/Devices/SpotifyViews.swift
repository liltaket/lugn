import ImageIO
import LugnDesign
import LugnKit
import SwiftUI
import UIKit

// MARK: Covers

/// Spotify's covers, fetched from its public image host only, decoded at the
/// size they are drawn and kept in memory (and in a small disk cache) so a
/// list scrolls without refetching. Each cover's own colour is kept too, for
/// the tint beside it.
@MainActor @Observable
final class ArtworkCache {
    static let shared = ArtworkCache()

    /// A cover's colour, once its picture has loaded.
    private(set) var tints: [URL: RGB] = [:]

    @ObservationIgnored private let images = NSCache<NSString, UIImage>()
    @ObservationIgnored private var inFlight: [NSString: Task<UIImage?, Never>] = [:]
    @ObservationIgnored private let session: URLSession

    private init() {
        images.countLimit = 160
        images.totalCostLimit = 48 << 20
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = URLCache(memoryCapacity: 2 << 20, diskCapacity: 48 << 20)
        configuration.requestCachePolicy = .returnCacheDataElseLoad
        configuration.timeoutIntervalForRequest = 15
        configuration.httpAdditionalHeaders = ["Accept": "image/*"]
        session = URLSession(configuration: configuration)
    }

    /// Only Spotify's cover host, over HTTPS: the state names nothing else.
    nonisolated static func allowed(_ url: URL) -> Bool {
        url.scheme == "https" && url.host() == "i.scdn.co"
    }

    func cached(_ url: URL, pixels: Int) -> UIImage? {
        images.object(forKey: Self.key(url, pixels))
    }

    func image(_ url: URL, pixels: Int) async -> UIImage? {
        guard Self.allowed(url) else { return nil }
        let key = Self.key(url, pixels)
        if let hit = images.object(forKey: key) { return hit }
        if let running = inFlight[key] { return await running.value }
        let task = Task { [session] in await Self.fetch(url, pixels: pixels, session: session) }
        inFlight[key] = task
        let image = await task.value
        inFlight[key] = nil
        if let image {
            let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
            images.setObject(image, forKey: key, cost: cost)
            if tints[url] == nil, let tint = Self.tint(of: image) { tints[url] = tint }
        }
        return image
    }

    private static func key(_ url: URL, _ pixels: Int) -> NSString {
        "\(url.absoluteString)#\(pixels)" as NSString
    }

    nonisolated private static func fetch(_ url: URL, pixels: Int, session: URLSession) async -> UIImage? {
        guard let (data, response) = try? await session.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
        else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(pixels, 32),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The cover's most colourful mid-bright tone, leaning on its average;
    /// the average alone for a grey cover.
    nonisolated static func tint(of image: UIImage) -> RGB? {
        guard let cgImage = image.cgImage, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let side = 8
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.interpolationQuality = .medium
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard drawn else { return nil }
        var sum = (r: 0.0, g: 0.0, b: 0.0)
        var best: RGB?
        var bestScore = 0.0
        for index in stride(from: 0, to: pixels.count, by: 4) {
            let r = Double(pixels[index]) / 255, g = Double(pixels[index + 1]) / 255, b = Double(pixels[index + 2]) / 255
            sum = (sum.r + r, sum.g + g, sum.b + b)
            let high = max(r, g, b), low = min(r, g, b)
            let saturation = high == 0 ? 0 : (high - low) / high
            let score = saturation * (1 - abs(high - 0.7))
            if score > bestScore {
                bestScore = score
                best = RGB(r: r, g: g, b: b)
            }
        }
        let count = Double(side * side)
        let average = RGB(r: sum.r / count, g: sum.g / count, b: sum.b / count)
        guard let best, bestScore > 0.12 else { return average }
        return best.mix(average, 0.25)
    }
}

/// A Spotify cover: the picture once it has loaded, the drawn cover from
/// the album's name until then (and when there is none), or a playlist's
/// four-album mosaic.
struct RemoteCover: View {
    let artwork: SpotifyArtwork?
    let seed: String
    var size: CGFloat = 52
    var dimmed = false

    @Environment(\.displayScale) private var scale
    @State private var loaded: UIImage?

    var body: some View {
        if let mosaic = artwork?.mosaicUrls, mosaic.count == 4 {
            MosaicCover(urls: mosaic, seed: seed, size: size, dimmed: dimmed)
        } else {
            let url = artwork?.best(for: size)
            let pixels = Int((size * scale).rounded())
            let image = loaded ?? url.flatMap { ArtworkCache.shared.cached($0, pixels: pixels) }
            CoverArt(seed: seed, image: image.map { Image(uiImage: $0) }, size: size, dimmed: dimmed)
                .task(id: url) {
                    guard let url else { loaded = nil; return }
                    loaded = await ArtworkCache.shared.image(url, pixels: pixels)
                }
        }
    }
}

/// Four album covers, 2×2, in the cover's shape.
private struct MosaicCover: View {
    let urls: [URL]
    let seed: String
    let size: CGFloat
    let dimmed: Bool

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
        let half = size / 2
        Grid(horizontalSpacing: 0, verticalSpacing: 0) {
            GridRow {
                MosaicTile(url: urls[0], size: half)
                MosaicTile(url: urls[1], size: half)
            }
            GridRow {
                MosaicTile(url: urls[2], size: half)
                MosaicTile(url: urls[3], size: half)
            }
        }
        .frame(width: size, height: size)
        .background { CoverArt(seed: seed, size: size) }
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.white.opacity(scheme == .dark ? 0.10 : 0), lineWidth: 1) }
        .saturation(dimmed ? 0.55 : 1)
        .opacity(dimmed ? 0.8 : 1)
        .accessibilityHidden(true)
    }
}

private struct MosaicTile: View {
    let url: URL
    let size: CGFloat

    @Environment(\.displayScale) private var scale
    @State private var loaded: UIImage?

    var body: some View {
        let pixels = Int((size * scale).rounded())
        let image = loaded ?? ArtworkCache.shared.cached(url, pixels: pixels)
        ZStack {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Color.clear
            }
        }
        .frame(width: size, height: size)
        .clipped()
        .task(id: url) { loaded = await ArtworkCache.shared.image(url, pixels: pixels) }
    }
}

// MARK: Progress

/// Where the track is: a thin bar, drag it sideways to jump (a vertical
/// swipe scrolls the page), the time on either side.
/// It counts on its own while the track plays and is on screen; the server
/// sends a new sample only when the track changes course.
struct SpotifyProgressBar: View {
    @Environment(RoomStore.self) private var store
    let target: MusicTargetID
    let spot: SpotifyTarget
    let accent: RGB
    let enabled: Bool

    /// The finger's position, 0–1, while dragging.
    @State private var dragging: Double?
    /// Decided on the drag's first move: sideways seeks, up or down scrolls.
    @State private var sideways: Bool?
    /// A jump the room has not reported yet.
    @State private var sought: (seconds: Double, at: Date)?
    @State private var visible = true

    var body: some View {
        Group {
            if spot.playing, visible, dragging == nil {
                TimelineView(.periodic(from: .now, by: 1)) { context in bar(at: context.date) }
            } else {
                bar(at: Date())
            }
        }
        .onScrollVisibilityChange(threshold: 0.1) { visible = $0 }
        .onChange(of: spot.progress) { _, progress in
            // A newer sample than the jump replaces it.
            if let sought, let progress, progress.observedAt >= sought.at { self.sought = nil }
        }
    }

    private func position(at now: Date) -> Double? {
        if let sought {
            return sought.seconds + (spot.playing ? max(0, now.timeIntervalSince(sought.at)) : 0)
        }
        return spot.position(at: now)
    }

    private func bar(at now: Date) -> some View {
        let duration = spot.track?.duration ?? 0
        let seconds = min(position(at: now) ?? 0, duration)
        let fraction = dragging ?? (duration > 0 ? seconds / duration : 0)
        let shown = dragging.map { $0 * duration } ?? seconds
        let thick: CGFloat = dragging == nil ? 4 : 8
        return VStack(spacing: 6) {
            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Capsule().fill(LugnColor.inkWash)
                    Capsule().fill(accent.color)
                        .frame(width: max(thick, geometry.size.width * fraction))
                }
                .frame(height: thick)
                .frame(maxHeight: .infinity)
                .contentShape(.rect)
                .simultaneousGesture(
                    // On screen, not in the bar: the bar moves with the
                    // page, so a scroll would look like a finger at rest.
                    DragGesture(minimumDistance: 6, coordinateSpace: .global)
                        .onChanged { value in
                            let direction = sideways ?? (abs(value.translation.width) > abs(value.translation.height))
                            sideways = direction
                            guard direction, enabled, duration > 0 else { return }
                            let frame = geometry.frame(in: .global)
                            dragging = min(max((value.location.x - frame.minX) / max(frame.width, 1), 0), 1)
                        }
                        .onEnded { _ in
                            let fraction = sideways == true ? dragging : nil
                            sideways = nil
                            dragging = nil
                            if let fraction { seek(to: fraction * duration) }
                        }
                )
            }
            .frame(height: 24)
            .animation(LugnMotion.blad, value: dragging == nil)
            HStack {
                Text(verbatim: Self.clock(shown))
                Spacer()
                Text(verbatim: "−" + Self.clock(max(0, duration - shown)))
            }
            .lugnStyle(.unit)
            .monospacedDigit()
            .foregroundStyle(LugnColor.ink3)
        }
        .opacity(duration > 0 ? 1 : 0.4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Position"))
        .accessibilityValue(Text("\(Self.spoken(seconds)) av \(Self.spoken(duration))"))
        .accessibilityAdjustableAction { direction in
            guard enabled, duration > 0 else { return }
            let step: Double = direction == .increment ? 15 : -15
            seek(to: min(max(seconds + step, 0), duration))
        }
    }

    private func seek(to seconds: Double) {
        sought = (seconds, Date())
        store.send(.seek(target, seconds: seconds))
    }

    /// "3:07", or "1:02:07" past an hour.
    static func clock(_ seconds: Double) -> String {
        let total = Int(seconds.rounded(.down))
        let hours = total / 3600, minutes = (total % 3600) / 60, rest = total % 60
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, rest) : String(format: "%d:%02d", minutes, rest)
    }

    private static func spoken(_ seconds: Double) -> String {
        let total = Int(seconds.rounded(.down))
        let minutes = total / 60, rest = total % 60
        return minutes > 0 ? String(localized: "\(minutes) min \(rest) s") : String(localized: "\(rest) s")
    }
}

// MARK: Library

/// Spotify below the player: next up, the playlists as covers, and what
/// played lately. A tap plays; nothing here moves music off the computer.
struct SpotifyLibrary: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicType
    let target: MusicTargetView
    let spotify: SpotifyView
    let spot: SpotifyTarget
    let accent: RGB
    let enabled: Bool

    @State private var allPlaylists = false

    private var live: Bool { spot.active }

    var body: some View {
        if live, !spot.queue.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(Text("Härnäst"))
                VStack(spacing: 0) {
                    ForEach(Array(spot.queue.prefix(4).enumerated()), id: \.offset) { index, track in
                        if index > 0 { RowDivider() }
                        SpotifyTrackRow(track: track)
                    }
                }
                .lampCard()
            }
        }
        if !spotify.playlists.isEmpty { playlists }
        if !spotify.recent.isEmpty { recent }
    }

    // MARK: Playlists

    /// Covers in a grid; rows at the largest text sizes, where a long name
    /// would not fit under a cover.
    private var playlists: some View {
        let large = dynamicType.isAccessibilitySize
        let columns = 3
        let shown = allPlaylists ? spotify.playlists : Array(spotify.playlists.prefix(columns * 2))
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                SectionTitle(Text("Spellistor"))
                Spacer()
                if spotify.playlists.count > columns * 2 {
                    Button {
                        withAnimation(LugnMotion.blad) { allPlaylists.toggle() }
                    } label: {
                        (allPlaylists ? Text("Färre") : Text("Alla \(spotify.playlists.count)"))
                            .lugnStyle(.value)
                            .foregroundStyle(LugnColor.ink2)
                            .frame(minHeight: Space.hit)
                    }
                    .buttonStyle(.plain)
                }
            }
            if large {
                VStack(spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, playlist in
                        if index > 0 { RowDivider() }
                        playlistRow(playlist)
                    }
                }
                .lampCard()
            } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: columns), spacing: Space.x2) {
                    ForEach(shown) { playlist in playlistTile(playlist) }
                }
            }
        }
    }

    private func playlistTile(_ playlist: SpotifyPlaylist) -> some View {
        let current = live && spot.context?.uri == playlist.uri
        let waiting = waiting(for: playlist.uri)
        return Button {
            play(SpotifyPlayRequest(uri: playlist.uri, place: SpotifyPlayback.place(spot)))
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                GeometryReader { geometry in
                    RemoteCover(artwork: playlist.artwork, seed: playlist.name, size: geometry.size.width)
                        .overlay {
                            RoundedRectangle(cornerRadius: geometry.size.width * 0.24, style: .continuous)
                                .strokeBorder(accent.color, lineWidth: current ? 2.5 : 0)
                        }
                        .overlay(alignment: .bottomTrailing) {
                            if waiting {
                                ProgressView().controlSize(.small).padding(6)
                                    .background(.ultraThinMaterial, in: .circle).padding(6)
                            } else if current {
                                Image(systemName: spot.playing ? "waveform" : "pause.fill")
                                    .lugnIcon(Icon.small, weight: .semibold)
                                    .symbolEffect(.variableColor.iterative, isActive: spot.playing)
                                    .foregroundStyle(accent.contrast(with: RGB(0xFFFFFF)) < 3 ? RGB(0x1A1208).color : .white)
                                    .frame(width: 28, height: 28)
                                    .background(accent.color, in: .circle)
                                    .padding(6)
                            }
                        }
                }
                .aspectRatio(1, contentMode: .fit)
                Text(verbatim: playlist.name)
                    .lugnStyle(.value)
                    .foregroundStyle(current ? LugnColor.ink : LugnColor.ink2)
                    .lineLimit(1)
            }
            .contentShape(.rect)
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!enabled)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: playlist.name))
        .accessibilityValue(current ? Text("Spelas") : Text(verbatim: ""))
        .accessibilityHint(Text("Spelar listan"))
        .accessibilityAddTraits(current ? .isSelected : [])
    }

    private func playlistRow(_ playlist: SpotifyPlaylist) -> some View {
        let current = live && spot.context?.uri == playlist.uri
        return Button {
            play(SpotifyPlayRequest(uri: playlist.uri, place: SpotifyPlayback.place(spot)))
        } label: {
            HStack(spacing: 12) {
                RemoteCover(artwork: playlist.artwork, seed: playlist.name, size: 44)
                Text(verbatim: playlist.name)
                    .lugnStyle(.name)
                    .foregroundStyle(LugnColor.ink)
                    .lineLimit(1)
                Spacer(minLength: Space.x1)
                if waiting(for: playlist.uri) {
                    ProgressView().controlSize(.small)
                } else if current {
                    Image(systemName: spot.playing ? "waveform" : "pause.fill")
                        .lugnIcon(Icon.small, weight: .semibold)
                        .foregroundStyle(accent.color)
                }
            }
            .padding(.vertical, 6)
            .frame(minHeight: Space.hit)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: playlist.name))
        .accessibilityValue(current ? Text("Spelas") : Text(verbatim: ""))
        .accessibilityHint(Text("Spelar listan"))
        .accessibilityAddTraits(current ? [.isSelected, .isButton] : .isButton)
    }

    // MARK: Recent

    private var recent: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Senast"))
            VStack(spacing: 0) {
                ForEach(Array(spotify.recent.prefix(5).enumerated()), id: \.element.id) { index, entry in
                    if index > 0 { RowDivider() }
                    Button {
                        play(SpotifyPlayback.again(entry, spot: spot))
                    } label: {
                        SpotifyTrackRow(track: entry.track, waiting: waiting(for: entry.contextUri ?? entry.track.uri, offset: entry.track.uri))
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled)
                    .accessibilityHint(Text("Spelar igen"))
                    .contextMenu {
                        if live {
                            Button { store.send(.queueSpotify(target.id, uri: entry.track.uri)) } label: {
                                Label { Text("Spela härnäst") } icon: { Image(systemName: "text.line.first.and.arrowtriangle.forward") }
                            }
                        }
                    }
                }
            }
            .lampCard()
        }
    }

    // MARK: Playing

    private func play(_ request: SpotifyPlayRequest) {
        store.send(.playSpotify(target.id, request))
    }

    /// Whether a play of `uri` (from `offset`) is on its way.
    private func waiting(for uri: String, offset: String? = nil) -> Bool {
        guard let pending = store.pending(.preset(target.id)), !pending.phase.isTerminal,
              case let .playSpotify(_, request) = pending.command
        else { return false }
        return request.uri == uri && (offset == nil || request.offsetUri == offset)
    }
}

/// Where music the phone starts plays, and how to play a recent track again.
enum SpotifyPlayback {
    /// The player, unless Spotify already plays on the computer: then it
    /// stays there. Music is never forced off the computer.
    static func place(_ spot: SpotifyTarget?) -> SpotifyPlace {
        guard let spot, spot.placement == .computer, spot.canPlayOn.computer else { return .speaker }
        return .computer
    }

    /// The track in the list it came from, else the track alone.
    static func again(_ entry: SpotifyRecent, spot: SpotifyTarget?) -> SpotifyPlayRequest {
        if let context = entry.contextUri {
            return SpotifyPlayRequest(uri: context, place: place(spot), offsetUri: entry.track.uri)
        }
        return SpotifyPlayRequest(uri: entry.track.uri, place: place(spot))
    }

    /// Whether the page offers the speaker/computer switch: the computer can
    /// play, or Spotify plays somewhere other than the player.
    static func offersPlace(_ spot: SpotifyTarget) -> Bool {
        guard spot.placement != nil else { return false }
        return spot.canPlayOn.computer || spot.placement != .speaker
    }
}

/// One track: the small cover, the title and who made it.
struct SpotifyTrackRow: View {
    let track: SpotifyTrack
    var waiting = false

    var body: some View {
        HStack(spacing: 12) {
            RemoteCover(artwork: track.artwork, seed: track.album ?? track.title, size: 44)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: track.title)
                    .lugnStyle(.name)
                    .foregroundStyle(LugnColor.ink)
                if !track.artists.isEmpty {
                    Text(verbatim: track.artistLine)
                        .lugnStyle(.value)
                        .foregroundStyle(LugnColor.ink2)
                }
            }
            .lineLimit(1)
            Spacer(minLength: Space.x1)
            if waiting { ProgressView().controlSize(.small) }
        }
        .padding(.vertical, 6)
        .frame(minHeight: Space.hit)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

private struct RowDivider: View {
    var body: some View {
        Rectangle().fill(.surfaceEdge).frame(height: 1).padding(.leading, 56)
    }
}

// MARK: Where it plays

/// The player or the computer, as two chips. Only a tap moves the music.
struct SpotifyPlaceSwitch: View {
    @Environment(RoomStore.self) private var store
    let target: MusicTargetView
    let spot: SpotifyTarget
    let accent: RGB
    let enabled: Bool

    var body: some View {
        let asked: SpotifyPlace? = {
            guard let pending = store.pending(.place(target.id)), !pending.phase.isFailed,
                  case let .transferSpotify(_, place) = pending.command else { return nil }
            return place
        }()
        let current: SpotifyPlace? = asked ?? (spot.placement == .computer ? .computer : spot.placement == .speaker ? .speaker : nil)
        let chips = Group {
            chip(.speaker, name: Text(verbatim: Copy.playerName(target)), symbol: "hifispeaker.fill", current: current, reach: spot.canPlayOn.speaker)
            if spot.canPlayOn.computer || spot.placement == .computer {
                chip(.computer, name: Text("Datorn"), symbol: "desktopcomputer", current: current, reach: spot.canPlayOn.computer)
            }
        }
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.x1) { chips }
            VStack(spacing: Space.x1) { chips }
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: .trailing) { PhaseGlyph(command: store.pending(.place(target.id))) }
        .haptic(.choice, trigger: current)
    }

    private func chip(_ place: SpotifyPlace, name: Text, symbol: String, current: SpotifyPlace?, reach: Bool) -> some View {
        let chosen = current == place
        return Button {
            guard !chosen else { return }
            store.send(.transferSpotify(target.id, to: place))
        } label: {
            Label { name } icon: { Image(systemName: symbol).lugnIcon(Icon.small) }
                .lugnStyle(.value)
                .foregroundStyle(chosen ? LugnColor.ink : LugnColor.ink2)
                .lineLimit(1)
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .padding(.vertical, 4)
                .lugnChip(chosen: chosen, tint: accent)
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!enabled || (!reach && !chosen))
        .opacity(reach || chosen ? 1 : 0.45)
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityHint(chosen ? Text(verbatim: "") : Text("Flyttar musiken hit"))
    }
}

// MARK: Status

extension Copy {
    /// Why Spotify cannot be read right now; nil while connected.
    static func spotifyStatus(_ status: SpotifyStatus) -> Text? {
        switch status {
        case .connected: nil
        case .starting: Text("Ansluter till Spotify")
        case .unauthorized: Text("Spotify behöver loggas in igen")
        case .limited: Text("Spotify ber Lugn vänta")
        case .unavailable, .unknown: Text("Spotify svarar inte")
        }
    }
}
