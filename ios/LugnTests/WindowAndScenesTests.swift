import Foundation
@testable import Lugn
import LugnKit
import Testing

/// `switches`, `settings.window`, `settings.sceneLights`, Govee scene
/// intents, and the window, scene create and scene delete writes, against
/// the server's fixtures and the mock server.
@Suite("Window, switches and scene editing contract")
struct WindowContractTests {
    func input(_ path: String) throws -> Any {
        let object = try JSONSerialization.jsonObject(with: TestFixtures.library.data(path)) as? [String: Any]
        return try #require(object?["input"])
    }

    func decode<T: Decodable>(_ type: T.Type, _ object: Any) throws -> T {
        try JSONDecoder.lugn().decode(type, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func fixturesDecodeExactly() throws {
        #expect(try roundTripDifference(StateView.self, "api/state-window.json") == nil)
        for name in ["window", "scene-create", "scene-delete"] {
            #expect(try roundTripDifference(SettingRequest.self, "api/setting-\(name)-request.json") == nil, "\(name) request")
            #expect(try roundTripDifference(SettingResponse.self, "api/setting-\(name)-response.json") == nil, "\(name) response")
        }
    }

    @Test func stateCarriesSwitchesWindowAndSceneLights() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-window.json")
        let switches = try #require(state.switches)
        #expect(switches.map(\.id) == ["switch.desk_fan", "switch.window_candles"])
        #expect(switches[0].schedule == SwitchView.Schedule.none)
        #expect(switches[1].name == "Ljusstakar")
        #expect(switches[1].on == true)
        #expect(switches[1].schedule == .times)
        #expect(!switches[1].scheduleActive)

        let window = try #require(state.settings?.window)
        #expect(window.target == "lighting.window")
        #expect(window.generation == "2c4af4b2-8c96-4cca-b812-46a07d073bee")
        #expect(window.editable && window.customized)
        #expect(window.settings.presenceMode == .always)
        #expect(window.settings.brightness == 45)
        #expect(window.settings.twilight == WindowLevel(brightness: 90))
        #expect(window.settings.quiet?.from == "23:00")
        #expect(window.settings.season.effects == ["Classic Christmas", "Winter Twilight", "Candy Cane"])
        #expect(window.settings.season.switchSetting("switch.window_candles") == WindowSwitchSetting(id: "switch.window_candles", mode: .times, on: "15:30", off: "23:30"))
        #expect(window.defaults.season.switchSetting("switch.window_candles")?.mode == .window)
        #expect(window.effectsAvailable.count == 5)
        #expect(window.quietResumeElevation == nil)
        #expect(window.status.reason == .scene)
        #expect(window.status.text == "Tänt i scenens färg")
        #expect(window.status.nextChangeAt == Date(timeIntervalSince1970: 1_794_866_400))

        let lights = try #require(state.settings?.sceneLights)
        #expect(lights.map(\.id) == ["lighting.bed", "lighting.ceiling", "lighting.desk", "lighting.window"])
        #expect(lights[3].goveeEffects)
        #expect(lights[3].colorTemperature == .init(min: 2000, max: 9000))

        let custom = try #require(state.settings?.scenes.last)
        #expect(custom.deletable)
        #expect(custom.govee(for: "lighting.window")?.effect == "Winter Twilight")
        #expect(state.settings?.scene("scene.cozy")?.deletable == false)
    }

    @Test func writesMatchTheFixtures() throws {
        let window = try TestFixtures.library.decode(SettingRequest.self, "api/setting-window-request.json")
        let settings = try decode(WindowSettings.self, try #require(try input("api/setting-window-request.json") as? [String: Any])["settings"]!)
        let windowWire = SettingChange.window(settings: settings, expectedGeneration: "1a433c6d-4442-4f4b-9a2c-5f44cf83c69b").wire
        #expect(windowWire.command == window.command)
        #expect(windowWire.input == window.input)
        #expect(SettingChange.window(settings: nil, expectedGeneration: "g").wire.input["settings"] == .null, "null resets")

        let create = try TestFixtures.library.decode(SettingRequest.self, "api/setting-scene-create-request.json")
        let lighting = try decode([String: LightValues].self, try #require(try input("api/setting-scene-create-request.json") as? [String: Any])["lighting"]!)
        let createWire = SettingChange.sceneCreate(name: "Läslampa", lighting: lighting, govee: ["lighting.window": "Winter Twilight"], copyFrom: "scene.soft_light").wire
        #expect(createWire.command == create.command)
        #expect(createWire.input == create.input)

        let delete = try TestFixtures.library.decode(SettingRequest.self, "api/setting-scene-delete-request.json")
        let deleteWire = SettingChange.sceneDelete("scene.custom_4486349b-3cde-4df4-8bac-c38e6e6f52d0", expectedGeneration: "Y4IEj4s0DcW2VP0rHQf8td").wire
        #expect(deleteWire.command == delete.command)
        #expect(deleteWire.input == delete.input)

        let scene = SettingChange.scene("scene.x", name: "Ny", lighting: [:], govee: ["lighting.window": nil, "lighting.bed": "Aurora"], expectedGeneration: "g").wire
        #expect(scene.input["name"] == "Ny")
        #expect(scene.input["govee"] == ["lighting.window": .null, "lighting.bed": ["effect": "Aurora"]])
        #expect(SettingChange.scene("scene.x", lighting: [:], expectedGeneration: "g").wire.input["govee"] == nil, "omitted: lamps keep their effects")
    }

    @Test func answersMergeAndNameTheNewScene() throws {
        let state = try TestFixtures.serverState()
        let created = try TestFixtures.library.decode(SettingResponse.self, "api/setting-scene-create-response.json")
        #expect(created.createdSceneId == "scene.custom_4486349b-3cde-4df4-8bac-c38e6e6f52d0")
        let merged = try #require(state.settings).merging(created.result)
        #expect(merged.scene(created.createdSceneId)?.name == "Läslampa")

        let window = try TestFixtures.library.decode(SettingResponse.self, "api/setting-window-response.json")
        #expect(window.createdSceneId == nil)
        #expect(try #require(state.settings).merging(window.result).window?.generation == "2c4af4b2-8c96-4cca-b812-46a07d073bee")
    }

    @Test func olderServersKeepDecoding() throws {
        // A settings section from before the window, sceneLights and Govee intents.
        let json = #"{"quick":[],"display":null,"musicVolume":null,"scenes":[{"sceneId":"scene.a","name":"A","generation":"g","lighting":{},"effects":false,"dynamic":false}]}"#
        let settings = try JSONDecoder.lugn().decode(SettingsView.self, from: Data(json.utf8))
        #expect(settings.window == nil)
        #expect(settings.sceneLights.isEmpty)
        #expect(settings.scenes.first?.govee == [:])
        #expect(settings.scenes.first?.deletable == false)

        // A malformed window document hides the window, not the room.
        let broken = #"{"quick":[],"scenes":[],"window":{"target":"lighting.window"}}"#
        let tolerant = try JSONDecoder.lugn().decode(SettingsView.self, from: Data(broken.utf8))
        #expect(tolerant.window == nil)
    }

    @Test func switchesPatchAndConfirm() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-window.json")
        let json = #"{"instanceId":"\#(state.instanceId)","revision":\#(state.revision),"generatedAt":1,"sections":{"switches":[{"id":"switch.window_candles","name":"Ljusstakar","on":false,"availability":"available","observedAt":null,"schedule":"window","scheduleActive":true}]}}"#
        let patch = try JSONDecoder.lugn().decode(StatePatch.self, from: Data(json.utf8))
        #expect(patch.sections.names == ["switches"])
        let next = try #require(state.applying(patch))
        #expect(next.switches?.first?.on == false)
        #expect(next.unknownSections.isEmpty)

        #expect(RoomCommand.setSwitch("switch.window_candles", on: false).isSatisfied(by: next))
        #expect(!RoomCommand.setSwitch("switch.window_candles", on: true).isSatisfied(by: next))
        #expect(!RoomCommand.setSwitch("switch.window_candles", on: true).confirmsOnAcceptance, "the state shows it now")
        var older = next
        older.switches = nil
        #expect(RoomCommand.setSwitch("switch.window_candles", on: true).isSatisfied(by: older), "an older server cannot show it")
    }

    @Test func seasonRules() throws {
        var season = WindowSettings.Season(enabled: true, from: "11-20", to: "01-13", effects: ["A", "B"])
        #expect(season.loopIsValid)
        season.effects = ["A"]
        #expect(!season.loopIsValid, "an enabled season needs two")
        season.enabled = false
        #expect(season.loopIsValid)
        season.effects = ["A", "A"]
        #expect(!season.loopIsValid, "distinct")
        #expect(!WindowSwitchSetting(id: "switch.a", mode: .times, on: "16:00", off: "16:00").isValid)
        #expect(WindowSwitchSetting(id: "switch.a", mode: .window, on: "16:00", off: "17:00") == WindowSwitchSetting(id: "switch.a", mode: .window), "times only for times")
    }
}

@Suite("Window and scene logic")
struct WindowLogicTests {
    @Test func clockTimes() throws {
        #expect(ClockTime.parts("23:30")! == (23, 30))
        #expect(ClockTime.parts("24:00") == nil)
        #expect(ClockTime.parts("7") == nil)
        let calendar = Calendar(identifier: .gregorian)
        let date = try #require(ClockTime.date("06:05", calendar: calendar))
        #expect(ClockTime.text(date, calendar: calendar) == "06:05")
    }

    @Test func seasonDates() throws {
        let day = try #require(MonthDay("11-20"))
        #expect(day.month == 11 && day.day == 20)
        #expect(day.text == "11-20")
        #expect(MonthDay("02-30") == nil)
        #expect(MonthDay("02-29") != nil, "the season repeats every year")
        #expect(MonthDay(month: 4, day: 31).day == 30, "clamped to the month")
        #expect(WindowText.seasonDates(.init(enabled: true, from: "11-25", to: "01-10")) == "25 nov–10 jan")
    }

    @Test func intervals() {
        #expect(WindowText.interval(600) == "10 min")
        #expect(WindowText.interval(45) == "45 s")
        #expect(WindowText.interval(90) == "1 min 30 s")
        #expect(WindowText.intervalOptions(current: 600) == WindowText.intervalChoices)
        #expect(WindowText.intervalOptions(current: 90).contains(90), "a value set in the panel stays choosable")
    }

    @Test func loopEdits() throws {
        let window = try #require(try TestFixtures.evening().settings?.window)
        let loop = window.settings.season.effects
        #expect(loop == ["Snöfall", "Glittrande stjärnor", "Lugn eld"])
        #expect(EffectLoop.addable(window, effects: loop) == ["Norrsken", "Vintergran", "Polkagris"])
        #expect(EffectLoop.adding("Norrsken", to: loop) == loop + ["Norrsken"])
        #expect(EffectLoop.adding("Snöfall", to: loop) == nil, "no duplicates")
        #expect(EffectLoop.moving(at: 0, by: 1, in: loop) == ["Glittrande stjärnor", "Snöfall", "Lugn eld"])
        #expect(EffectLoop.moving(at: 0, by: -1, in: loop) == nil)
        #expect(EffectLoop.removing(at: 1, from: loop, seasonOn: true) == ["Snöfall", "Lugn eld"])
        #expect(EffectLoop.removing(at: 0, from: ["A", "B"], seasonOn: true) == nil, "an enabled season keeps two")
        #expect(EffectLoop.removing(at: 0, from: ["A", "B"], seasonOn: false) == ["B"])
        let full = (1...16).map { "E\($0)" }
        #expect(EffectLoop.adding("Norrsken", to: full) == nil, "16 at most")

        var empty = window
        empty.effectsAvailable = []
        #expect(EffectLoop.addable(empty, effects: loop).isEmpty)
        #expect(empty.effectChoices == loop, "names already in the loop stay allowed")
    }

    @Test func switchTimer() throws {
        let window = try #require(try TestFixtures.evening().settings?.window)
        let candles = try #require(window.settings.season.switchSetting("switch.window_candles"))
        #expect(SwitchTimer(candles.mode) == .window)
        let times = SwitchTimer.times.setting(from: candles)
        #expect(times == WindowSwitchSetting(id: "switch.window_candles", mode: .times, on: "16:00", off: "23:00"))
        let next = try #require(SwitchTimer.settings(window.settings, with: times))
        #expect(next.season.switchSetting("switch.window_candles") == times)
        #expect(next.season.switchSetting("switch.christmas_tree") == window.settings.season.switchSetting("switch.christmas_tree"), "the other entry stays")
        #expect(SwitchTimer.settings(window.settings, with: WindowSwitchSetting(id: "switch.unknown", mode: .off)) == nil)
        #expect(SwitchTimer.settings(window.settings, with: WindowSwitchSetting(id: "switch.window_candles", mode: .times, on: "16:00", off: "16:00")) == nil)

        let tree = try #require(window.settings.season.switchSetting("switch.christmas_tree"))
        #expect(SwitchTimer.times.setting(from: tree) == tree, "keeps its own times")
        #expect(SwitchTimer.window.setting(from: tree) == WindowSwitchSetting(id: "switch.christmas_tree", mode: .window))
    }

    @Test func sceneDraftRoundTripsAScene() throws {
        let room = try TestFixtures.evening()
        let settings = try #require(room.settings)
        let lights = SceneDraft.lights(settings: settings, room: room)
        #expect(lights == settings.sceneLights)
        let soft = try #require(settings.scene("scene.soft_light"))
        let draft = SceneDraft(scene: soft, lights: lights)
        #expect(draft.lamp("lighting.window")?.effect == "Lugn eld")
        #expect(draft.lighting == soft.lighting, "unchanged lamps write back as they were")
        #expect(draft.goveeChanges(from: soft) == nil)
        #expect(!draft.differs(from: soft))
    }

    @Test func sceneDraftEdits() throws {
        let room = try TestFixtures.evening()
        let settings = try #require(room.settings)
        let lights = settings.sceneLights
        let soft = try #require(settings.scene("scene.soft_light"))
        var draft = SceneDraft(scene: soft, lights: lights)

        // An effect replaces the colour; the lamp is sent without one.
        draft.lamps["lighting.window"]?.effect = "Norrsken"
        draft.lamps["lighting.window"]?.colour = .kelvin(3000)
        #expect(draft.lighting["lighting.window"] == LightValues(power: true, brightness: 40))
        #expect(draft.goveeChanges(from: soft) == ["lighting.window": "Norrsken"])

        // Turning the lamp off clears its effect.
        draft.lamps["lighting.window"]?.on = false
        #expect(draft.goveeChanges(from: soft) == ["lighting.window": String?.none] as [String: String?])
        #expect(draft.lighting["lighting.window"]?.power == false)

        // A lamp the scene no longer sets is left out.
        draft.lamps["lighting.desk"]?.included = false
        #expect(draft.lighting["lighting.desk"] == nil)

        draft.name = "  "
        #expect(!draft.nameIsValid)
        draft.name = " Kväll "
        #expect(draft.trimmedName == "Kväll")
        #expect(draft.differs(from: soft))
    }

    @Test func aPanelLoopStaysUntilChanged() throws {
        let scene = SceneSettings(
            sceneId: "scene.x", name: "X", generation: "g",
            lighting: ["lighting.window": LightValues(power: true, brightness: 50)],
            govee: ["lighting.window": GoveeIntent(fields: ["rotation": ["effects": .array(["A", "B"]), "intervalSeconds": 60]])]
        )
        let lights = [SceneLightView(id: "lighting.window", name: "Window", rgb: true, goveeEffects: true, effects: ["A", "B", "C"])]
        var draft = SceneDraft(scene: scene, lights: lights)
        #expect(draft.lamp("lighting.window")?.keepsLoop == true)
        #expect(draft.goveeChanges(from: scene) == nil)
        draft.lamps["lighting.window"]?.keepsLoop = false
        #expect(draft.goveeChanges(from: scene) == ["lighting.window": String?.none] as [String: String?], "Ingen clears the loop")
        draft.lamps["lighting.window"]?.effect = "C"
        #expect(draft.goveeChanges(from: scene) == ["lighting.window": "C"])
    }

    @Test func blankScene() {
        let lights = [
            SceneLightView(id: "lighting.a", name: "A", colorTemperature: .init(min: 3000, max: 6500)),
            SceneLightView(id: "lighting.b", name: "B"),
        ]
        #expect(SceneDraft.blankLighting(lights) == [
            "lighting.a": LightValues(power: true, brightness: 50, colorTemperature: 3000),
            "lighting.b": LightValues(power: true, brightness: 50),
        ])
    }
}

