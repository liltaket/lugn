import Foundation

/// Lugn's read of the Spotify account (`state.spotify`, IOS-API § Spotify):
/// what each player plays, its queue, the account's recent tracks and
/// playlists. `nil` when Lugn has no Spotify. The last good read stays while
/// `status` is not `connected`.
public struct SpotifyView: Codable, Sendable, Equatable {
    public var status: SpotifyStatus
    /// One per music player with Spotify.
    public var targets: [SpotifyTarget]
    /// The account's last tracks, newest first (at most 10).
    public var recent: [SpotifyRecent]
    /// Own and followed playlists (at most 100).
    public var playlists: [SpotifyPlaylist]

    public init(status: SpotifyStatus, targets: [SpotifyTarget] = [], recent: [SpotifyRecent] = [], playlists: [SpotifyPlaylist] = []) {
        self.status = status
        self.targets = targets
        self.recent = recent
        self.playlists = playlists
    }

    enum CodingKeys: String, CodingKey {
        case status, targets, recent, playlists
    }

    /// An entry this app cannot read is left out rather than the whole section.
    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        status = try container.decode(SpotifyStatus.self, forKey: .status)
        targets = try container.decodeIfPresent(LenientArray<SpotifyTarget>.self, forKey: .targets)?.elements ?? []
        recent = try container.decodeIfPresent(LenientArray<SpotifyRecent>.self, forKey: .recent)?.elements ?? []
        playlists = try container.decodeIfPresent(LenientArray<SpotifyPlaylist>.self, forKey: .playlists)?.elements ?? []
    }

    /// The Spotify view of one music player.
    public func target(_ id: MusicTargetID) -> SpotifyTarget? {
        targets.first { $0.id == id }
    }
}

/// `connected`, or why the account cannot be read right now.
public enum SpotifyStatus: String, LenientEnum {
    case connected, starting
    /// Sign in again on the server.
    case unauthorized
    /// Spotify asked Lugn to wait.
    case limited
    case unavailable
    case unknown

    public static let fallback = SpotifyStatus.unknown
}

/// Where Spotify plays for a player.
public enum SpotifyPlacement: String, LenientEnum {
    /// The player's own Spotify device.
    case speaker
    /// The computer's Spotify app while the player is on the computer's input.
    case computer
    case elsewhere
    case unknown

    public static let fallback = SpotifyPlacement.unknown
}

public enum SpotifyDeviceType: String, LenientEnum {
    case computer, speaker, phone, other

    public static let fallback = SpotifyDeviceType.other
}

public enum SpotifyRepeat: String, LenientEnum {
    case off, context, track

    public static let fallback = SpotifyRepeat.off

    /// Off, then the list, then the track, then off again.
    public var next: SpotifyRepeat {
        switch self {
        case .off: .context
        case .context: .track
        case .track: .off
        }
    }
}

public enum SpotifyItemKind: String, LenientEnum {
    case track, episode, unknown

    public static let fallback = SpotifyItemKind.unknown
}

public enum SpotifyContextKind: String, LenientEnum {
    case playlist, album, artist, show, collection, other

    public static let fallback = SpotifyContextKind.other
}

/// Cover addresses on Spotify's public image host (`i.scdn.co`).
public struct SpotifyArtwork: Codable, Sendable, Equatable {
    /// About 640 px for a track, 300 px for a playlist mosaic.
    public var url: URL
    /// About 64 px, where Spotify offers one.
    public var thumbnailUrl: URL?
    /// A playlist without its own picture: four album covers, drawn 2×2.
    public var mosaicUrls: [URL]?

    public init(url: URL, thumbnailUrl: URL? = nil, mosaicUrls: [URL]? = nil) {
        self.url = url
        self.thumbnailUrl = thumbnailUrl
        self.mosaicUrls = mosaicUrls
    }

