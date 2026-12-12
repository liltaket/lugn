import Foundation
@testable import Lugn
import LugnDesign
import LugnKit
import SwiftUI
import Testing

/// What Hem shows: the scenes in the Hubs' order, their pictograms, the
/// scene line, the ribbon's mood, the agenda, the track's words and cover,
/// and the charts' value marks.
@MainActor
@Suite("Home look")
struct HomeLookTests {
    static func scene(_ id: String, icon: SceneIcon? = nil) -> SceneView {
        SceneView(id: SceneID(rawValue: id), name: id, icon: icon, canEdit: true, allOff: id == "scene.all_off")
    }

    // MARK: Scenes

    @Test("Scenes keep the Hubs' order whatever order the server sends")
    func hubOrder() {
        let sent = ["scene.reading", "scene.dynamic", "scene.movie_light", "scene.all_off", "scene.guests", "scene.soft_light"].map { Self.scene($0) }
        let shown = HomeScenes.ordered(sent).map(\.id.rawValue)
        #expect(shown == ["scene.all_off", "scene.soft_light", "scene.movie_light", "scene.dynamic", "scene.reading", "scene.guests"])
    }

    @Test("The fixture's scenes are all shown, none twice")
    func everyScene() throws {
        let scenes = try TestFixtures.evening().lighting.scenes
        let shown = HomeScenes.ordered(scenes)
        #expect(shown.count == scenes.count)
        #expect(Set(shown.map(\.id)) == Set(scenes.map(\.id)))
        #expect(shown.first?.allOff == true)
    }

    @Test("The phone offers Dynamisk first and Helt släckt last")
    func chooserOrder() {
        let sent = ["scene.reading", "scene.all_off", "scene.soft_light", "scene.dynamic"].map { Self.scene($0) }
        #expect(HomeScenes.chooserOrder(sent).map(\.id.rawValue) == ["scene.dynamic", "scene.soft_light", "scene.reading", "scene.all_off"])
    }

    @Test("Light on means Dynamisk")
    func lightOnIsDynamic() throws {
        let scenes = try TestFixtures.evening().lighting.scenes
        #expect(HomeScenes.lightOn(scenes, at: Date())?.id.rawValue == "scene.dynamic")
        #expect(HomeScenes.lightOn(scenes.filter { $0.id.rawValue != "scene.dynamic" }, at: Date())?.allOff == false)
    }

    @Test("Dynamisk reads the computer as it reports, and ignores a stale one")
    func dynamicContext() throws {
        var room = try TestFixtures.evening()
        room.computer[0].availability = .online
        room.computer[0].freshness = .fresh
        room.computer[0].fullscreen = true
        #expect(RibbonMood.context(room) == 2)
        room.computer[0].fullscreen = false
        room.computer[0].activity = .desktop
        room.computer[0].idle = true
        #expect(RibbonMood.context(room) == 1)
        room.computer[0].idle = false
        room.computer[0].locked = false
        #expect(RibbonMood.context(room) == 0)
        room.computer[0].freshness = .stale
        #expect(RibbonMood.context(room) == 0)
    }

    @Test("A hand change is named on Hem and keeps the scene")
    func manualWhy() throws {
        var room = try TestFixtures.evening()
        let store = RoomStore(transport: UnconfiguredTransport(), cache: InMemorySnapshotCache())
        for i in room.lighting.lights.indices { room.lighting.lights[i].overridden = [] }
        room.lighting.lights[0].availability = .available
        room.lighting.lights[0].overridden = [.brightness]
        let name = Copy.lightName(room.lighting.lights[0])
        #expect(SceneHero.why(room, store: store) == Text("\(Text(verbatim: name)) ändrad för hand"))
        #expect(LampRow.note(room.lighting.lights[0], store: store) == Text("Manuellt"))
    }

