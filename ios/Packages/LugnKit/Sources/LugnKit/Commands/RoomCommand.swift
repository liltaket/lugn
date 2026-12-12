import Foundation

/// Godnatt / God morgon request (`routines.bedtime`).
public struct BedtimeRequest: Sendable, Equatable {
    public enum Action: String, Sendable {
        /// Start the evening fade now and save the morning choice.
        case start
        /// Save the morning choice without starting the evening.
        case plan
        /// Remove the planned morning.
        case clear
        /// Start God morgon now.
        case morning
    }

    public enum Mode: String, Sendable {
        case auto, button
        /// Evening only, no morning (`"none"` on the wire).
        case noMorning = "none"
    }

    public var action: Action
    /// "HH:mm" (start/plan only).
    public var wakeTime: String?
    public var mode: Mode?
    public var music: Bool
    /// `routines.generation` the request is based on.
    public var expectedGeneration: String
    /// Bedtime's own idempotency key (separate from the command requestId).
    public var requestId: String

    public init(action: Action, wakeTime: String? = nil, mode: Mode? = nil, music: Bool = false, expectedGeneration: String, requestId: String = UUID().uuidString.lowercased()) {
        self.action = action
        self.wakeTime = wakeTime
        self.mode = mode
        self.music = music
        self.expectedGeneration = expectedGeneration
        self.requestId = requestId
    }
}

public enum RoutineAction: String, Sendable {
    case start, cancel, snooze, skip
}

public enum SuggestionResponse: String, Sendable {
    case accept, reject, dismiss
}

/// An intent the app can express. The server owns ownership, retries and
/// device behaviour; the app asks and then watches the room.
public enum RoomCommand: Sendable, Equatable {
    case activateScene(SceneID)
    case reapplyScene
    case setLightPower(LightID, on: Bool)
    case setLightBrightness(LightID, percent: Int)
    /// Colour temperature or colour for one lamp (`lighting.set`, target scope).
    case setLightColour(LightID, LightColour)
    case setPlayback(MusicTargetID, playing: Bool)
    case setVolume(MusicTargetID, level: Double)
    case playPreset(MusicTargetID, MusicPreset)
    /// One of the player's `allowedSources` (`music.selectSource`).
    case selectSource(MusicTargetID, String)
    /// Glide to `level` (0–1) over `seconds` (1–120, `music.fadeVolume`).
    case fadeVolume(MusicTargetID, level: Double, seconds: Int)
    case cancelFade(MusicTargetID)
    case setVolumeMode(MusicTargetID, VolumeMode)
    /// The next or previous track, whatever the player plays (`music.skipTrack`).
    case skipTrack(MusicTargetID, TrackStep)
    /// Jump within the track (`music.seek`).
    case seek(MusicTargetID, seconds: Double)
    /// A playlist, album or track from Spotify (`music.playSpotify`). It
    /// plays on the player unless the request names the computer.
    case playSpotify(MusicTargetID, SpotifyPlayRequest)
    /// A track after the current one (`music.queueSpotify`); never moves the music.
    case queueSpotify(MusicTargetID, uri: String)
    case setShuffle(MusicTargetID, Bool)
    case setRepeat(MusicTargetID, SpotifyRepeat)
    /// Moves Spotify to the player or the computer and keeps it playing
    /// (`music.transferSpotify`).
    case transferSpotify(MusicTargetID, to: SpotifyPlace)
    /// A configured on/off switch (`switch.set`), such as a window candle.
    case setSwitch(String, on: Bool)
    case bedtime(BedtimeRequest)
    case routine(RoutineID, RoutineAction)
    case respondToSuggestion(id: String, SuggestionResponse)
    /// Corrects the doorway sensor's person count (0–10). 0 empties the room,
    /// which turns its lights off like any confirmed-empty room.
    case setPersonCount(Int)

    /// Commands in the same slot supersede each other.
    public var slot: CommandSlot {
        switch self {
        case .activateScene, .reapplyScene: .scene
        case let .setLightPower(id, _): .lightPower(id)
        case let .setLightBrightness(id, _): .lightBrightness(id)
        case let .setLightColour(id, _): .lightColour(id)
        case let .setPlayback(id, _): .playback(id)
        case let .setVolume(id, _): .volume(id)
        // A preset and a source both choose what plays.
        case let .playPreset(id, _), let .selectSource(id, _): .preset(id)
        case let .fadeVolume(id, _, _), let .cancelFade(id): .fade(id)
        case let .setSwitch(id, _): .switchPower(id)
        case let .setVolumeMode(id, _): .volumeMode(id)
        case let .skipTrack(id, _): .track(id)
        case let .seek(id, _): .seek(id)
        // Like a preset, a playlist chooses what plays.
        case let .playSpotify(id, _): .preset(id)
        case let .queueSpotify(id, _): .queue(id)
        case let .setShuffle(id, _): .shuffle(id)
        case let .setRepeat(id, _): .repeatMode(id)
        case let .transferSpotify(id, _): .place(id)
        case .bedtime: .bedtime
        case let .routine(id, _): .routine(id)
        case let .respondToSuggestion(id, _): .suggestion(id)
        case .setPersonCount: .personCount
        }
    }