    /// The smallest picture that still looks sharp at `points` wide.
    public func best(for points: Double) -> URL {
        points <= 40 ? (thumbnailUrl ?? url) : url
    }
}

public struct SpotifyTrack: Codable, Sendable, Equatable, Identifiable {
    public var uri: String
    public var kind: SpotifyItemKind
    public var title: String
    public var artists: [String]
    public var album: String?
    public var durationMs: Int?
    public var artwork: SpotifyArtwork?

    public init(uri: String, kind: SpotifyItemKind = .track, title: String, artists: [String] = [], album: String? = nil, durationMs: Int? = nil, artwork: SpotifyArtwork? = nil) {
        self.uri = uri
        self.kind = kind
        self.title = title
        self.artists = artists
        self.album = album
        self.durationMs = durationMs
        self.artwork = artwork
    }

    public var id: String { uri }

    /// "Artist, Gäst".
    public var artistLine: String { artists.joined(separator: ", ") }

    public var duration: TimeInterval? { durationMs.map { Double($0) / 1000 } }
}

/// What a track plays from.
public struct SpotifyContext: Codable, Sendable, Equatable {
    public var uri: String
    public var kind: SpotifyContextKind
    public var name: String?
    public var artwork: SpotifyArtwork?

    public init(uri: String, kind: SpotifyContextKind, name: String? = nil, artwork: SpotifyArtwork? = nil) {
        self.uri = uri
        self.kind = kind
        self.name = name
        self.artwork = artwork
    }
}

public struct SpotifyDevice: Codable, Sendable, Equatable {
    public var name: String
    public var type: SpotifyDeviceType

    public init(name: String, type: SpotifyDeviceType) {
        self.name = name
        self.type = type
    }
}

/// The position at `observedAt`. The server does not resend a sample that
/// only moved as expected, so the phone runs the clock itself.
public struct SpotifyProgress: Codable, Sendable, Equatable {
    public var positionMs: Int
    public var observedAt: Date

    public init(positionMs: Int, observedAt: Date) {
        self.positionMs = positionMs
        self.observedAt = observedAt
    }
}

/// Whether `music.playSpotify` with that `where` reaches its device now.
public struct SpotifyReach: Codable, Sendable, Equatable {
    public var speaker: Bool
    public var computer: Bool

    public init(speaker: Bool, computer: Bool) {
        self.speaker = speaker
        self.computer = computer
    }
}

/// Spotify on one music player.
public struct SpotifyTarget: Codable, Sendable, Equatable, Identifiable {
    /// The music player (`music.targets[].id`).
    public var id: MusicTargetID
    /// `nil` without a session.
    public var placement: SpotifyPlacement?
    /// Spotify is what this player plays (placement speaker or computer).
    public var active: Bool
    public var device: SpotifyDevice?
    public var playing: Bool
    public var track: SpotifyTrack?
    public var progress: SpotifyProgress?
    public var context: SpotifyContext?
    public var shuffle: Bool
    public var `repeat`: SpotifyRepeat
    /// Next up (at most 10); empty unless `active`.
    public var queue: [SpotifyTrack]
    public var canPlayOn: SpotifyReach

    public init(id: MusicTargetID, placement: SpotifyPlacement? = nil, active: Bool = false, device: SpotifyDevice? = nil, playing: Bool = false, track: SpotifyTrack? = nil, progress: SpotifyProgress? = nil, context: SpotifyContext? = nil, shuffle: Bool = false, repeat: SpotifyRepeat = .off, queue: [SpotifyTrack] = [], canPlayOn: SpotifyReach = SpotifyReach(speaker: true, computer: false)) {
        self.id = id
        self.placement = placement
        self.active = active
        self.device = device
        self.playing = playing
        self.track = track
        self.progress = progress
        self.context = context
        self.shuffle = shuffle
        self.repeat = `repeat`
        self.queue = queue
        self.canPlayOn = canPlayOn
    }

