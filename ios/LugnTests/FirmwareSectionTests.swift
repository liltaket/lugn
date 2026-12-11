import Foundation
import LugnKit
import Testing

/// `state.firmware`: the server's fixture, Exempel's lamps, an older
/// server without it, and the rear's music switch in the mock.
@Suite("Firmware lamps")
struct FirmwareSectionTests {
    @Test("The server's fixture decodes both kinds, lamp15 with its rear")
    func serverFixture() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-firmware.json")
        let firmware = try #require(state.firmware)
        #expect(firmware.map(\.kind) == ["lamp15", "lb100"])
        let lamp15 = try #require(state.firmwareLamp(driving: LightID(rawValue: "lighting.monitor_back")))
        #expect(lamp15.lightId == LightID(rawValue: "lighting.monitor_front"))
        #expect(lamp15.rear?.mode == "music")
        #expect(lamp15.rear?.musicEnabled == true)
        #expect(lamp15.firmware == "1.2.0" && lamp15.confirmed == true)
        #expect(lamp15.rssi == -63 && lamp15.chipTemperatureC == nil)
        #expect(lamp15.resetReason == "power_on")
        let dial = try #require(lamp15.dial)
        #expect(dial.events == 14 && dial.missed == 0)
        #expect(dial.lastEvent == "right")
        #expect(dial.lastAt == Date(timeIntervalSince1970: 1_794_853_739))
        #expect(lamp15.freeHeapBytes == 31_432)
        let lb100 = try #require(firmware.last)
        #expect(lb100.chipTemperatureC == 44.8)
        #expect(lb100.thermal == "normal")
        #expect(lb100.rear == nil)
        #expect(lb100.dial == nil && lb100.freeHeapBytes == 21_480)
        #expect(lb100.observedAt != nil)
    }

    @Test("Today's state carries an empty list; an older server none")
    func emptyAndAbsent() throws {
        let state = try TestFixtures.serverState()
        #expect(state.firmware == [])
        var json = try TestFixtures.text("api/state.json")
        json = json.replacingOccurrences(of: #""firmware": []"#, with: #""olderServer": null"#)
        let older = try JSONDecoder.lugn().decode(StateView.self, from: Data(json.utf8))
        #expect(older.firmware == nil)
    }

    @Test("Exempel covers both lamps: lamp15 on ambilight, the LB100 on its own link")
    func exampleData() throws {
        let state = try TestFixtures.evening()
        let lamp15 = try #require(state.firmwareLamp(driving: LightID(rawValue: "lighting.monitor_front")))
        #expect(lamp15.rear?.mode == "ambilight")
        #expect(lamp15.rear?.ambilight == "cinema")
        #expect(lamp15.firmware == "1.2.1" && lamp15.dial?.lastEvent == "press_right")
        let lb100 = try #require(state.firmwareLamp(driving: LightID(rawValue: "lighting.cleverio_bar")))
        #expect(lb100.link == "native")
        #expect(lb100.stream == nil)
        #expect(state.firmwareLamp(driving: LightID(rawValue: "lighting.desk")) == nil)
    }

    @Test("Mock: the music switch shows on the rear, the rear's power sets off or its own colour")
    @MainActor
    func mockRear() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        let rear = LightID(rawValue: "lighting.monitor_back")
        store.change(.quick(id: "musicLight", value: .bool(true)))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.rear?.musicEnabled == true })
        store.send(.setLightPower(rear, on: false))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.rear?.mode == "off" })
        store.send(.setLightPower(rear, on: true))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.rear?.mode == "solid" })
        store.stop()
    }

    /// One lamp15 entry with `extra` fields spliced in before `observedAt`.
    private func lamp(_ extra: String) throws -> LampFirmwareView {
        let json = """
        {"lightId": "lighting.monitor_front", "kind": "lamp15", "link": "native", "firmware": "1.2.1",
         "confirmed": true, "uptimeSeconds": 60, "rssi": -60, "chipTemperatureC": null, "thermal": null,
         "resetReason": "watchdog", "stream": null, "rear": null, \(extra) "observedAt": 1794853798000}
        """
        return try JSONDecoder.lugn().decode(LampFirmwareView.self, from: Data(json.utf8))
    }

    @Test("dial and freeHeapBytes decode when sent, and are nil when null or absent")
    func dialAndHeap() throws {
        let full = try lamp(#""dial": {"events": 3, "missed": 2, "lastEvent": "long_press", "lastAt": 1794853700000}, "freeHeapBytes": 45056,"#)
        #expect(full.dial == LampFirmwareView.Dial(events: 3, missed: 2, lastEvent: "long_press", lastAt: Date(timeIntervalSince1970: 1_794_853_700)))
        #expect(full.freeHeapBytes == 45056)
        let null = try lamp(#""dial": null, "freeHeapBytes": null,"#)
        #expect(null.dial == nil && null.freeHeapBytes == nil)
        let absent = try lamp("")
        #expect(absent.dial == nil && absent.freeHeapBytes == nil)
        let fresh = try lamp(#""dial": {"events": 0, "missed": 0, "lastEvent": null, "lastAt": null},"#)
        #expect(fresh.dial == LampFirmwareView.Dial(events: 0, missed: 0))
    }

    @Test("A gesture this version does not know still decodes")
    func unknownGesture() throws {
        let entry = try lamp(#""dial": {"events": 1, "missed": 0, "lastEvent": "double_press", "lastAt": 1794853700000},"#)
        #expect(entry.dial?.lastEvent == "double_press")
    }

    // MARK: Looks (`modes`, `settings.lampMode`)

    @Test("The server's fixture carries each lamp's looks: the rear's without an area, the strip's with")
    func modesDecode() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-firmware.json")
        let rear = try #require(state.firmwareLamp(driving: LightID(rawValue: "lighting.monitor_back"))?.modes)
        #expect(rear.lightId == LightID(rawValue: "lighting.monitor_back"))
        #expect(rear.hold == .auto && rear.now == .music)
        #expect(rear.film == true && rear.game == true && rear.music == true)
        #expect(rear.area == nil)
        #expect(rear.holds == [.auto, .still, .ambilight, .music])
        #expect(rear.beat?.choices.first == LampModes.Beat.Choice(value: 0, label: "Som scenen"))
        let strip = try #require(state.firmwareLamp(driving: LightID(rawValue: "lighting.ceiling"))?.modes)
        #expect(strip.now == .still && strip.game == false && strip.area == .bottom)
    }

    @Test("A write in flight shows over the modes, and only what the lamp offers")
    func applying() {
        let light = LightID(rawValue: "lighting.x")
        let only = LampModes(lightId: light, film: true, game: true, music: nil, area: nil, beat: nil)
        #expect(only.holds == [.auto, .still, .ambilight], "no music look offered")
        let next = only.applying(LampModeChange(hold: .still, film: false, music: true, area: .top, beat: 3))
        #expect(next.hold == .still && next.film == false && next.game == true)
        #expect(next.music == nil && next.area == nil && next.beat == nil, "not offered, not invented")
    }

    @Test("The write matches the server's fixture, and its answer carries the new looks")
    func lampModeWire() throws {
        let request = try TestFixtures.library.decode(SettingRequest.self, "api/setting-lamp-mode-request.json")
        let wire = SettingChange.lampMode(light: LightID(rawValue: "lighting.ceiling"), change: LampModeChange(hold: .music, game: true, area: .weighted, beat: 2)).wire
        #expect(wire.command == request.command)
        #expect(wire.input == request.input)
        let response = try TestFixtures.library.decode(SettingResponse.self, "api/setting-lamp-mode-response.json")
        #expect(response.firmware?.contains { $0.modes != nil } == true)
    }

    @Test("Mock: a hold and a switch are kept, music mirrors the rear, an unoffered look is refused")
    @MainActor
    func mockLampMode() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live })
        let rear = LightID(rawValue: "lighting.monitor_back")
        let strip = LightID(rawValue: "lighting.cleverio_bar")
        store.change(.lampMode(light: rear, change: LampModeChange(hold: .music)))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.modes?.hold == .music })
        store.change(.lampMode(light: rear, change: LampModeChange(music: false)))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.modes?.music == false })
        #expect(store.snapshot?.firmwareLamp(driving: rear)?.rear?.musicEnabled == false)
        store.change(.lampMode(light: rear, change: LampModeChange(music: true)))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: rear)?.rear?.musicEnabled == true })
        store.change(.lampMode(light: strip, change: LampModeChange(area: .top)))
        #expect(await waitUntil { store.snapshot?.firmwareLamp(driving: strip)?.modes?.area == .top })
        // The rear has no area: the server refuses, the modes stay.
        store.change(.lampMode(light: rear, change: LampModeChange(area: .top)))
        #expect(await waitUntil {
            if case .failed? = store.settingWrite(.lampMode(rear))?.phase { true } else { false }
        })
        #expect(store.snapshot?.firmwareLamp(driving: rear)?.modes?.area == nil)
        store.stop()
    }
}