    /// The contract's `command` name and `input` object.
    public var wire: (command: String, input: JSONValue) {
        switch self {
        case let .activateScene(id):
            return ("lighting.activateScene", ["sceneId": .string(id.rawValue)])
        case .reapplyScene:
            return ("lighting.reapplyScene", [:])
        case let .setLightPower(id, on):
            return ("lighting.set", ["target": .string(id.rawValue), "values": ["power": .bool(on)]])
        case let .setLightBrightness(id, percent):
            return ("lighting.set", ["target": .string(id.rawValue), "values": ["power": true, "brightness": .number(Double(percent))]])
        case let .setLightColour(id, colour):
            let values: JSONValue = switch colour {
            case let .kelvin(k): ["power": true, "colorTemperature": .number(Double(k))]
            case let .rgb(r, g, b): ["power": true, "rgb": .array([.number(Double(r)), .number(Double(g)), .number(Double(b))])]
            }
            return ("lighting.set", ["target": .string(id.rawValue), "values": values, "temperatureScope": "target"])
        case let .setPlayback(id, playing):
            return (playing ? "music.play" : "music.pause", ["target": .string(id.rawValue)])
        case let .setVolume(id, level):
            return ("music.setVolume", ["target": .string(id.rawValue), "volume": .number(level)])
        case let .playPreset(id, preset):
            return ("music.playPreset", ["target": .string(id.rawValue), "preset": .string(preset.rawValue)])
        case let .selectSource(id, source):
            return ("music.selectSource", ["target": .string(id.rawValue), "source": .string(source)])
        case let .fadeVolume(id, level, seconds):
            let volume = min(max(level, 0), 1)
            let duration = min(max(seconds, 1), 120) * 1000
            return ("music.fadeVolume", ["target": .string(id.rawValue), "volume": .number(volume), "durationMs": .number(Double(duration))])
        case let .cancelFade(id):
            return ("music.cancelFade", ["target": .string(id.rawValue)])
        case let .setSwitch(id, on):
            return ("switch.set", ["target": .string(id), "state": .bool(on)])
        case let .setVolumeMode(id, mode):
            return ("music.setVolumeAuthority", ["target": .string(id.rawValue), "mode": .string(mode.rawValue)])
        case let .skipTrack(id, step):
            return ("music.skipTrack", ["target": .string(id.rawValue), "step": .string(step.rawValue)])
        case let .seek(id, seconds):
            return ("music.seek", ["target": .string(id.rawValue), "positionSeconds": .number(max(0, seconds.rounded()))])
        case let .playSpotify(id, request):
            var input: [String: JSONValue] = [
                "target": .string(id.rawValue),
                "uri": .string(request.uri),
                "where": .string(request.place.rawValue),
            ]
            if let offset = request.offsetUri { input["offsetUri"] = .string(offset) }
            if let shuffle = request.shuffle { input["shuffle"] = .bool(shuffle) }
            return ("music.playSpotify", .object(input))
        case let .queueSpotify(id, uri):
            return ("music.queueSpotify", ["target": .string(id.rawValue), "uri": .string(uri)])
        case let .setShuffle(id, enabled):
            return ("music.setShuffle", ["target": .string(id.rawValue), "enabled": .bool(enabled)])
        case let .setRepeat(id, mode):
            return ("music.setRepeat", ["target": .string(id.rawValue), "mode": .string(mode.rawValue)])
        case let .transferSpotify(id, place):
            return ("music.transferSpotify", ["target": .string(id.rawValue), "to": .string(place.rawValue), "play": true])
        case let .bedtime(request):
            var input: [String: JSONValue] = [
                "action": .string(request.action.rawValue),
                "expectedGeneration": .string(request.expectedGeneration),
                "requestId": .string(request.requestId),
            ]
            if let wakeTime = request.wakeTime { input["wakeTime"] = .string(wakeTime) }
            if let mode = request.mode { input["mode"] = .string(mode.rawValue) }
            if request.action != .clear { input["music"] = .bool(request.music) }
            return ("routines.bedtime", .object(input))
        case let .routine(id, action):
            return ("routines.action", ["id": .string(id.rawValue), "action": .string(action.rawValue)])
        case let .respondToSuggestion(id, response):
            return ("suggestions.respond", ["id": .string(id), "action": .string(response.rawValue)])
        case let .setPersonCount(count):
            return ("presence.setCount", ["count": .number(Double(count))])
        }
    }

    /// Commands whose result the state view cannot show. Acceptance is the
    /// best confirmation available, so they settle as confirmed on accept.
    public var confirmsOnAcceptance: Bool {
        switch self {
        // A fade runs for up to two minutes.
        case .respondToSuggestion, .fadeVolume, .cancelFade: true
        // The page shows the new track, position or queue from state; the
        // acceptance is all the command itself can tell.
        case .skipTrack, .seek, .queueSpotify: true
        case let .routine(_, action): action == .snooze || action == .skip
        default: false
        }
    }

