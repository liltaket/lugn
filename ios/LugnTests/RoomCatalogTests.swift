import Foundation
@testable import Lugn
import LugnKit
import Testing

/// What the room screens are built from: Enheter's groups, Hem's actions,
/// a lamp's colour, a player's sources, the volume settings' choices, and
/// the sections a newer server adds.
@MainActor
@Suite("Room catalog")
struct RoomCatalogTests {
    // MARK: Enheter

    @Test("Enheter groups every device the example room has, in order")
    func groups() throws {
        let room = try TestFixtures.evening()
        let groups = DeviceCatalog.groups(room)
        #expect(groups.map(\.group) == [.light, .window, .sound, .screens, .computer, .printer, .plugs, .sensors, .routines])
        let items = Dictionary(uniqueKeysWithValues: groups.map { ($0.group, $0.items) })
        // lamp15's rear is part of its front's tile.
        #expect(items[.light]?.count == room.lighting.lights.count - 1)
        #expect(items[.sound] == room.music.targets.map { .page(.speaker($0.id)) })
        #expect(items[.screens]?.count == room.hubs?.count)
        #expect(items[.sensors] == [.page(.presence), .page(.air)])
        #expect(items[.routines]?.first == .page(.routine(.bedtimeNight)))
        #expect(items[.routines]?.contains(.page(.routine("bedtime-morning"))) == false, "God morgon belongs to Godnatt")
    }

    @Test("The window light and its season's switches form Fönster; other switches are plugs")
    func windowGroup() throws {
        let room = try TestFixtures.evening()
        #expect(DeviceCatalog.items(.window, in: room) == [.page(.windowLighting), .toggle("switch.christmas_tree"), .toggle("switch.window_candles")])
        #expect(DeviceCatalog.items(.plugs, in: room) == [.toggle("switch.desk_fan")])
    }

    @Test("A server without the window or switches shows no Fönster group")
    func noWindowFromAnOlderServer() throws {
        let room = try TestFixtures.serverState()
        #expect(room.settings?.window == nil)
        #expect(room.switches == [])
        #expect(DeviceCatalog.items(.window, in: room).isEmpty)
        #expect(DeviceCatalog.items(.plugs, in: room).isEmpty)

        var older = room
        older.switches = nil
        older.settings?.window = nil
        #expect(DeviceCatalog.groups(older).allSatisfy { $0.group != .window && $0.group != .plugs })
    }

    @Test("The server's window fixture: the window and both switches")
    func windowFixture() throws {
        let room = try TestFixtures.library.decode(StateView.self, "api/state-window.json")
        #expect(DeviceCatalog.items(.window, in: room) == [.page(.windowLighting), .toggle("switch.window_candles")])
        #expect(DeviceCatalog.items(.plugs, in: room) == [.toggle("switch.desk_fan")])
    }

    @Test("sceneLights decides whether a lamp takes colour")
    func colourFromSceneLights() throws {
        let room = try TestFixtures.evening()
        let floor = try #require(room.lighting.lights.first { $0.id == "lighting.floor" })
        #expect(LightAbility.supportsColour(floor), "without the server's word: offered")
        #expect(!LightAbility.supportsColour(floor, described: room.settings?.sceneLights ?? []), "the server says white only")
    }

    // MARK: Hem

    @Test("Hem's actions: Godnatt, the wake time, the count, back to the scene")
    func homeActions() throws {
        let room = try TestFixtures.evening()
        #expect(HomeAction.list(room) == [.goodnight(running: false), .wake(.time("06:45")), .people(count: 1), .restore(changed: false)])
    }

    @Test("God morgon replaces Godnatt while it is offered; no scene, no restore")
    func homeActionsMorning() throws {
        var room = try TestFixtures.evening()
        room.routines?.bedtime?.ready = BedtimeReady(until: Date().addingTimeInterval(600), music: false)
        room.lighting.currentSceneId = nil
        room.presence.state = .unknown
        #expect(HomeAction.list(room) == [.goodMorning, .wake(.time("06:45")), .people(count: nil)])
    }

    @Test("Without routines Hem keeps the count and the restore")
    func homeActionsWithoutRoutines() throws {
        var room = try TestFixtures.evening()
        room.routines = nil
        room.lighting.lights[1].overridden = [.brightness]
        #expect(HomeAction.list(room) == [.people(count: 1), .restore(changed: true)])
    }

    @Test("The count menu offers 0–5 and an unusual current count")
    func peopleChoices() {
        #expect(PeopleCount.choices(current: nil) == [0, 1, 2, 3, 4, 5])
        #expect(PeopleCount.choices(current: 3) == [0, 1, 2, 3, 4, 5])
        #expect(PeopleCount.choices(current: 7) == [0, 1, 2, 3, 4, 5, 7])
    }

    // MARK: Lamps and music

    @Test("White-only strips get no colour fader")
    func lampColour() throws {
        let lights = try TestFixtures.evening().lighting.lights
        let cct = try #require(lights.first { $0.id == "lighting.wled_cct" })
        let desk = try #require(lights.first { $0.id == "lighting.desk" })
        #expect(!LightAbility.supportsColour(cct))
        #expect(LightAbility.supportsColour(desk))
        var coloured = cct
        coloured.observed.rgb = [255, 0, 0]
        #expect(LightAbility.supportsColour(coloured), "a lamp that shows a colour can take one")
    }

    @Test("Presets first, then sources; Optical is not listed twice")
    func sources() throws {
        let target = try #require(TestFixtures.evening().music.primary)
        #expect(MusicSources.choices(target) == [.preset(.spotifyDJ), .preset(.optical), .source("Spotify")])
        #expect(MusicSources.isCurrent(.source("Spotify"), target))
        #expect(!MusicSources.isCurrent(.preset(.optical), target))
        var plain = target
        plain.presets = []
        plain.allowedSources = ["AirPlay", "airplay", "Line in"]
        #expect(MusicSources.choices(plain) == [.source("AirPlay"), .source("Line in")])
    }

    @Test("A fade counts while active or settling")
    func fading() throws {
        var target = try #require(TestFixtures.evening().music.primary)
        #expect(!MusicSources.isFading(target))
        target.fade = MusicFade(targetVolume: 0, status: "active")
        #expect(MusicSources.isFading(target))
        target.fade = MusicFade(targetVolume: 0, status: "completed")
        #expect(!MusicSources.isFading(target))
    }

    @Test("Percent menus keep a current value that is not a standard one")
    func percentChoices() {
        #expect(PercentChoices.options([10, 20, 30], current: 0.2) == [10, 20, 30])
        #expect(PercentChoices.options([10, 20, 30], current: 0.25) == [10, 20, 25, 30])
        #expect(PercentChoices.options([0, -5, -10], current: -0.07) == [-10, -7, -5, 0])
        #expect(PercentChoices.options([10], current: nil) == [10])
    }
}