@Suite("Window and scene writes through the store (mock server)")
@MainActor
struct WindowStoreTests {
    func started() async throws -> (RoomStore, MockTransport) {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live && store.scopes != nil })
        return (store, transport)
    }

    @Test func windowSavesResetsAndReportsConflicts() async throws {
        let (store, transport) = try await started()
        let window = try #require(store.snapshot?.settings?.window)
        var next = window.settings
        next.brightness = 70
        store.change(.window(settings: next, expectedGeneration: window.generation))
        #expect(await waitUntil { store.settingWrite(.window)?.phase == .saved })
        let saved = try #require(store.snapshot?.settings?.window)
        #expect(saved.settings.brightness == 70)
        #expect(saved.generation != window.generation)

        // Someone else saved meanwhile: 409, reload, nothing applied.
        await transport.changeElsewhere { $0.window?.generation = "from-the-panel" }
        next.brightness = 20
        store.change(.window(settings: next, expectedGeneration: saved.generation))
        #expect(await waitUntil { store.settingWrite(.window)?.phase == .conflict })
        #expect(await waitUntil { store.snapshot?.settings?.window?.generation == "from-the-panel" })
        #expect(store.snapshot?.settings?.window?.settings.brightness == 70)

        // Reset to the defaults.
        store.change(.window(settings: nil, expectedGeneration: "from-the-panel"))
        #expect(await waitUntil { store.settingWrite(.window)?.phase == .saved })
        #expect(store.snapshot?.settings?.window?.settings == window.defaults)
        #expect(store.snapshot?.settings?.window?.customized == false)
        store.stop()
    }

    @Test func windowRefusesAnEffectItDoesNotHave() async throws {
        let (store, _) = try await started()
        let window = try #require(store.snapshot?.settings?.window)
        var next = window.settings
        next.season.effects.append("Finns inte")
        store.change(.window(settings: next, expectedGeneration: window.generation))
        #expect(await waitUntil { store.settingWrite(.window)?.phase == .failed(reason: "window_effect_unavailable") })
        store.stop()
    }

    @Test func switchTimerFollowsTheWindowDocument() async throws {
        let (store, _) = try await started()
        let window = try #require(store.snapshot?.settings?.window)
        let candles = try #require(window.settings.season.switchSetting("switch.window_candles"))
        let next = try #require(SwitchTimer.settings(window.settings, with: SwitchTimer.off.setting(from: candles)))
        store.change(.window(settings: next, expectedGeneration: window.generation))
        #expect(await waitUntil { store.snapshot?.switches?.first { $0.id == "switch.window_candles" }?.schedule == .off })
        store.stop()
    }

    @Test func switchCommandIsConfirmedByTheState() async throws {
        let (store, _) = try await started()
        #expect(store.snapshot?.switches?.first { $0.id == "switch.window_candles" }?.on == true)
        store.send(.setSwitch("switch.window_candles", on: false))
        #expect(await waitUntil { store.pending(.switchPower("switch.window_candles"))?.phase == .confirmed })
        #expect(store.snapshot?.switches?.first { $0.id == "switch.window_candles" }?.on == false)
        store.stop()
    }

    @Test func sceneCreateNamesTheSceneAndDeleteRemovesIt() async throws {
        let (store, _) = try await started()
        store.change(.sceneCreate(name: "Fredag", copyFrom: "scene.soft_light"))
        #expect(await waitUntil { store.settingWrite(.sceneCreate)?.phase == .saved })
        let id = try #require(store.settingWrite(.sceneCreate)?.createdSceneId)
        let created = try #require(store.snapshot?.settings?.scene(id))
        #expect(created.name == "Fredag")
        #expect(created.deletable)
        #expect(created.lighting == store.snapshot?.settings?.scene("scene.soft_light")?.lighting, "a copy")
        #expect(await waitUntil { store.snapshot?.lighting.scenes.contains { $0.id == id } == true }, "it can be run")

        // Rename and give the window an effect.
        var lighting = created.lighting
        lighting["lighting.window"] = LightValues(power: true, brightness: 30)
        store.change(.scene(id, name: "Fredagsmys", lighting: lighting, govee: ["lighting.window": "Norrsken"], expectedGeneration: created.generation))
        #expect(await waitUntil { store.settingWrite(.scene(id))?.phase == .saved })
        #expect(store.snapshot?.settings?.scene(id)?.name == "Fredagsmys")
        #expect(store.snapshot?.settings?.scene(id)?.govee(for: "lighting.window")?.effect == "Norrsken")

        let generation = try #require(store.snapshot?.settings?.scene(id)?.generation)
        store.change(.sceneDelete(id, expectedGeneration: generation))
        #expect(await waitUntil { store.settingWrite(.sceneDelete(id))?.phase == .saved })
        #expect(store.snapshot?.settings?.scene(id) == nil)
        store.stop()
    }

    @Test func builtInScenesCannotBeDeleted() async throws {
        let (store, _) = try await started()
        let soft = try #require(store.snapshot?.settings?.scene("scene.soft_light"))
        store.change(.sceneDelete(soft.sceneId, expectedGeneration: soft.generation))
        #expect(await waitUntil { store.settingWrite(.sceneDelete(soft.sceneId))?.phase == .rejectedLike })
        store.stop()
    }
}

private extension SettingWrite.Phase {
    /// Any refusal (the mock answers `409 scene_not_deletable`).
    static var rejectedLike: SettingWrite.Phase { .failed(reason: "scene_not_deletable") }
}
