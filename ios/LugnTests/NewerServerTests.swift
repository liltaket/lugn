import Foundation
import LugnKit
import Testing

/// Sections a newer server adds, the v1 commands the redesigned screens use
/// (source, fade, switch), and the volume document's typed fields.
@Suite("Newer server and v1 commands")
struct NewerServerTests {
    // MARK: Unknown sections

    @Test("Today's state has no unknown sections")
    func noneToday() throws {
        let state = try TestFixtures.serverState()
        #expect(state.unknownSections.isEmpty)
        #expect(!state.hasSection("airPurifier"))
    }

    @Test("An unknown top-level section is kept, survives encoding, and null is no section")
    func keptAndRoundTripped() throws {
        var json = try TestFixtures.text("api/state.json")
        let brace = try #require(json.lastIndex(of: "}"))
        json.replaceSubrange(brace...brace, with: #", "airPurifier": {"on": true}, "blinds": null}"#)
        let state = try JSONDecoder.lugn().decode(StateView.self, from: Data(json.utf8))
        #expect(state.hasSection("airPurifier"))
        #expect(state.unknownSections["airPurifier"]?["on"] == true)
        #expect(!state.hasSection("blinds"), "null is not a section")
        #expect(!state.hasSection("switches"), "a typed section is not unknown")
        let again = try JSONDecoder.lugn().decode(StateView.self, from: JSONEncoder.lugn().encode(state))
        #expect(again == state, "a cached copy keeps it")
    }

    @Test("A patch with an unknown section replaces only that section")
    func patchReplacesUnknown() throws {
        var state = try TestFixtures.serverState()
        state.unknownSections = ["airPurifier": ["on": false], "other": 1]
        let json = #"{"instanceId":"\#(state.instanceId)","revision":\#(state.revision + 1),"generatedAt":1,"sections":{"airPurifier":{"on":true}}}"#
        let patch = try JSONDecoder.lugn().decode(StatePatch.self, from: Data(json.utf8))
        #expect(patch.sections.names == ["airPurifier"])
        let next = try #require(state.applying(patch))
        #expect(next.unknownSections["airPurifier"]?["on"] == true)
        #expect(next.unknownSections["other"] == 1)
        #expect(next.lighting == state.lighting)
    }

    // MARK: Commands

    @Test("Source, fade and switch use the contract's names and inputs")
    func wire() {
        let room: MusicTargetID = "music.room"
        #expect(RoomCommand.selectSource(room, "Optical").wire == ("music.selectSource", ["target": "music.room", "source": "Optical"]))
        #expect(RoomCommand.fadeVolume(room, level: 0, seconds: 30).wire == ("music.fadeVolume", ["target": "music.room", "volume": 0, "durationMs": 30000]))
        #expect(RoomCommand.fadeVolume(room, level: 1.4, seconds: 500).wire.input == ["target": "music.room", "volume": 1, "durationMs": 120_000], "clamped to the contract")
        #expect(RoomCommand.cancelFade(room).wire == ("music.cancelFade", ["target": "music.room"]))
        #expect(RoomCommand.setSwitch("switch.window_candles", on: true).wire == ("switch.set", ["target": "switch.window_candles", "state": true]))
    }

    @Test("A source and a preset share a slot; a fade has its own")
    func slots() {
        let room: MusicTargetID = "music.room"
        #expect(RoomCommand.selectSource(room, "Spotify").slot == RoomCommand.playPreset(room, .optical).slot)
        #expect(RoomCommand.fadeVolume(room, level: 0, seconds: 30).slot == RoomCommand.cancelFade(room).slot)
        #expect(RoomCommand.fadeVolume(room, level: 0, seconds: 30).slot != RoomCommand.setVolume(room, level: 0).slot)
        #expect(RoomCommand.fadeVolume(room, level: 0, seconds: 30).confirmsOnAcceptance)
        #expect(!RoomCommand.setSwitch("switch.a", on: true).confirmsOnAcceptance, "the switches section shows it")
    }

    @Test("A source is confirmed when the player reports it")
    func sourceSatisfied() throws {
        var state = try TestFixtures.evening()
        #expect(RoomCommand.selectSource("music.room", "spotify").isSatisfied(by: state))
        state.music.targets[0].observed.source = "Optical"
        #expect(!RoomCommand.selectSource("music.room", "Spotify").isSatisfied(by: state))
    }

    // MARK: Volume document

    @Test("The volume document's fields read, write and keep the rest")
    func volumeDocument() throws {
        let view = try #require(TestFixtures.evening().settings?.musicVolume)
        var settings = view.settings
        #expect(settings.baseVolume(for: "music.room") == 0.32)
        #expect(settings.baseVolume(for: "music.badrum") == MusicVolumeSettings.defaultBaseVolume)
        #expect(settings.personOffset == -0.1)
        #expect(settings.minimum == 0.05)
        #expect(settings.maximum == 0.8)
        settings.setBaseVolume(0.4, for: "music.badrum")
        settings.personOffset = 0.3
        settings.maximum = 1.5
        #expect(settings.baseVolume(for: "music.badrum") == 0.4)
        #expect(settings.baseVolume(for: "music.room") == 0.32, "other players keep theirs")
        #expect(settings.personOffset == 0, "never above 0")
        #expect(settings.maximum == 1)
        #expect(settings.fields["dailyCurve"] == view.settings.fields["dailyCurve"])
    }
}
