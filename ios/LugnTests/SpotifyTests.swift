import Foundation
@testable import Lugn
import LugnKit
import Testing

/// `state.spotify` and the music commands: the server's fixture, Exempel's
/// example, the wire format, where music plays, and the mock's answers.
@Suite("Spotify")
struct SpotifyTests {
    private let room = MusicTargetID(rawValue: "music.room")

    @Test("The server's fixture decodes exactly and in full")
    func serverFixture() throws {
        #expect(try roundTripDifference(StateView.self, "api/state-spotify.json") == nil)
        let state = try TestFixtures.library.decode(StateView.self, "api/state-spotify.json")
        let spotify = try #require(state.spotify)
        #expect(spotify.status == .connected)
        #expect(state.unknownSections["spotify"] == nil, "a typed section is not unknown")
        let target = try #require(spotify.target(room))
        #expect(target.placement == .speaker && target.active && target.playing)
        #expect(target.device == SpotifyDevice(name: "Rummet", type: .speaker))
        let track = try #require(target.track)
        #expect(track.title == "Exempelspår" && track.artistLine == "Exempelartist")
        #expect(track.duration == 204)
        #expect(track.artwork?.thumbnailUrl?.host() == "i.scdn.co")
        #expect(target.context?.kind == .playlist && target.context?.name == "Kvällslista")
        #expect(target.context?.artwork?.mosaicUrls?.count == 4)
        #expect(target.queue.map(\.title) == ["Nästa spår", "Tredje spåret"])
        #expect(target.queue.first?.artistLine == "Exempelartist, Gäst")
        #expect(target.repeat == .off && !target.shuffle)
        #expect(target.canPlayOn == SpotifyReach(speaker: true, computer: false))
        #expect(spotify.recent.first?.contextUri == "spotify:playlist:0000000000000000000p01")
        #expect(spotify.playlists.map(\.name) == ["Kvällslista", "Morgon"])
        #expect(spotify.playlists.last?.artwork?.mosaicUrls == nil)
    }