    @Test("The ribbon rests grey when the room is dark and takes a scene's palette when lit")
    func ribbonMood() throws {
        var room = try TestFixtures.evening()
        let store = RoomStore(transport: UnconfiguredTransport(), cache: InMemorySnapshotCache())
        for i in room.lighting.lights.indices { room.lighting.lights[i].observed.power = false }
        let dark = RibbonMood.from(room, store: store)
        #expect(dark.palette == RibbonMood.off.palette)
        #expect(dark.pulse == 0)
        room.lighting.lights[0].observed.power = true
        room.lighting.lights[0].observed.brightness = 60
        let lit = RibbonMood.from(room, store: store)
        #expect(lit.palette.count == 3)
        #expect(lit.scale > dark.scale)
    }

    @Test("The agenda lists the wake and the server's runs in time order")
    func agenda() throws {
        let room = try TestFixtures.evening()
        let items = RoutineAgenda.items(room)
        #expect(items == items.sorted { $0.at < $1.at })
        if let wake = room.wake, let next = wake.next {
            #expect(items.contains { $0.kind == .wake && $0.time == next.time })
        }
        #expect(!items.contains { $0.id == RoutineID.bedtimeNight.rawValue || $0.id == RoutineID.bedtimeMorning.rawValue })
    }

    @Test("Scenes the Hubs name by id get the Hubs' pictogram")
    func pictogramById() {
        #expect(RoomLook.pictogram(Self.scene("scene.dynamic")) == .sparkles)
        #expect(RoomLook.pictogram(Self.scene("scene.music")) == .music)
        #expect(RoomLook.pictogram(Self.scene("scene.sleep")) == .sleep)
        #expect(RoomLook.pictogram(Self.scene("scene.reading")) == nil)
    }

    @Test("The server's icon wins over the id")
    func pictogramByIcon() {
        #expect(RoomLook.pictogram(Self.scene("scene.dynamic", icon: .moon)) == .moon)
    }

    // MARK: Track

    @Test("A track shows its artist and is drawn from its album")
    func track() throws {
        let target = try #require(TestFixtures.evening().music.primary)
        let track = Track(target)
        #expect(track.line == target.observed.artist)
        #expect(track.seed == target.observed.album)
    }

    @Test("Without an artist the source is the second line, never twice")
    func trackSource() throws {
        var target = try #require(TestFixtures.evening().music.primary)
        target.observed.artist = nil
        #expect(Track(target).line == target.observed.source)
        target.observed.title = nil
        #expect(Track(target).line == nil)
        target.observed.album = nil
        #expect(Track(target).seed.isEmpty)
    }

    @Test("A speaker that does not answer has no cover and no second line")
    func trackUnavailable() throws {
        var target = try #require(TestFixtures.evening().music.primary)
        target.availability = .unavailable
        #expect(Track(target).seed.isEmpty)
        #expect(Track(target).line == nil)
    }

    @Test("An album keeps its cover colour; two albums differ")
    func coverColour() {
        #expect(CoverArt.tint("Sent i november") == CoverArt.tint("Sent i november"))
        #expect(CoverArt.tint("Sent i november") != CoverArt.tint("Tidig morgon"))
        for seed in ["a", "Sent i november", "Tidig morgon", "åäö"] {
            let colour = CoverArt.tint(seed)
            for part in [colour.r, colour.g, colour.b] { #expect((0...1).contains(part)) }
        }
    }

    // MARK: Charts

    @Test("Value marks are round and inside the range", arguments: [(0.0, 10_000.0), (0.0, 8.0), (47.0, 113.0), (52.0, 58.0), (0.0, 0.4)])
    func ticks(low: Double, high: Double) {
        let ticks = Plot.ticks(low, high)
        #expect((1...5).contains(ticks.count))
        #expect(ticks == ticks.sorted())
        for tick in ticks { #expect(tick >= low - 1e-9 && tick <= high + 1e-9) }
        guard ticks.count > 1 else { return }
        let step = ticks[1] - ticks[0]
        let digit = step / pow(10, floor(log10(step)))
        #expect([1.0, 2.0, 5.0, 10.0].contains { abs($0 - digit) < 1e-6 })
    }

    @Test("Steps for a day are marked in thousands")
    func stepTicks() {
        #expect(Plot.ticks(0, 10_000) == [0, 5000, 10_000])
    }
}
