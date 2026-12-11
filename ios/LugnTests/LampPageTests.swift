import Foundation
@testable import Lugn
import LugnDesign
import LugnKit
import Testing

/// The lamp page's tiles: one device for a lamp with a rear, Värme and Färg
/// after what each lamp takes, and saving a lamp into a scene.
@Suite("Lamp page")
@MainActor
struct LampPageTests {
    private let front = LightID(rawValue: "lighting.monitor_front")
    private let rear = LightID(rawValue: "lighting.monitor_back")

    @Test("lamp15 is one device: Enheter lists its front, both ids open the same zones")
    func zones() throws {
        let room = try TestFixtures.evening()
        let lights = DeviceCatalog.items(.light, in: room)
        #expect(lights.contains(.page(.lamp(front))))
        #expect(!lights.contains(.page(.lamp(rear))))
        let fromRear = try #require(LampZones(rear, room: room))
        #expect(fromRear.front.id == front && fromRear.rear.id == rear)
        #expect(fromRear.name == "Skärmljus")
        #expect(LampZones(LightID(rawValue: "lighting.cleverio_bar"), room: room) == nil, "the LB100 has no rear")
        #expect(LampZones(LightID(rawValue: "lighting.desk"), room: room) == nil)
    }

    @Test("Tiles follow sceneLights: white only, colour only, both")
    func abilities() async throws {
        let store = try await liveStore()
        func light(_ id: String) throws -> LightView {
            try #require(store.snapshot?.lighting.lights.first { $0.id.rawValue == id })
        }
        let floor = LampAbility(try light("lighting.floor"), store: store)
        #expect(floor.white == 2200...4000)
        #expect(!floor.colour)
        let back = LampAbility(try light("lighting.monitor_back"), store: store)
        #expect(back.white == nil)
        #expect(back.colour)
        let desk = LampAbility(try light("lighting.desk"), store: store)
        #expect(desk.white == 2000...6500)
        #expect(desk.colour)
        let monitorFront = LampAbility(try light("lighting.monitor_front"), store: store)
        #expect(monitorFront.white != nil)
        #expect(!monitorFront.colour, "lamp15's front is white only")
        store.stop()
    }

    @Test("A colour by hand is the lamp's colour, not its old white")
    func colourByHand() async throws {
        let store = try await liveStore()
        let desk = LightID(rawValue: "lighting.desk")
        store.send(.setLightColour(desk, .rgb(255, 90, 168)))
        #expect(await waitUntil {
            guard let light = store.snapshot?.lighting.lights.first(where: { $0.id == desk }), store.pending(.lightColour(desk)) == nil else { return false }
            return LampColourState.current(light, store: store) == .rgb(255, 90, 168)
        })
        store.stop()
    }

    @Test("Spara i läget writes the lamp as it is: on, its level on the floor, its white")
    func saveIntoScene() async throws {
        let store = try await liveStore()
        let floor = try #require(store.snapshot?.lighting.lights.first { $0.id.rawValue == "lighting.floor" })
        let reading = try #require(store.snapshot?.settings?.scene(SceneID(rawValue: "scene.reading")))
        #expect(reading.values(for: floor.id)?.power == false)
        let values = LampSceneSave.values(floor, in: reading, store: store)
        #expect(values.power == true)
        #expect(values.brightness == 35)
        #expect(values.colorTemperature == 2400)
        #expect(values.rgb == nil)
        LampSceneSave.save([floor], into: reading, store: store)
        #expect(await waitUntil { store.snapshot?.settings?.scene(SceneID(rawValue: "scene.reading"))?.values(for: floor.id)?.brightness == 35 })
        store.stop()
    }

    private func liveStore() async throws -> RoomStore {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        return store
    }
}

/// Unknown never hides a control.
@Suite("Lamp abilities")
struct LampAbilityRuleTests {
    private func entry(_ id: String, rgb: Bool?, white: SceneLightView.KelvinRange?) -> SceneLightView {
        SceneLightView(id: LightID(rawValue: id), name: id, rgb: rgb, colorTemperature: white)
    }

    @Test("A known white range is used; a null one or a missing lamp gets the full range")
    @MainActor
    func white() {
        #expect(LampAbility.white(entry("lighting.cleverio_bar", rgb: true, white: .init(min: 2700, max: 6200)), isRear: false) == 2700...6200)
        #expect(LampAbility.white(entry("lighting.x", rgb: true, white: nil), isRear: false) == KelvinRamp.range)
        #expect(LampAbility.white(nil, isRear: false) == KelvinRamp.range)
        #expect(LampAbility.white(entry("lighting.monitor_back", rgb: true, white: nil), isRear: true) == nil, "a firmware rear is colour only")
    }

    /// A lamp that has reported nothing about its colour.
    private func lamp(_ id: String) throws -> LightView {
        let json = #"{"id":"\#(id)","name":"x","availability":"available","observed":{"power":true,"brightness":30,"colorTemperature":null,"rgb":null},"intent":{"power":true,"brightness":30,"colorTemperature":null,"rgb":null},"matchesIntent":null,"overridden":[],"externalControl":false}"#
        return try JSONDecoder.lugn().decode(LightView.self, from: Data(json.utf8))
    }

    @Test("Unknown colour is offered unless the lamp is a tunable-white strip")
    func colour() throws {
        let unknown = try lamp("lighting.new_lamp")
        #expect(LightAbility.supportsColour(unknown, described: []))
        #expect(LightAbility.supportsColour(unknown, described: [entry("lighting.new_lamp", rgb: nil, white: nil)]))
        #expect(!LightAbility.supportsColour(try lamp("lighting.wled_cct"), described: []))
        #expect(!LightAbility.supportsColour(unknown, described: [entry("lighting.new_lamp", rgb: false, white: nil)]))
    }
}