    @Test("Without Spotify the section is null; an unreadable one never blanks the room")
    func nullAndUnreadable() throws {
        #expect(try TestFixtures.serverState().spotify == nil)
        var json = try TestFixtures.text("api/state-spotify.json")
        json = json.replacingOccurrences(of: #""status": "connected""#, with: #""status": 7"#)
        let broken = try JSONDecoder.lugn().decode(StateView.self, from: Data(json.utf8))
        #expect(broken.spotify == nil)
        #expect(broken.music.primary != nil)
    }

    @Test("New server values degrade instead of failing")
    func lenient() throws {
        let json = """
        {"status": "sleeping", "targets": [{"id": "music.room", "placement": "car", "active": false, "device": null,
          "playing": false, "track": null, "progress": null, "context": null, "shuffle": false, "repeat": "forever",
          "queue": [], "canPlayOn": {"speaker": true, "computer": false}}, {"id": 3}], "recent": [], "playlists": []}
        """
        let view = try JSONDecoder.lugn().decode(SpotifyView.self, from: Data(json.utf8))
        #expect(view.status == .unknown)
        #expect(view.targets.count == 1, "the unreadable entry is left out")
        #expect(view.targets.first?.placement == .unknown)
        #expect(view.targets.first?.repeat == .off)
    }

    @Test("The position runs on while playing and stops at the end")
    func position() {
        let observed = Date(timeIntervalSince1970: 1_000)
        var target = SpotifyTarget(
            id: room, active: true, playing: true,
            track: SpotifyTrack(uri: "spotify:track:0000000000000000000001", title: "Spår", durationMs: 100_000),
            progress: SpotifyProgress(positionMs: 40_000, observedAt: observed)
        )
        #expect(target.position(at: observed.addingTimeInterval(5)) == 45)
        #expect(target.position(at: observed.addingTimeInterval(500)) == 100)
        #expect(target.position(at: observed.addingTimeInterval(-5)) == 40, "a sample from the future does not run backwards")
        target.playing = false
        #expect(target.position(at: observed.addingTimeInterval(30)) == 40)
    }

    @Test("Wire format follows the contract")
    func wire() {
        let play = RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: "spotify:playlist:0000000000000000000p01", offsetUri: "spotify:track:0000000000000000000001")).wire
        #expect(play.command == "music.playSpotify")
        #expect(play.input == [
            "target": "music.room",
            "uri": "spotify:playlist:0000000000000000000p01",
            "where": "speaker",
            "offsetUri": "spotify:track:0000000000000000000001",
        ])
        let computer = RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: "spotify:album:0000000000000000000a01", place: .computer, shuffle: true)).wire
        #expect(computer.input["where"] == "computer" && computer.input["shuffle"] == true)
        #expect(RoomCommand.queueSpotify(room, uri: "spotify:track:0000000000000000000002").wire.input["uri"] == "spotify:track:0000000000000000000002")
        #expect(RoomCommand.setShuffle(room, true).wire.command == "music.setShuffle")
        #expect(RoomCommand.setShuffle(room, true).wire.input["enabled"] == true)
        #expect(RoomCommand.setRepeat(room, .track).wire.input["mode"] == "track")
        let transfer = RoomCommand.transferSpotify(room, to: .computer).wire
        #expect(transfer.command == "music.transferSpotify")
        #expect(transfer.input == ["target": "music.room", "to": "computer", "play": true])
        #expect(RoomCommand.skipTrack(room, .previous).wire.input == ["target": "music.room", "step": "previous"])
        #expect(RoomCommand.seek(room, seconds: 61.6).wire.input["positionSeconds"] == 62)
        #expect(RoomCommand.seek(room, seconds: -3).wire.input["positionSeconds"] == 0)
    }

    @Test("Repeat steps off, list, track")
    func repeatCycle() {
        #expect(SpotifyRepeat.off.next == .context)
        #expect(SpotifyRepeat.context.next == .track)
        #expect(SpotifyRepeat.track.next == .off)
    }

    @Test("Music the phone starts plays on the player, unless Spotify already plays on the computer")
    @MainActor
    func placement() {
        var spot = SpotifyTarget(id: room, placement: .speaker, active: true, canPlayOn: SpotifyReach(speaker: true, computer: true))
        #expect(SpotifyPlayback.place(nil) == .speaker)
        #expect(SpotifyPlayback.place(spot) == .speaker)
        spot.placement = .computer
        #expect(SpotifyPlayback.place(spot) == .computer, "never forced off the computer")
        spot.canPlayOn.computer = false
        #expect(SpotifyPlayback.place(spot) == .speaker)
        spot.placement = .elsewhere
        #expect(SpotifyPlayback.place(spot) == .speaker)

        let entry = SpotifyRecent(track: SpotifyTrack(uri: "spotify:track:0000000000000000000004", title: "Förra"), playedAt: Date(), contextUri: "spotify:playlist:0000000000000000000p01")
        #expect(SpotifyPlayback.again(entry, spot: nil) == SpotifyPlayRequest(uri: "spotify:playlist:0000000000000000000p01", offsetUri: "spotify:track:0000000000000000000004"))
        let alone = SpotifyRecent(track: entry.track, playedAt: Date())
        #expect(SpotifyPlayback.again(alone, spot: nil) == SpotifyPlayRequest(uri: "spotify:track:0000000000000000000004"))
    }

    @Test("The place switch shows only when there is somewhere else to play")
    @MainActor
    func offersPlace() {
        var spot = SpotifyTarget(id: room, placement: .speaker, active: true, canPlayOn: SpotifyReach(speaker: true, computer: false))
        #expect(!SpotifyPlayback.offersPlace(spot))
        spot.canPlayOn.computer = true
        #expect(SpotifyPlayback.offersPlace(spot))
        spot.canPlayOn.computer = false
        spot.placement = .computer
        #expect(SpotifyPlayback.offersPlace(spot), "so it can come back to the player")
        spot.placement = nil
        #expect(!SpotifyPlayback.offersPlace(spot), "no session")
    }

    @Test("A play settles when the room shows the list; shuffle, repeat and place from state")
    func satisfaction() throws {
        var state = try TestFixtures.library.decode(StateView.self, "api/state-spotify.json")
        let list = "spotify:playlist:0000000000000000000p01"
        #expect(RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: list)).isSatisfied(by: state))
        #expect(!RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: "spotify:playlist:0000000000000000000p02")).isSatisfied(by: state))
        #expect(RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: list, offsetUri: "spotify:track:0000000000000000000001")).isSatisfied(by: state))
        #expect(!RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: list, offsetUri: "spotify:track:0000000000000000000004")).isSatisfied(by: state))
        #expect(RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: "spotify:track:0000000000000000000001")).isSatisfied(by: state))
        #expect(RoomCommand.transferSpotify(room, to: .speaker).isSatisfied(by: state))
        #expect(!RoomCommand.transferSpotify(room, to: .computer).isSatisfied(by: state))
        #expect(RoomCommand.setShuffle(room, false).isSatisfied(by: state))
        #expect(!RoomCommand.setRepeat(room, .track).isSatisfied(by: state))
        state.spotify?.targets[0].repeat = .track
        #expect(RoomCommand.setRepeat(room, .track).isSatisfied(by: state))
        #expect(RoomCommand.skipTrack(room, .next).confirmsOnAcceptance)
        #expect(!RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: list)).confirmsOnAcceptance)
        #expect(RoomCommand.setShuffle(room, true).slot == .shuffle(room))
        #expect(RoomCommand.playSpotify(room, SpotifyPlayRequest(uri: list)).slot == RoomCommand.playPreset(room, .spotifyDJ).slot, "both choose what plays")
    }

    @Test("A patch replaces Spotify, and null takes it away")
    func patch() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-spotify.json")
        func make(_ sections: String) throws -> StatePatch {
            let json = #"{"instanceId": "\#(state.instanceId)", "revision": \#(state.revision), "generatedAt": 1794853801000, "sections": \#(sections)}"#
            return try JSONDecoder.lugn().decode(StatePatch.self, from: Data(json.utf8))
        }
        let null = try make(#"{"spotify": null}"#)
        #expect(null.sections.names == ["spotify"])
        let cleared = try #require(state.applying(null))
        #expect(cleared.spotify == nil)
        let unchanged = try #require(state.applying(make("{}")))
        #expect(unchanged.spotify == state.spotify)
    }

    @Test("Exempel plays a list on the player, with a queue, playlists and recent tracks")
    func exampleData() throws {
        let state = try TestFixtures.evening()
        let spotify = try #require(state.spotify)
        let target = try #require(spotify.target(room))
        #expect(target.active && target.playing)
        #expect(target.track?.title == state.music.primary?.observed.title)
        #expect(target.context?.name == "Kvällsljud")
        #expect(target.queue.count == 4)
        #expect(target.canPlayOn.computer, "the example shows the place switch")
        #expect(spotify.playlists.count == 6)
        #expect(!spotify.recent.isEmpty)
        #expect(spotify.target(MusicTargetID(rawValue: "music.badrum")) == nil, "AirPlay only")
        #expect([target.track].compactMap(\.self).allSatisfy { $0.artwork == nil }, "the example never fetches covers")
    }

    @Test("Mock: a playlist starts from the top, now; next takes the queue; place and shuffle follow")
    @MainActor
    func mock() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        let list = "spotify:playlist:0000000000000000000m02"
        store.send(.playSpotify(room, SpotifyPlayRequest(uri: list)))
        #expect(await waitUntil { store.snapshot?.spotify?.target(room)?.context?.uri == list })
        let started = try #require(store.snapshot?.spotify?.target(room))
        let position = try #require(started.position(at: Date()))
        #expect(position < 2, "a new list starts at the top")
        #expect(store.snapshot?.music.primary?.observed.title == started.track?.title)

        let next = started.queue.first?.title
        store.send(.skipTrack(room, .next))
        #expect(await waitUntil { store.snapshot?.spotify?.target(room)?.track?.title == next })

        store.send(.setShuffle(room, true))
        #expect(await waitUntil { store.snapshot?.spotify?.target(room)?.shuffle == true })
        store.send(.transferSpotify(room, to: .computer))
        #expect(await waitUntil { store.snapshot?.spotify?.target(room)?.placement == .computer })

        store.send(.setPlayback(room, playing: false))
        #expect(await waitUntil { store.snapshot?.spotify?.target(room)?.playing == false })
        store.stop()
    }

    @Test("Mock: the computer is refused when it cannot play, and the page can say why")
    @MainActor
    func mockRefusal() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant(.busy))
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        let id = store.send(.playSpotify(room, SpotifyPlayRequest(uri: "spotify:playlist:0000000000000000000m01")))
        #expect(await waitUntil { store.pending(.preset(room))?.phase.isTerminal == true })
        #expect(store.pending(.preset(room))?.id == id)
        #expect(store.pending(.preset(room))?.phase == .failed(.serverFailed(reason: "spotify_unavailable")))
        store.stop()
    }
}
