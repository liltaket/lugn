import Foundation
@testable import Lugn
import LugnKit
import Testing

/// The `settings`, `printer` and `hubs` sections and `POST /api/v1/settings`,
/// against the server's own fixtures (`ios/Fixtures/api`).
@Suite("Settings contract")
struct SettingsContractTests {
    func fixtureJSON(_ path: String) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: TestFixtures.library.data(path)) as? [String: Any])
    }

    func decode<T: Decodable>(_ type: T.Type, _ object: Any) throws -> T {
        try JSONDecoder.lugn().decode(type, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func settingPayloadsDecodeExactly() throws {
        for name in ["quick", "display", "scene"] {
            #expect(try roundTripDifference(SettingRequest.self, "api/setting-\(name)-request.json") == nil, "\(name) request")
            #expect(try roundTripDifference(SettingResponse.self, "api/setting-\(name)-response.json") == nil, "\(name) response")
        }
        // The lamp answer carries firmware entries with fields the app does not
        // keep (`hardware`), so only its request round-trips; the answer is
        // read in FirmwareSectionTests.
        #expect(try roundTripDifference(SettingRequest.self, "api/setting-lamp-mode-request.json") == nil)
        #expect(try roundTripDifference(APIErrorBody.self, "api/error-setting-changed.json") == nil)
    }

    @Test func stateCarriesSettingsPrinterAndHubs() throws {
        let state = try TestFixtures.serverState()
        let settings = try #require(state.settings)
        #expect(settings.quick.map(\.id) == ["exitGrace", "displaySleep", "airPpm", "chime", "film", "away"])
        let exitGrace = try #require(settings.quick("exitGrace"))
        #expect(exitGrace.kind == .choice)
        #expect(exitGrace.value == 0)
        #expect(exitGrace.selectedChoice?.label == "Direkt")
        #expect(exitGrace.allows(120))
        #expect(!exitGrace.allows(45), "only listed choices")
        #expect(settings.quick("chime")?.kind == .toggle)
        #expect(settings.quick("chime")?.value == false)
        #expect(settings.quick("chime")?.allows(true) == true)

        let display = try #require(settings.display)
        #expect(display.generation == "798c5dd4-ddc1-4664-8dd1-fd88e00d1ec6")
        let desktop = try #require(settings.display(for: "desktop"))
        #expect(desktop.settings.enabled)
        #expect(desktop.settings.offAfterEmptyMs == 120_000)
        #expect(desktop.settings.wakeOnEntry)
        #expect(!desktop.customized)

        #expect(settings.musicVolume?.editable == true)
        #expect(settings.musicVolume?.settings.enabled == true)

        #expect(!settings.scenes.contains { $0.sceneId == "scene.all_off" }, "the protected scene is not editable")
        let soft = try #require(settings.scene("scene.soft_light"))
        #expect(soft.generation == "ARvknesH6N1AZBhgN5FlDu")
        #expect(soft.values(for: "lighting.bed") == LightValues(power: true, brightness: 12, colorTemperature: 2200))
        #expect(soft.values(for: "lighting.floor") == nil)

        let printer = try #require(state.printer)
        #expect(printer.status == .printing)
        #expect(printer.isActive)
        #expect(printer.progress == 42)
        #expect(printer.layer == 118 && printer.totalLayers == 280)
        #expect(printer.nozzle?.target == 220)
        #expect(printer.endsAt == Date(timeIntervalSince1970: 1_794_858_180))

        #expect(state.hubs?.map(\.state) == [.live, .offline])
        #expect(state.hubs?.map(\.role) == [.bed, .desk])
    }

    @Test func settingsWritesMatchTheFixtures() throws {
        let quick = try TestFixtures.library.decode(SettingRequest.self, "api/setting-quick-request.json")
        let quickWire = SettingChange.quick(id: "exitGrace", value: 120).wire
        #expect(quickWire.command == quick.command)
        #expect(quickWire.input == quick.input)

        let display = try TestFixtures.library.decode(SettingRequest.self, "api/setting-display-request.json")
        let settings = try decode(DisplayPowerSettings.self, try #require(try fixtureJSON("api/setting-display-request.json")["input"] as? [String: Any])["settings"]!)
        let displayWire = SettingChange.display(deviceId: "desktop", settings: settings, expectedGeneration: "798c5dd4-ddc1-4664-8dd1-fd88e00d1ec6").wire
        #expect(displayWire.command == display.command)
        #expect(displayWire.input == display.input)

        let scene = try TestFixtures.library.decode(SettingRequest.self, "api/setting-scene-request.json")
        let lighting = try decode([String: LightValues].self, try #require(try fixtureJSON("api/setting-scene-request.json")["input"] as? [String: Any])["lighting"]!)
        let sceneWire = SettingChange.scene("scene.soft_light", lighting: lighting, expectedGeneration: "ARvknesH6N1AZBhgN5FlDu").wire
        #expect(sceneWire.command == scene.command)
        #expect(sceneWire.input == scene.input)

        let reset = SettingChange.display(deviceId: "desktop", settings: nil, expectedGeneration: "g").wire
        #expect(reset.input["settings"] == .null, "null resets to the defaults")
    }

    @Test func responseResultMergesIntoTheSettingsSection() throws {
        let state = try TestFixtures.serverState()
        let response = try TestFixtures.library.decode(SettingResponse.self, "api/setting-display-response.json")
        #expect(response.status == "accepted")
        #expect(!response.replayed)
        let merged = try #require(state.settings).merging(response.result)
        #expect(merged.display?.generation == "32b77dba-df1c-4425-910a-7af2b034dd73")
        #expect(merged.display(for: "desktop")?.settings.offAfterEmptyMs == 300_000)
        #expect(merged.display(for: "desktop")?.customized == true)
        #expect(merged.quick == state.settings?.quick, "parts not in the answer stay")
        #expect(merged.scenes == state.settings?.scenes)
    }

    @Test func documentsKeepFieldsThisAppDoesNotKnow() throws {
        let json = #"{"enabled":true,"offAfterEmptyMs":120000,"futureDimLevel":0.4,"idleSleepAfterMs":null}"#
        var settings = try JSONDecoder.lugn().decode(DisplayPowerSettings.self, from: Data(json.utf8))
        settings.enabled = false
        settings.offAfterEmptyMs = 300_000
        let input = SettingChange.display(deviceId: "desktop", settings: settings, expectedGeneration: "g").wire.input
        #expect(input["settings"]?["futureDimLevel"] == 0.4)
        #expect(input["settings"]?["idleSleepAfterMs"] == .null)
        #expect(input["settings"]?["enabled"] == false)
        #expect(input["settings"]?["offAfterEmptyMs"] == 300_000)

        // The volume write sends back exactly the document it read.
        let volume = try #require(try TestFixtures.serverState().settings?.musicVolume)
        var next = volume.settings
        next.enabled = false
        let wire = SettingChange.musicVolume(settings: next, expected: volume.settings).wire
        #expect(wire.input["expectedSettings"] == .object(volume.settings.fields))
        #expect(wire.input["settings"]?["enabled"] == false)
        #expect(wire.input["settings"]?["dailyCurve"] == volume.settings.fields["dailyCurve"])
    }

    @Test func newerServersKeepDecoding() throws {
        var root = try fixtureJSON("api/state.json")
        root["radar"] = ["state": "tracking"]
        var settings = try #require(root["settings"] as? [String: Any])
        var quick = try #require(settings["quick"] as? [[String: Any]])
        quick.append(["id": "presenceSource", "label": "Närvarokälla", "kind": "choice", "value": "radar",
                      "choices": [["value": "radar", "label": "Radar"], ["value": "lidar", "label": "LiDAR"]]])
        quick.append(["id": "radarRange", "label": "Räckvidd", "kind": "slider", "value": 3, "min": 1, "max": 6])
        quick.append(["id": 7])
        settings["quick"] = quick
        settings["radar"] = ["generation": "x"]
        root["settings"] = settings
        var printer = try #require(root["printer"] as? [String: Any])
        printer["status"] = "cooling"
        printer["chamber"] = 31
        root["printer"] = printer
        root["hubs"] = [["id": "kitchen", "role": "kitchen", "state": "sleeping", "message": "Sover."]]

        let state = try decode(StateView.self, root)
        let source = try #require(state.settings?.quick("presenceSource"))
        #expect(source.kind == .choice)
        #expect(source.selectedChoice?.label == "Radar")
        #expect(source.allows("lidar"))
        #expect(state.settings?.quick("radarRange")?.kind == .unknown)
        #expect(state.settings?.quick.count == 8, "the malformed item is skipped, not the section")
        #expect(state.printer?.status == .unknown)
        #expect(state.hubs?.first?.role == .unknown)
        #expect(state.hubs?.first?.state == .unknown)

        // Unknown ids are drawn in the Lugn sheet; unknown kinds are not drawn.
        let lugn = QuickPlacement.items(for: .lugn, in: state).map(\.id)
        #expect(lugn.contains("presenceSource"))
        #expect(!lugn.contains("radarRange"))

        let me = #"{"apiVersion":1,"device":{"id":"dev_a","name":"x","platform":"ios","scopes":["state:read","settings:write","rooms:admin"]},"serverTime":1}"#
        let scopes = try JSONDecoder.lugn().decode(MeResponse.self, from: Data(me.utf8)).device.scopes
        #expect(scopes == [.stateRead, .settingsWrite, .unknown])
    }

    @Test func aStateFromBeforeSettingsStillDecodes() throws {
        var root = try fixtureJSON("api/state.json")
        root["settings"] = nil
        root["printer"] = nil
        root["hubs"] = nil
        let state = try decode(StateView.self, root)
        #expect(state.settings == nil)
        #expect(state.printer == nil)
        #expect(state.hubs == nil)
        #expect(QuickPlacement.items(for: .presence, in: state).isEmpty)
    }

    @Test func patchesReplaceTheNewSections() throws {
        let state = try TestFixtures.serverState()
        let json = #"{"instanceId":"f1x7e5a3c0de","revision":21,"generatedAt":1,"sections":{"settings":{"quick":[{"id":"chime","label":"Ljud","kind":"toggle","value":true}],"display":null,"musicVolume":null,"scenes":[]},"printer":null,"hubs":[]}}"#
        let patch = try JSONDecoder.lugn().decode(StatePatch.self, from: Data(json.utf8))
        #expect(patch.sections.names == ["settings", "printer", "hubs"])
        let next = try #require(state.applying(patch))
        #expect(next.settings?.quick.map(\.id) == ["chime"])
        #expect(next.settings?.display == nil)
        #expect(next.printer == nil, "present and null: no job to show")
        #expect(next.hubs == [])
        #expect(next.lighting == state.lighting)
    }

    @Test func quickSettingsGoToTheSheetOfWhatTheyChange() throws {
        let state = try TestFixtures.library.state(.evening)
        #expect(QuickPlacement.items(for: .presence, in: state).map(\.id) == ["exitGrace", "chime"])
        #expect(QuickPlacement.items(for: .air, in: state).map(\.id) == ["airPpm"])
        #expect(QuickPlacement.items(for: .hub("bed"), in: state).map(\.id) == ["film", "away", "cameraAuto"])
        #expect(QuickPlacement.items(for: .lugn, in: state).isEmpty, "displaySleep is the computer's own delay")
        #expect(QuickPlacement.items(for: .speaker("music.room"), in: state).isEmpty)

        // Without a managed computer in the room, its delay goes to Lugn.
        var away = try TestFixtures.library.state(.away)
        away.hubs = []
        #expect(QuickPlacement.items(for: .lugn, in: away).map(\.id) == ["displaySleep", "film", "away", "cameraAuto"])
    }

    @Test func errorCodesAreRecognised() {
        #expect(TransportError.rejected(status: 409, code: "scene_changed").isSettingConflict)
        #expect(TransportError.rejected(status: 409, code: "display_settings_changed").isSettingConflict)
        #expect(TransportError.rejected(status: 409, code: "volume_settings_changed").isSettingConflict)
        #expect(!TransportError.rejected(status: 409, code: "request_id_conflict").isSettingConflict, "a client bug, not a stale read")
        #expect(!TransportError.rejected(status: 409, code: "scene_protected").isSettingConflict)
        #expect(TransportError.forbidden(code: "insufficient_scope").isInsufficientScope)
        #expect(!TransportError.forbidden(code: "browser_origin_not_allowed").isInsufficientScope)
    }

    @Test func personCountCommand() throws {
        #expect(RoomCommand.setPersonCount(2).wire == ("presence.setCount", ["count": 2]))
        #expect(RoomCommand.setPersonCount(0).slot == .personCount)
        var room = try TestFixtures.library.state(.busy)
        #expect(RoomCommand.setPersonCount(2).isSatisfied(by: room))
        #expect(!RoomCommand.setPersonCount(1).isSatisfied(by: room))
        room.presence.state = .confirmedEmpty
        room.presence.personCount = 0
        #expect(RoomCommand.setPersonCount(0).isSatisfied(by: room))
    }
}

@Suite("Settings over HTTP (stubbed)")
struct SettingsLiveTransportTests {
    func transport(host: String) -> LiveTransport {
        LiveTransport(configuration: .init(baseURL: URL(string: "https://\(host):8789")!, token: "lgn1.dev_test.secret"), session: StubURLProtocol.session())
    }

    @Test func lostAnswerIsRetriedWithTheSameRequestIDAndReplayed() async throws {
        let host = "settings-retry.test"
        var replayed = try JSONSerialization.jsonObject(with: TestFixtures.library.data("api/setting-quick-response.json")) as! [String: Any]
        replayed["replayed"] = true
        let body = try JSONSerialization.data(withJSONObject: replayed)
        StubURLProtocol.register(host: host) { _, attempt in
            attempt == 1 ? .init(status: 0, body: Data(), failure: .networkConnectionLost) : .init(status: 200, body: body)
        }
        let id = CommandID("5a7b3c21-9c4d-4e6f-8a71-8293a4b5c6d7")
        let response = try await transport(host: host).change(.quick(id: "exitGrace", value: 120), id: id)
        #expect(response.replayed, "the server answered from its store; nothing was saved twice")
        #expect(response.result.quick?.first { $0.id == "exitGrace" }?.value == 120)

        let requests = StubURLProtocol.requests(host: host)
        #expect(requests.count == 2)
        #expect(requests.allSatisfy { $0.url?.path() == "/api/v1/settings" && $0.httpMethod == "POST" })
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer lgn1.dev_test.secret" })
        let bodies = try requests.map { try JSONDecoder().decode(SettingRequest.self, from: $0.httpBody ?? Data()) }
        #expect(bodies[0] == bodies[1], "identical body, so the server can replay")
        let fixture = try TestFixtures.library.decode(SettingRequest.self, "api/setting-quick-request.json")
        #expect(bodies[0] == fixture)
    }

    @Test func refusalsAreFinalAndTyped() async throws {
        let host = "settings-errors.test"
        StubURLProtocol.register(host: host) { request, _ in
            let sent = try? JSONDecoder().decode(SettingRequest.self, from: request.httpBody ?? Data())
            return switch sent?.command {
            case "settings.quick": .init(status: 403, body: Data(#"{"error":"insufficient_scope"}"#.utf8))
            case "settings.scene": .init(status: 409, body: Data(#"{"error":"scene_changed"}"#.utf8))
            default: .init(status: 409, body: Data(#"{"error":"request_id_conflict"}"#.utf8))
            }
        }
        let live = transport(host: host)
        await #expect(throws: TransportError.forbidden(code: "insufficient_scope")) {
            _ = try await live.change(.quick(id: "chime", value: true), id: .make())
        }
        await #expect(throws: TransportError.rejected(status: 409, code: "scene_changed")) {
            _ = try await live.change(.scene("scene.soft_light", lighting: [:], expectedGeneration: "old"), id: .make())
        }
        await #expect(throws: TransportError.rejected(status: 409, code: "request_id_conflict")) {
            _ = try await live.change(.display(deviceId: "desktop", settings: nil, expectedGeneration: "g"), id: .make())
        }
        #expect(StubURLProtocol.requests(host: host).count == 3, "server answers are not retried")
    }

    @Test func scopesComeFromMe() async throws {
        let host = "settings-me.test"
        let body = try TestFixtures.library.data("api/me.json")
        StubURLProtocol.register(host: host) { _, _ in .init(status: 200, body: body) }
        let scopes = try await transport(host: host).scopes()
        #expect(scopes == [.stateRead, .commandsWrite, .phoneIngest, .settingsWrite, .healthWrite])
        #expect(StubURLProtocol.requests(host: host).first?.url?.path() == "/api/v1/me")
    }
}

@Suite("Settings through the store (mock server)")
@MainActor
struct SettingsStoreTests {
    func started(_ configuration: MockConfiguration = .instant()) async throws -> (RoomStore, MockTransport) {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: configuration)
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live && store.scopes != nil })
        return (store, transport)
    }

    @Test func savedSettingComesBackFromTheServer() async throws {
        let (store, _) = try await started()
        #expect(store.canChangeSettings)
        #expect(store.snapshot?.settings?.quick("chime")?.value == true)

        store.change(.quick(id: "chime", value: false))
        #expect(store.settingWrite(.quick("chime"))?.phase == .saving)
        #expect(store.snapshot?.settings?.quick("chime")?.value == true, "not optimistic: the room view waits for the answer")
        #expect(await waitUntil { store.settingWrite(.quick("chime"))?.phase == .saved })
        #expect(store.snapshot?.settings?.quick("chime")?.value == false)
        store.stop()
    }

    @Test func aSavedMarkLeavesWithoutATicker() async throws {
        let (store, _) = try await started()
        store.change(.quick(id: "chime", value: .bool(false)))
        #expect(await waitUntil { store.settingWrite(.quick("chime"))?.phase == .saved })
        #expect(await waitUntil { store.settingWrite(.quick("chime")) == nil }, "dropped by its own deadline")
    }

    @Test func autoVolumeSwitchSendsTheDocumentItRead() async throws {
        let (store, _) = try await started()
        let volume = try #require(store.snapshot?.settings?.musicVolume)
        var next = volume.settings
        next.enabled = false
        store.change(.musicVolume(settings: next, expected: volume.settings))
        #expect(await waitUntil { store.snapshot?.settings?.musicVolume?.settings.enabled == false })
        #expect(store.settingWrite(.musicVolume)?.phase == .saved)
        store.stop()
    }

    @Test func staleGenerationReloadsAndSaysSo() async throws {
        let (store, transport) = try await started()
        let scene = try #require(store.snapshot?.settings?.scene("scene.soft_light"))
        await transport.changeElsewhere { settings in
            if let index = settings.scenes.firstIndex(where: { $0.sceneId == "scene.soft_light" }) {
                settings.scenes[index].generation = "edited-in-the-panel"
            }
        }
        var lighting = scene.lighting
        lighting["lighting.desk"] = LightValues(power: true, brightness: 50, colorTemperature: 2400)
        store.change(.scene(scene.sceneId, lighting: lighting, expectedGeneration: scene.generation))
        #expect(await waitUntil { store.settingWrite(.scene(scene.sceneId))?.phase == .conflict })
        #expect(await waitUntil { store.snapshot?.settings?.scene("scene.soft_light")?.generation == "edited-in-the-panel" }, "reloaded")
        #expect(store.snapshot?.settings?.scene("scene.soft_light")?.lighting == scene.lighting, "nothing saved")

        // A retry from the reloaded value goes through.
        let fresh = try #require(store.snapshot?.settings?.scene("scene.soft_light"))
        store.change(.scene(fresh.sceneId, lighting: lighting, expectedGeneration: fresh.generation))
        #expect(await waitUntil { store.settingWrite(.scene(scene.sceneId))?.phase == .saved })
        #expect(store.snapshot?.settings?.scene("scene.soft_light")?.values(for: "lighting.desk")?.brightness == 50)
        store.stop()
    }

    @Test func phoneWithoutTheScopeIsReadOnly() async throws {
        let (store, _) = try await started(.instant(scopes: [.stateRead, .commandsWrite, .phoneIngest]))
        #expect(!store.canChangeSettings)
        store.change(.quick(id: "chime", value: false))
        #expect(await waitUntil { store.settingWrite(.quick("chime"))?.phase == .notAllowed })
        #expect(store.snapshot?.settings?.quick("chime")?.value == true)
        store.stop()
    }

    @Test func insufficientScopeAnswerTurnsSettingsReadOnly() async throws {
        // A transport that cannot tell its scopes: unknown counts as allowed
        // until the server refuses.
        struct OldToken: LugnTransport {
            let state: StateView
            func fetchState() async throws(TransportError) -> StateView { state }
            func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> { AsyncThrowingStream { _ in } }
            func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck { throw .unreachable }
            func change(_ setting: SettingChange, id: CommandID) async throws(TransportError) -> SettingResponse {
                throw .forbidden(code: "insufficient_scope")
            }
        }
        let store = RoomStore(transport: OldToken(state: try TestFixtures.evening()), cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.snapshot != nil })
        #expect(store.canChangeSettings)
        store.change(.quick(id: "exitGrace", value: 300))
        #expect(await waitUntil { store.settingWrite(.quick("exitGrace"))?.phase == .notAllowed })
        #expect(!store.canChangeSettings)
        store.stop()
    }

    @Test func mockReplaysARequestIDAndRefusesItWithAnotherBody() async throws {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let id = CommandID.make()
        let first = try await transport.change(.quick(id: "exitGrace", value: 300), id: id)
        let again = try await transport.change(.quick(id: "exitGrace", value: 300), id: id)
        #expect(!first.replayed)
        #expect(again.replayed)
        #expect(again.result == first.result)
        await #expect(throws: TransportError.rejected(status: 409, code: "request_id_conflict")) {
            _ = try await transport.change(.quick(id: "exitGrace", value: 600), id: id)
        }
        await #expect(throws: TransportError.rejected(status: 400, code: "setting_value_not_allowed")) {
            _ = try await transport.change(.quick(id: "exitGrace", value: 45), id: .make())
        }
        await #expect(throws: TransportError.rejected(status: 404, code: "setting_unknown")) {
            _ = try await transport.change(.quick(id: "nope", value: true), id: .make())
        }
    }

    @Test func displayResetReturnsToTheDefaults() async throws {
        let (store, _) = try await started()
        let display = try #require(store.snapshot?.settings?.display)
        let pc = try #require(display.computers.first)
        #expect(pc.customized)
        store.change(.display(deviceId: pc.deviceId, settings: nil, expectedGeneration: display.generation))
        #expect(await waitUntil { store.snapshot?.settings?.display(for: pc.deviceId)?.customized == false })
        #expect(store.snapshot?.settings?.display(for: pc.deviceId)?.settings == pc.defaults)
        #expect(store.snapshot?.settings?.display?.generation != display.generation)
        store.stop()
    }

    @Test func countZeroEmptiesTheRoomAndTurnsTheLightsOff() async throws {
        let (store, _) = try await started()
        #expect(store.snapshot?.lighting.lights.contains(where: \.isObservedOn) == true)
        store.send(.setPersonCount(0))
        #expect(await waitUntil { store.pending(.personCount)?.phase == .confirmed })
        #expect(store.snapshot?.presence.state == .confirmedEmpty)
        #expect(store.snapshot?.lighting.lights.contains(where: \.isObservedOn) == false)

        store.send(.setPersonCount(2))
        #expect(await waitUntil { store.snapshot?.presence.personCount == 2 })
        #expect(store.snapshot?.presence.state == .occupied)
        store.stop()
    }
}