    /// Whether `state` shows this intent as achieved. Only consulted for
    /// states at or after the acceptance revision.
    public func isSatisfied(by state: StateView) -> Bool {
        switch self {
        case let .activateScene(id):
            return state.lighting.currentSceneId == id && state.lighting.isConverged
        case .reapplyScene:
            return state.lighting.isConverged
        case let .setLightPower(id, on):
            return state.lighting.lights.first { $0.id == id }?.observed.power == on
        case let .setLightBrightness(id, percent):
            guard let light = state.lighting.lights.first(where: { $0.id == id }) else { return false }
            return light.observed.power == true && light.observed.brightness == percent
        case let .setLightColour(id, colour):
            guard let light = state.lighting.lights.first(where: { $0.id == id }), light.observed.power == true else { return false }
            switch colour {
            case let .kelvin(k):
                guard let observed = light.observed.colorTemperature else { return false }
                return abs(observed - k) <= 100
            case let .rgb(r, g, b):
                guard let rgb = light.observed.rgb, rgb.count == 3 else { return false }
                return abs(rgb[0] - r) <= 8 && abs(rgb[1] - g) <= 8 && abs(rgb[2] - b) <= 8
            }
        case let .setPlayback(id, playing):
            let playback = state.music.targets.first { $0.id == id }?.observed.playback
            return playing ? playback == .playing : playback == .paused
        case let .setVolume(id, level):
            guard let volume = state.music.targets.first(where: { $0.id == id })?.observed.volume else { return false }
            return abs(volume - level) < 0.015
        case let .playPreset(id, preset):
            // The view has no "current preset"; infer from source + playing.
            guard let target = state.music.targets.first(where: { $0.id == id }), target.observed.playback == .playing,
                  let source = target.observed.source?.lowercased()
            else { return false }
            switch preset {
            case .spotifyDJ: return source.contains("spotify")
            case .optical: return source.contains("optical")
            case .unknown: return false
            }
        case let .selectSource(id, source):
            guard let observed = state.music.targets.first(where: { $0.id == id })?.observed.source else { return false }
            return observed.caseInsensitiveCompare(source) == .orderedSame
        case let .setSwitch(id, on):
            // A server without the switches section cannot show it: the
            // acceptance is the best confirmation then.
            guard let observed = state.switches?.first(where: { $0.id == id }) else { return true }
            return observed.on == on
        case .fadeVolume, .cancelFade:
            return false
        case let .setVolumeMode(id, mode):
            return state.music.targets.first { $0.id == id }?.volume?.mode == mode
        case .skipTrack, .seek, .queueSpotify:
            return false
        case let .playSpotify(id, request):
            // Spotify reports the list (or the track) a moment after it starts.
            guard let spotify = state.spotify?.target(id), spotify.active else { return false }
            if spotify.context?.uri == request.uri {
                return request.offsetUri == nil || spotify.track?.uri == request.offsetUri
            }
            return spotify.track?.uri == request.uri
        case let .transferSpotify(id, place):
            return state.spotify?.target(id)?.placement?.rawValue == place.rawValue
        case let .setShuffle(id, enabled):
            return state.spotify?.target(id)?.shuffle == enabled
        case let .setRepeat(id, mode):
            return state.spotify?.target(id)?.repeat == mode
        case let .bedtime(request):
            // Any accepted bedtime change writes a new routine generation.
            guard let generation = state.routines?.generation else { return false }
            return generation != request.expectedGeneration
        case let .routine(id, action):
            let running = state.routines?.running.contains { $0.routineId == id } ?? false
            switch action {
            case .start: return running
            case .cancel: return !running
            case .snooze, .skip: return false
            }
        case .respondToSuggestion:
            return false
        case let .setPersonCount(count):
            // 0 may pass through the exit grace before the room reads empty.
            if count == 0 { return state.presence.state == .confirmedEmpty || state.presence.personCount == 0 }
            return state.presence.state == .occupied && state.presence.personCount == count
        }
    }
}

public enum CommandSlot: Sendable, Hashable {
    case scene
    case lightPower(LightID)
    case lightBrightness(LightID)
    case lightColour(LightID)
    case playback(MusicTargetID)
    case volume(MusicTargetID)
    case preset(MusicTargetID)
    case volumeMode(MusicTargetID)
    case fade(MusicTargetID)
    /// Next or previous track.
    case track(MusicTargetID)
    case seek(MusicTargetID)
    case queue(MusicTargetID)
    case shuffle(MusicTargetID)
    case repeatMode(MusicTargetID)
    /// Where Spotify plays: the player or the computer.
    case place(MusicTargetID)
    case switchPower(String)
    case bedtime
    case routine(RoutineID)
    case suggestion(String)
    case personCount
}

/// A lamp's colour: a temperature (kelvin) or an sRGB colour (0–255).
public enum LightColour: Sendable, Equatable {
    case kelvin(Int)
    case rgb(Int, Int, Int)
}