    enum CodingKeys: String, CodingKey {
        case id, placement, active, device, playing, track, progress, context, shuffle, `repeat`, queue, canPlayOn
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(MusicTargetID.self, forKey: .id)
        placement = try container.decodeIfPresent(SpotifyPlacement.self, forKey: .placement)
        active = try container.decodeIfPresent(Bool.self, forKey: .active) ?? false
        device = try? container.decodeIfPresent(SpotifyDevice.self, forKey: .device)
        playing = try container.decodeIfPresent(Bool.self, forKey: .playing) ?? false
        track = try? container.decodeIfPresent(SpotifyTrack.self, forKey: .track)
        progress = try? container.decodeIfPresent(SpotifyProgress.self, forKey: .progress)
        context = try? container.decodeIfPresent(SpotifyContext.self, forKey: .context)
        shuffle = try container.decodeIfPresent(Bool.self, forKey: .shuffle) ?? false
        self.repeat = try container.decodeIfPresent(SpotifyRepeat.self, forKey: .repeat) ?? .off
        queue = try container.decodeIfPresent(LenientArray<SpotifyTrack>.self, forKey: .queue)?.elements ?? []
        canPlayOn = try container.decodeIfPresent(SpotifyReach.self, forKey: .canPlayOn) ?? SpotifyReach(speaker: false, computer: false)
    }

    /// Where the track is at `now`, in seconds: the sample plus the time
    /// since while playing, never past the track's end.
    public func position(at now: Date) -> TimeInterval? {
        guard let progress else { return nil }
        var seconds = Double(progress.positionMs) / 1000
        if playing { seconds += max(0, now.timeIntervalSince(progress.observedAt)) }
        if let duration = track?.duration { seconds = min(seconds, duration) }
        return max(0, seconds)
    }
}

/// A track the account played, and the list it came from.
public struct SpotifyRecent: Codable, Sendable, Equatable, Identifiable {
    public var track: SpotifyTrack
    public var playedAt: Date
    /// Play it again with this as `uri` and the track as `offsetUri`.
    public var contextUri: String?

    public init(track: SpotifyTrack, playedAt: Date, contextUri: String? = nil) {
        self.track = track
        self.playedAt = playedAt
        self.contextUri = contextUri
    }

    /// The same track can be played twice; the time tells them apart.
    public var id: String { "\(track.uri)@\(playedAt.timeIntervalSince1970)" }
}

public struct SpotifyPlaylist: Codable, Sendable, Equatable, Identifiable {
    public var uri: String
    public var name: String
    public var owner: String?
    public var trackCount: Int?
    public var artwork: SpotifyArtwork?

    public init(uri: String, name: String, owner: String? = nil, trackCount: Int? = nil, artwork: SpotifyArtwork? = nil) {
        self.uri = uri
        self.name = name
        self.owner = owner
        self.trackCount = trackCount
        self.artwork = artwork
    }

    public var id: String { uri }
}

/// Where `music.playSpotify` and `music.transferSpotify` send the music.
public enum SpotifyPlace: String, Sendable, Equatable {
    /// The player itself; the default, so music the phone starts plays in
    /// the room even when the computer is off.
    case speaker
    /// The computer's Spotify app; only offered when `canPlayOn.computer`.
    case computer
}

/// `music.playSpotify`'s input.
public struct SpotifyPlayRequest: Sendable, Equatable {
    /// A playlist, album, artist or show, or one track.
    public var uri: String
    public var place: SpotifyPlace
    /// A track in the list to start from.
    public var offsetUri: String?
    public var shuffle: Bool?

    public init(uri: String, place: SpotifyPlace = .speaker, offsetUri: String? = nil, shuffle: Bool? = nil) {
        self.uri = uri
        self.place = place
        self.offsetUri = offsetUri
        self.shuffle = shuffle
    }
}

/// `music.skipTrack`'s step.
public enum TrackStep: String, Sendable, Equatable {
    case next, previous
}
