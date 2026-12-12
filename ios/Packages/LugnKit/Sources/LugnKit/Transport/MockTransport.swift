import Foundation

/// Named mock situations for development and screenshots.
public enum MockScenario: String, Sendable, CaseIterable, Identifiable {
    /// One person, Mysljus, Spotify playing.
    case evening
    /// Resident away, room confirmed empty, lights physically off.
    case away
    /// Two people, Fokus, manual volume, high CO₂, a suggestion.
    case busy
    /// Like evening, but lamps take long enough to show the `slow` phase.
    case slowLamps
    /// Server unreachable.
    case offline

    public var id: String { rawValue }

    var fixture: FixtureLibrary.Scenario {
        switch self {
        case .evening, .slowLamps, .offline: .evening
        case .away: .away
        case .busy: .busy
        }
    }
}

public struct MockConfiguration: Sendable {
    public var scenario: MockScenario
    /// Delay before `GET /state` answers (makes cache-first visible).
    public var initialLatency: Duration
    /// Delay before a command is accepted.
    public var acceptLatency: Duration
    /// Delay from acceptance to the room showing the result.
    public var convergenceDelay: Duration
    public var heartbeatInterval: Duration
    /// The token's scopes. Leave out `.settingsWrite` to show a phone paired
    /// before settings existed.
    public var scopes: [DeviceScope]

    public init(
        scenario: MockScenario = .evening,
        initialLatency: Duration = .milliseconds(600),
        acceptLatency: Duration = .milliseconds(150),
        convergenceDelay: Duration? = nil,
        heartbeatInterval: Duration = .seconds(15),
        scopes: [DeviceScope] = [.stateRead, .commandsWrite, .phoneIngest, .settingsWrite]
    ) {
        self.scopes = scopes
        self.scenario = scenario
        self.initialLatency = initialLatency
        self.acceptLatency = acceptLatency
        self.convergenceDelay = convergenceDelay ?? (scenario == .slowLamps ? .seconds(6) : .milliseconds(900))
        self.heartbeatInterval = heartbeatInterval
    }

    /// No delays; for tests.
    public static func instant(_ scenario: MockScenario = .evening, scopes: [DeviceScope] = [.stateRead, .commandsWrite, .phoneIngest, .settingsWrite]) -> MockConfiguration {
        MockConfiguration(scenario: scenario, initialLatency: .zero, acceptLatency: .zero, convergenceDelay: .zero, heartbeatInterval: .seconds(3600), scopes: scopes)
    }
}

/// An in-process fake Lugn server driven by `ios/Fixtures/mock`.
///
/// It follows the contract's semantics: commands are `accepted` quickly, the
/// lighting intent changes at once (`matchesIntent: false`), the lamps "arrive"
/// later in a `patch`, heartbeats carry no id, and resuming with a current
/// `Last-Event-ID` yields a patch rather than a snapshot.
public actor MockTransport: LugnTransport {
    private let configuration: MockConfiguration
    private var scenes: MockSceneTable
    /// Saved settings answers by request id, for replay (successes only).
    private var settingAnswers: [CommandID: (change: SettingChange, response: SettingResponse)] = [:]
    private var room: StateView
    private var subscribers: [UUID: AsyncThrowingStream<RoomEvent, any Error>.Continuation] = [:]
    private var heartbeat: Task<Void, Never>?
    private var whySequence = 0

    public init(fixtures: FixtureLibrary, configuration: MockConfiguration = MockConfiguration(), now: Date = Date()) throws {
        self.configuration = configuration
        var room = try fixtures.state(configuration.scenario.fixture, rebasedTo: now)
        // The scenario's dates are written for one day; work the wake out for today.
        if let wake = room.wake { Self.place(wake.recomputed(now: now), in: &room) }
        self.room = room
        self.scenes = try fixtures.sceneTable()
    }

    // MARK: LugnTransport

    public func fetchState() async throws(TransportError) -> StateView {
        try await pause(configuration.initialLatency)
        guard configuration.scenario != .offline else { throw .unreachable }
        return room
    }

    public nonisolated func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
        AsyncThrowingStream { continuation in
            let id = UUID()
            continuation.onTermination = { _ in
                Task { await self.unsubscribe(id) }
            }
            Task { await self.subscribe(id, continuation, lastEventID: lastEventID) }
        }
    }

    public func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck {
        try await pause(configuration.acceptLatency)
        guard configuration.scenario != .offline else { throw .unreachable }
        if let (status, code) = rejection(for: command) {
            throw status >= 500 ? .server(status: status, code: code) : .rejected(status: status, code: code)
        }

        if case let .activateScene(scene) = command {
            // Like the engine: intent changes now, lamps follow.
            room.lighting.currentSceneId = scene
            room.lighting.sceneRevision += 1
            setIntent(for: scene)
            bump()
            broadcast(.patch(patch(lighting: room.lighting)))
        }
        let ack = CommandAck(requestId: id, revision: room.revision, confirmed: false)
        let delay = configuration.convergenceDelay
        Task {
            try? await Task.sleep(for: delay)
            self.complete(command)
        }
        return ack
    }

    public func scopes() async throws(TransportError) -> [DeviceScope]? {
        guard configuration.scenario != .offline else { throw .unreachable }
        return configuration.scopes
    }

    /// Like the server: scope check, request-id replay, a stale generation
    /// (or a different `expectedSettings`) is `409 …_changed`, and a saved
    /// change is broadcast as a `settings` patch without a new revision.
    public func change(_ setting: SettingChange, id: CommandID) async throws(TransportError) -> SettingResponse {
        try await pause(configuration.acceptLatency)
        guard configuration.scenario != .offline else { throw .unreachable }
        guard configuration.scopes.contains(.settingsWrite) else { throw .forbidden(code: "insufficient_scope") }
        if let stored = settingAnswers[id] {
            guard stored.change == setting else { throw .rejected(status: 409, code: "request_id_conflict") }
            var replay = stored.response
            replay.replayed = true
            return replay
        }
        if let response = try wakeChange(setting, id: id) {
            settingAnswers[id] = (setting, response)
            return response
        }
        if let response = try lampModeChange(setting, id: id) {
            settingAnswers[id] = (setting, response)
            return response
        }
        guard var settings = room.settings else { throw .rejected(status: 404, code: "setting_unknown") }
        var result = SettingResult()
        var created: SceneID?
        switch setting {
        case let .quick(key, value):
            guard let index = settings.quick.firstIndex(where: { $0.id == key }) else { throw .rejected(status: 404, code: "setting_unknown") }
            guard settings.quick[index].allows(value) else { throw .rejected(status: 400, code: "setting_value_not_allowed") }
            settings.quick[index].value = value
            result.quick = settings.quick
            if key == "musicLight", case let .bool(enabled) = value { setRearMusic(enabled) }

        case let .display(deviceId, new, generation):
            guard var display = settings.display, let index = display.computers.firstIndex(where: { $0.deviceId == deviceId }) else {
                throw .rejected(status: 404, code: "display_computer_unknown")
            }
            guard display.generation == generation else { throw .rejected(status: 409, code: "display_settings_changed") }
            let defaults = display.computers[index].defaults
            display.computers[index].settings = new ?? defaults
            display.computers[index].customized = new.map { $0 != defaults } ?? false
            display.generation = UUID().uuidString.lowercased()
            settings.display = display
            result.display = .some(display)

        case let .musicVolume(new, expected):
            guard var volume = settings.musicVolume else { throw .rejected(status: 404, code: "target_not_configured") }
            guard volume.editable else { throw .server(status: 503, code: "volume_settings_unavailable") }
            guard volume.settings == expected else { throw .rejected(status: 409, code: "volume_settings_changed") }
            volume.settings = new
            settings.musicVolume = volume
            result.musicVolume = .some(volume)
            for index in room.music.targets.indices { room.music.targets[index].volume?.policyEnabled = new.enabled }

        case let .scene(sceneId, name, lighting, govee, generation):
            guard let index = settings.scenes.firstIndex(where: { $0.sceneId == sceneId }) else { throw .rejected(status: 404, code: "scene_not_found") }
            guard settings.scenes[index].generation == generation else { throw .rejected(status: 409, code: "scene_changed") }
            if let govee { try Self.check(govee, lighting: lighting, lights: settings.sceneLights) }
            settings.scenes[index].lighting = lighting
            if let name {
                settings.scenes[index].name = name
                renameScene(sceneId, to: name)
            }
            if let govee { Self.apply(govee, to: &settings.scenes[index]) }
            settings.scenes[index].generation = UUID().uuidString.lowercased()
            scenes[sceneId.rawValue] = lighting
            result.scenes = settings.scenes

        case let .sceneCreate(name, lighting, govee, copyFrom):
            var scene = SceneSettings(sceneId: SceneID(rawValue: "scene.custom_\(UUID().uuidString.lowercased())"), name: name, generation: UUID().uuidString.lowercased(), lighting: [:], deletable: true)
            if let copyFrom {
                guard let source = settings.scene(copyFrom) else { throw .rejected(status: 404, code: "scene_not_found") }
                scene.lighting = source.lighting
                scene.govee = source.govee
            } else if lighting == nil {
                throw .rejected(status: 400, code: "invalid_setting_input")
            }
            if let lighting { scene.lighting = lighting }
            if let govee {
                try Self.check(govee, lighting: scene.lighting, lights: settings.sceneLights)
                Self.apply(govee, to: &scene)
            }
            scene.effects = !scene.govee.isEmpty
            settings.scenes.append(scene)
            scenes[scene.sceneId.rawValue] = scene.lighting
            room.lighting.scenes.append(SceneView(id: scene.sceneId, name: name, icon: nil, canEdit: true, allOff: false))
            result.scenes = settings.scenes
            created = scene.sceneId

        case let .sceneDelete(sceneId, generation):
            guard let index = settings.scenes.firstIndex(where: { $0.sceneId == sceneId }) else { throw .rejected(status: 404, code: "scene_not_found") }
            guard settings.scenes[index].deletable else { throw .rejected(status: 409, code: "scene_not_deletable") }
            guard settings.scenes[index].generation == generation else { throw .rejected(status: 409, code: "scene_changed") }
            settings.scenes.remove(at: index)
            scenes[sceneId.rawValue] = nil
            room.lighting.scenes.removeAll { $0.id == sceneId }
            result.scenes = settings.scenes

        case let .window(new, generation):
            guard var window = settings.window else { throw .server(status: 503, code: "window_settings_unavailable") }
            guard window.editable else { throw .server(status: 503, code: "window_settings_unavailable") }
            guard window.generation == generation else { throw .rejected(status: 409, code: "window_settings_changed") }
            let next = new ?? window.defaults
            if let new {
                let choices = window.effectChoices
                guard new.season.loopIsValid, WindowSettings.Season.intervalRange.contains(new.season.intervalSeconds) else {
                    throw .rejected(status: 400, code: "invalid_setting_input")
                }
                guard new.season.effects.allSatisfy(choices.contains) else { throw .rejected(status: 400, code: "window_effect_unavailable") }
                guard Set(new.season.switches.map(\.id)) == Set(window.settings.season.switches.map(\.id)) else {
                    throw .rejected(status: 400, code: "window_switch_unknown")
                }
                guard new.season.switches.allSatisfy(\.isValid) else { throw .rejected(status: 400, code: "invalid_setting_input") }
            }
            window.settings = next
            window.customized = next != window.defaults
            window.generation = UUID().uuidString.lowercased()
            window.status.brightness = window.status.lit ? next.brightness : nil
            settings.window = window
            result.window = .some(window)
            if var switches = room.switches {
                for index in switches.indices {
                    guard let entry = next.season.switchSetting(switches[index].id) else { continue }
                    switches[index].schedule = SwitchView.Schedule(rawValue: entry.mode.rawValue) ?? .none
                    switches[index].scheduleActive = next.season.enabled
                }
                room.switches = switches
            }

        case .wake, .wakeSkip, .wakeUnskip, .lampMode:
            break // answered by wakeChange and lampModeChange above
        }
        room.settings = settings
        var sections = StatePatch.Sections()
        sections.settings = settings
        if case .musicVolume = setting { sections.music = room.music }
        if case .window = setting { sections.switches = room.switches }
        if case .quick("musicLight", _) = setting { sections.firmware = room.firmware }
        switch setting {
        case .scene, .sceneCreate, .sceneDelete: sections.lighting = room.lighting
        default: break
        }
        broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: Date(), sections: sections)))
        let wire = setting.wire
        let response = SettingResponse(requestId: id, command: wire.command, status: "accepted", replayed: false, result: result, revision: room.revision, createdSceneId: created)
        settingAnswers[id] = (setting, response)
        return response
    }

    /// `settings.wake`, `wakeSkip` and `wakeUnskip`, like the bedtime route:
    /// the routine generation must match, music needs a player, and the
    /// answer carries the `wake` section. `nil` for any other setting.
    private func wakeChange(_ setting: SettingChange, id: CommandID) throws(TransportError) -> SettingResponse? {
        let generation: String
        switch setting {
        case let .wake(_, expected), let .wakeSkip(_, expected), let .wakeUnskip(_, expected): generation = expected
        default: return nil
        }
        guard var wake = room.wake else { throw .rejected(status: 404, code: "routines_unavailable") }
        guard wake.generation == generation else { throw .rejected(status: 409, code: "routines_changed") }
        let now = Date()
        switch setting {
        case let .wake(settings, _):
            guard !settings.music.enabled || wake.musicAvailable else { throw .rejected(status: 409, code: "bedtime_music_unavailable") }
            wake = wake.with(settings, now: now)
        case let .wakeSkip(date, _):
            guard date != nil || wake.upcoming != nil else { throw .rejected(status: 409, code: "wake_nothing_to_skip") }
            wake = wake.skipping(date, now: now)
        case let .wakeUnskip(date, _):
            wake = wake.unskipping(date, now: now)
        default:
            return nil
        }
        wake.generation = UUID().uuidString.lowercased()
        setWake(wake)
        var sections = StatePatch.Sections()
        sections.wake = .some(room.wake)
        sections.routines = .some(room.routines)
        broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: Date(), sections: sections)))
        return SettingResponse(requestId: id, command: setting.wire.command, status: "accepted", replayed: false, result: SettingResult(), revision: room.revision, wake: room.wake)
    }

    /// Like the server: a lamp's looks, refused where the lamp offers none.
    /// The rear's music switch is the Hub's `musicLight`, kept in step.
    private func lampModeChange(_ setting: SettingChange, id: CommandID) throws(TransportError) -> SettingResponse? {
        guard case let .lampMode(light, change) = setting else { return nil }
        guard var firmware = room.firmware, let index = firmware.firstIndex(where: { $0.modes?.lightId == light }),
              let modes = firmware[index].modes else { throw .rejected(status: 404, code: "lamp_unknown") }
        let ambilight = change.film != nil || change.game != nil || change.hold == .ambilight
        let music = change.music != nil || change.hold == .music
        guard (!ambilight || modes.hasAmbilight), (!music || modes.hasMusic), change.beat == nil || modes.beat != nil,
              change.area == nil || modes.area != nil else { throw .rejected(status: 400, code: "lamp_mode_unsupported") }
        var next = modes.applying(change)
        // What the lamp shows now follows a hold at once; auto keeps what it showed.
        switch next.hold {
        case .still: next.now = .still
        case .ambilight: next.now = .ambilight
        case .music: next.now = .music
        case .auto, .unknown: break
        }
        firmware[index].modes = next
        if let enabled = change.music, firmware[index].rear != nil {
            firmware[index].rear?.musicEnabled = enabled
            if var settings = room.settings, let quick = settings.quick.firstIndex(where: { $0.id == "musicLight" }) {
                settings.quick[quick].value = .bool(enabled)
                room.settings = settings
            }
        }
        room.firmware = firmware
        var sections = StatePatch.Sections()
        sections.firmware = firmware
        sections.settings = room.settings
        broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: Date(), sections: sections)))
        return SettingResponse(requestId: id, command: setting.wire.command, status: "accepted", replayed: false, result: SettingResult(), revision: room.revision, firmware: firmware)
    }

    /// Sets the wake and keeps the routine generation and Godnatt's plan in step.
    private func setWake(_ wake: WakeView) { Self.place(wake, in: &room) }

    private static func place(_ wake: WakeView, in room: inout StateView) {
        room.wake = wake
        room.routines?.generation = wake.generation
        guard room.routines?.bedtime != nil else { return }
        room.routines?.bedtime?.plan = wake.upcoming.map {
            WakePlan(at: $0.startAt, time: $0.time, mode: $0.mode == .button ? .button : .auto, music: $0.music)
        }
    }

    /// Test hook: someone else changes the wake (a stale generation for the phone).
    public func changeWakeElsewhere() {
        guard var wake = room.wake else { return }
        wake.generation = UUID().uuidString.lowercased()
        setWake(wake)
    }

    /// Like the server: an effect needs a Govee lamp that offers it, powered
    /// on, without a colour or a colour temperature.
    private static func check(_ govee: [String: String?], lighting: [String: LightValues], lights: [SceneLightView]) throws(TransportError) {
        for case let (lamp, effect?) in govee {
            guard let light = lights.first(where: { $0.id.rawValue == lamp }), light.goveeEffects else {
                throw .rejected(status: 400, code: "invalid_setting_input")
            }
            guard light.effects.isEmpty || light.effects.contains(effect) else { throw .rejected(status: 400, code: "scene_effect_unavailable") }
            let values = lighting[lamp]
            guard values?.power == true, values?.rgb == nil, values?.colorTemperature == nil else {
                throw .rejected(status: 400, code: "invalid_setting_input")
            }
        }
    }

    private static func apply(_ govee: [String: String?], to scene: inout SceneSettings) {
        for (lamp, effect) in govee {
            if let effect {
                scene.govee[lamp] = GoveeIntent(effect: effect)
            } else {
                // Clears the effect or loop; a zone mask stays.
                var fields = scene.govee[lamp]?.fields ?? [:]
                fields["effect"] = nil
                fields["rotation"] = nil
                scene.govee[lamp] = fields.isEmpty ? nil : GoveeIntent(fields: fields)
            }
        }
        scene.effects = !scene.govee.isEmpty
    }

    private func renameScene(_ id: SceneID, to name: String) {
        guard let index = room.lighting.scenes.firstIndex(where: { $0.id == id }) else { return }
        room.lighting.scenes[index].name = name
    }

    /// Test hook: someone else changes the room's settings (a stale generation for the phone).
    public func changeElsewhere(_ body: @Sendable (inout SettingsView) -> Void) {
        guard var settings = room.settings else { return }
        body(&settings)
        room.settings = settings
    }

    // MARK: Streams

    private func subscribe(_ id: UUID, _ continuation: AsyncThrowingStream<RoomEvent, any Error>.Continuation, lastEventID: String?) {
        guard configuration.scenario != .offline else {
            continuation.finish(throwing: TransportError.unreachable)
            return
        }
        subscribers[id] = continuation
        if lastEventID == room.eventID {
            // Resume: the sections that change outside the revision.
            var sections = StatePatch.Sections()
            sections.routines = .some(room.routines)
            sections.environment = .some(room.environment)
            sections.suggestions = room.suggestions
            sections.health = room.health
            sections.music = room.music
            sections.settings = room.settings
            sections.switches = room.switches
            sections.wake = .some(room.wake)
            continuation.yield(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: Date(), sections: sections)))
        } else {
            continuation.yield(.snapshot(room))
        }
        startHeartbeat()
    }

    private func unsubscribe(_ id: UUID) {
        subscribers[id] = nil
        if subscribers.isEmpty {
            heartbeat?.cancel()
            heartbeat = nil
        }
    }

    private func startHeartbeat() {
        guard heartbeat == nil else { return }
        let interval = configuration.heartbeatInterval
        heartbeat = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                self.beat()
            }
        }
    }

    private func beat() {
        broadcast(.heartbeat(Heartbeat(instanceId: room.instanceId, revision: room.revision, serverTime: Date())))
    }

    private func broadcast(_ event: RoomEvent) {
        for continuation in subscribers.values { continuation.yield(event) }
    }

    private func bump() {
        room.revision += 1
        room.generatedAt = Date()
    }

    private func patch(
        lighting: LightingView? = nil,
        music: MusicView? = nil,
        routines: RoutinesView?? = nil,
        why: Bool = true
    ) -> StatePatch {
        var sections = StatePatch.Sections()
        sections.lighting = lighting
        // Firmware zones follow their lights.
        if lighting != nil { sections.firmware = room.firmware }
        sections.music = music
        sections.routines = routines
        if why { sections.why = room.why }
        return StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: room.generatedAt, sections: sections)
    }

    // MARK: Simulation

    private func rejection(for command: RoomCommand) -> (Int, String)? {
        switch command {
        case let .setLightPower(id, _), let .setLightBrightness(id, _), let .setLightColour(id, _):
            guard let light = room.lighting.lights.first(where: { $0.id == id }) else { return (404, "target_not_configured") }
            return light.availability == .unavailable ? (409, "light_unavailable") : nil
        case let .setPlayback(id, _), let .setVolume(id, _), let .playPreset(id, _), let .setVolumeMode(id, _),
             let .fadeVolume(id, _, _), let .cancelFade(id):
            guard let target = room.music.targets.first(where: { $0.id == id }) else { return (404, "target_not_configured") }
            return target.availability == .unavailable ? (409, "player_unavailable") : nil
        case let .selectSource(id, source):
            guard let target = room.music.targets.first(where: { $0.id == id }) else { return (404, "target_not_configured") }
            if target.availability == .unavailable { return (409, "player_unavailable") }
            return target.allowedSources.contains(source) ? nil : (400, "invalid_command_input")
        case let .setSwitch(id, _):
            guard let switchView = room.switches?.first(where: { $0.id == id }) else { return (404, "target_not_configured") }
            return switchView.isAvailable ? nil : (409, "switch_unavailable")
        case let .activateScene(id):
            return room.lighting.scene(id) == nil ? (404, "scene_not_found") : nil
        case let .bedtime(request):
            return request.expectedGeneration == room.routines?.generation ? nil : (409, "generation_conflict")
        case .reapplyScene, .routine, .respondToSuggestion:
            return nil
        case let .setPersonCount(count):
            return (0...10).contains(count) ? nil : (400, "invalid_command_input")
        case let .skipTrack(id, _), let .seek(id, _):
            guard let target = room.music.targets.first(where: { $0.id == id }) else { return (404, "target_not_configured") }
            return target.availability == .unavailable ? (409, "player_unavailable") : nil
        case let .playSpotify(id, request):
            guard let spotify = room.spotify?.target(id) else { return (503, "spotify_unavailable") }
            let reach = request.place == .computer ? spotify.canPlayOn.computer : spotify.canPlayOn.speaker
            return reach ? nil : (409, "spotify_device_unavailable")
        case let .transferSpotify(id, place):
            guard let spotify = room.spotify?.target(id) else { return (503, "spotify_unavailable") }
            let reach = place == .computer ? spotify.canPlayOn.computer : spotify.canPlayOn.speaker
            return reach ? nil : (409, "spotify_device_unavailable")
        case let .queueSpotify(id, _), let .setShuffle(id, _), let .setRepeat(id, _):
            guard let spotify = room.spotify?.target(id) else { return (503, "spotify_unavailable") }
            return spotify.active ? nil : (409, "spotify_nothing_playing")
        }
    }

    private func complete(_ command: RoomCommand) {
        switch command {
        case .skipTrack, .seek, .playSpotify, .queueSpotify, .setShuffle, .setRepeat, .transferSpotify:
            completeSpotify(command)

        case .activateScene, .reapplyScene:
            for index in room.lighting.lights.indices where room.lighting.lights[index].availability != .unavailable {
                arrive(index)
                room.lighting.lights[index].overridden = []
            }
            if case let .activateScene(id) = command, let name = room.lighting.scene(id)?.name {
                record(.lighting, "Valde \(name)")
            }
            bump()
            broadcast(.patch(patch(lighting: room.lighting)))

        case let .setLightPower(id, on):
            setRearMode(id, on: on)
            updateLight(id) { light in
                light.intent.power = on
                // A lamp turned on from 0 comes up at full, like a real one.
                if on, (light.intent.brightness ?? 0) < 1 { light.intent.brightness = 100 }
                if !light.overridden.contains(.power) { light.overridden.append(.power) }
            }
            if let index = room.lighting.lights.firstIndex(where: { $0.id == id }) { arrive(index) }
            bump()
            broadcast(.patch(patch(lighting: room.lighting, why: false)))

        case let .setLightBrightness(id, percent):
            updateLight(id) { light in
                light.intent.power = true
                light.intent.brightness = percent
                if !light.overridden.contains(.brightness) { light.overridden.append(.brightness) }
            }
            if let index = room.lighting.lights.firstIndex(where: { $0.id == id }) { arrive(index) }
            bump()
            broadcast(.patch(patch(lighting: room.lighting, why: false)))

        case let .setLightColour(id, colour):
            // A colour by hand holds the rear as its own colour.
            if let index = room.firmware?.firstIndex(where: { $0.rear?.lightId == id }) { room.firmware?[index].rear?.mode = "solid" }
            updateLight(id) { light in
                light.intent.power = true
                switch colour {
                case let .kelvin(k):
                    light.intent.colorTemperature = k
                    light.intent.rgb = nil
                    if !light.overridden.contains(.colorTemperature) { light.overridden.append(.colorTemperature) }
                case let .rgb(r, g, b):
                    light.intent.rgb = [r, g, b]
                    light.intent.colorTemperature = nil
                    if !light.overridden.contains(.rgb) { light.overridden.append(.rgb) }
                }
            }
            if let index = room.lighting.lights.firstIndex(where: { $0.id == id }) { arrive(index) }
            bump()
            broadcast(.patch(patch(lighting: room.lighting, why: false)))

        case let .setPlayback(id, playing):
            updateTarget(id) { target in
                target.observed.playback = playing ? .playing : .paused
                target.playback?.manualPause = !playing
                target.playback?.activityReason = playing ? "already_playing" : "manual_pause"
            }
            // Spotify's clock stops and starts with the player.
            let now = Date()
            updateSpotify(id) { target, _ in
                guard target.active else { return }
                if let position = target.position(at: now) {
                    target.progress = SpotifyProgress(positionMs: Int(position * 1000), observedAt: now)
                }
                target.playing = playing
            }
            bump()
            var sections = patch(music: room.music, why: false).sections
            sections.spotify = .some(room.spotify)
            broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: room.generatedAt, sections: sections)))

        case let .setVolume(id, level):
            updateTarget(id) { target in
                target.observed.volume = level
                target.volume?.mode = .manual
                target.volume?.controller = .you
                target.volume?.activityReason = "manual_hold"
            }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .playPreset(id, preset):
            updateTarget(id) { target in
                target.observed.playback = .playing
                target.playback?.manualPause = false
                switch preset {
                case .spotifyDJ:
                    target.observed.source = "Spotify"
                    target.observed.title = "Nattregn"
                    target.observed.artist = "Lugna Gatan"
                case .optical:
                    target.observed.source = "Optical"
                    target.observed.title = nil
                    target.observed.artist = nil
                case .unknown:
                    break
                }
            }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .selectSource(id, source):
            updateTarget(id) { target in
                target.observed.source = source
                if source.lowercased().contains("optical") {
                    target.observed.title = nil
                    target.observed.artist = nil
                    target.observed.album = nil
                }
            }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .fadeVolume(id, level, _):
            // The example room arrives at once.
            updateTarget(id) { target in
                target.observed.volume = min(max(level, 0), 1)
                target.fade = nil
            }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .cancelFade(id):
            updateTarget(id) { $0.fade = nil }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .setSwitch(id, on):
            guard let index = room.switches?.firstIndex(where: { $0.id == id }) else { break }
            room.switches?[index].on = on
            room.switches?[index].observedAt = Date()
            bump()
            var sections = StatePatch.Sections()
            sections.switches = room.switches
            broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: room.generatedAt, sections: sections)))

        case let .setVolumeMode(id, mode):
            updateTarget(id) { target in
                target.volume?.mode = mode
                target.volume?.controller = mode == .auto ? .lugn : .you
                target.volume?.activityReason = mode == .auto ? "active" : "manual_hold"
                if mode == .auto, let auto = target.volume?.target { target.observed.volume = auto }
            }
            bump()
            broadcast(.patch(patch(music: room.music, why: false)))

        case let .bedtime(request):
            var routines = room.routines
            routines?.generation = UUID().uuidString.lowercased()
            switch request.action {
            case .start, .plan:
                if let time = request.wakeTime, let mode = request.mode, mode != .noMorning {
                    routines?.bedtime?.plan = WakePlan(at: nextOccurrence(of: time), time: time, mode: mode == .auto ? .auto : .button, music: request.music)
                } else {
                    routines?.bedtime?.plan = nil
                }
                if request.action == .start {
                    routines?.running = [RunningRoutine(routineId: .bedtimeNight, runId: UUID().uuidString.lowercased(), startedAt: Date())]
                    record(.lighting, "Godnatt: ljuset tonar ut")
                }
            case .clear:
                routines?.bedtime?.plan = nil
            case .morning:
                routines?.running = [RunningRoutine(routineId: .bedtimeMorning, runId: UUID().uuidString.lowercased(), startedAt: Date())]
            }
            room.routines = routines
            broadcast(.patch(patch(routines: .some(room.routines))))

        case let .routine(id, action):
            var routines = room.routines
            switch action {
            case .start: routines?.running.append(RunningRoutine(routineId: id, runId: UUID().uuidString.lowercased(), startedAt: Date()))
            case .cancel: routines?.running.removeAll { $0.routineId == id }
            case .snooze, .skip: break
            }
            room.routines = routines
            broadcast(.patch(patch(routines: .some(room.routines), why: false)))

        case let .setPersonCount(count):
            var sections = StatePatch.Sections()
            room.presence.exitPending = nil
            if count == 0 {
                // Confirmed empty: the lights go off, Lugn keeps its intent.
                room.presence.state = .confirmedEmpty
                room.presence.personCount = 0
                for index in room.lighting.lights.indices where room.lighting.lights[index].availability != .unavailable {
                    room.lighting.lights[index].observed = LightValues(power: false)
                    room.lighting.lights[index].matchesIntent = room.lighting.lights[index].intent.power != true
                }
                sections.lighting = room.lighting
                record(.presence, "Släckte: rummet är tomt")
            } else {
                room.presence.state = .occupied
                room.presence.personCount = count
                record(.presence, count == 1 ? "En person i rummet" : "\(count) personer i rummet")
            }
            bump()
            sections.presence = room.presence
            sections.why = room.why
            broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: room.generatedAt, sections: sections)))

        case let .respondToSuggestion(id, _):
            room.suggestions.removeAll { $0.id == id }
            var sections = StatePatch.Sections()
            sections.suggestions = room.suggestions
            broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: Date(), sections: sections)))
        }
    }

    private func setIntent(for scene: SceneID) {
        let table = scenes[scene.rawValue] ?? [:]
        for index in room.lighting.lights.indices {
            let id = room.lighting.lights[index].id.rawValue
            room.lighting.lights[index].intent = table[id] ?? LightValues(power: false, brightness: 0, colorTemperature: 2700)
            if room.lighting.lights[index].availability != .unavailable {
                room.lighting.lights[index].matchesIntent = room.lighting.lights[index].observed == observedValues(room.lighting.lights[index].intent)
            }
        }
    }

    /// The light reaches its intent.
    private func arrive(_ index: Int) {
        room.lighting.lights[index].observed = observedValues(room.lighting.lights[index].intent)
        room.lighting.lights[index].matchesIntent = true
    }

    private func observedValues(_ intent: LightValues) -> LightValues {
        intent.power == true ? intent : LightValues(power: false)
    }

    /// The lamp15 rear's mode after a power command: off, or its own colour.
    private func setRearMode(_ id: LightID, on: Bool) {
        guard var firmware = room.firmware else { return }
        for index in firmware.indices where firmware[index].rear?.lightId == id {
            let current = firmware[index].rear?.mode
            firmware[index].rear?.mode = on ? (current == "off" || current == nil ? "solid" : current) : "off"
        }
        room.firmware = firmware
    }

    /// The Hub's music switch, mirrored on the rear.
    private func setRearMusic(_ enabled: Bool) {
        guard var firmware = room.firmware else { return }
        for index in firmware.indices where firmware[index].rear != nil {
            firmware[index].rear?.musicEnabled = enabled
        }
        room.firmware = firmware
    }

    private func updateLight(_ id: LightID, _ body: (inout LightView) -> Void) {
        guard let index = room.lighting.lights.firstIndex(where: { $0.id == id }) else { return }
        body(&room.lighting.lights[index])
    }

    /// Spotify in the example room: a skip takes the queue's next track, a
    /// playlist starts at its first track (or the one asked for).
    private func completeSpotify(_ command: RoomCommand) {
        let now = Date()
        switch command {
        case let .skipTrack(id, step):
            updateSpotify(id) { target, view in
                guard step == .next, !target.queue.isEmpty else {
                    target.progress = SpotifyProgress(positionMs: 0, observedAt: now)
                    return
                }
                if let current = target.track {
                    view.recent.insert(SpotifyRecent(track: current, playedAt: now, contextUri: target.context?.uri), at: 0)
                    view.recent = Array(view.recent.prefix(10))
                }
                target.track = target.queue.removeFirst()
                target.progress = SpotifyProgress(positionMs: 0, observedAt: now)
            }
        case let .seek(id, seconds):
            updateSpotify(id) { target, _ in
                target.progress = SpotifyProgress(positionMs: Int(seconds * 1000), observedAt: now)
            }
        case let .playSpotify(id, request):
            updateSpotify(id) { target, view in
                let known = ([target.track].compactMap(\.self) + target.queue + view.recent.map(\.track))
                if let playlist = view.playlists.first(where: { $0.uri == request.uri }) {
                    target.context = SpotifyContext(uri: playlist.uri, kind: .playlist, name: playlist.name, artwork: playlist.artwork)
                    target.track = request.offsetUri.flatMap { offset in known.first { $0.uri == offset } }
                        ?? SpotifyTrack(uri: "spotify:track:00000000000000000first", title: "Första spåret", artists: ["Exempelartist"], album: playlist.name, durationMs: 200_000)
                } else if let track = known.first(where: { $0.uri == (request.offsetUri ?? request.uri) }) {
                    target.track = track
                    if request.uri.hasPrefix("spotify:track:") { target.context = nil }
                }
                target.progress = SpotifyProgress(positionMs: 0, observedAt: now)
                if let shuffle = request.shuffle { target.shuffle = shuffle }
                Self.place(&target, request.place)
            }
        case let .queueSpotify(id, uri):
            updateSpotify(id) { target, view in
                guard let track = (target.queue + view.recent.map(\.track)).first(where: { $0.uri == uri }) else { return }
                target.queue.insert(track, at: 0)
            }
        case let .setShuffle(id, enabled):
            updateSpotify(id) { target, _ in target.shuffle = enabled }
        case let .setRepeat(id, mode):
            updateSpotify(id) { target, _ in target.repeat = mode }
        case let .transferSpotify(id, place):
            updateSpotify(id) { target, _ in
                if let position = target.position(at: now) {
                    target.progress = SpotifyProgress(positionMs: Int(position * 1000), observedAt: now)
                }
                Self.place(&target, place)
            }
        default:
            return
        }
        // The player's own feedback follows Spotify.
        for target in room.spotify?.targets ?? [] {
            updateTarget(target.id) { player in
                guard target.active, let track = target.track else { return }
                player.observed.playback = target.playing ? .playing : .paused
                player.observed.source = "Spotify"
                player.observed.title = track.title
                player.observed.artist = track.artistLine
                player.observed.album = track.album
            }
        }
        bump()
        var sections = StatePatch.Sections()
        sections.music = room.music
        sections.spotify = .some(room.spotify)
        broadcast(.patch(StatePatch(instanceId: room.instanceId, revision: room.revision, generatedAt: room.generatedAt, sections: sections)))
    }

    private static func place(_ target: inout SpotifyTarget, _ place: SpotifyPlace) {
        target.placement = place == .computer ? .computer : .speaker
        target.device = place == .computer ? SpotifyDevice(name: "Datorn", type: .computer) : SpotifyDevice(name: "Rummet", type: .speaker)
        target.active = true
        target.playing = true
    }

    private func updateSpotify(_ id: MusicTargetID, _ body: (inout SpotifyTarget, inout SpotifyView) -> Void) {
        guard var view = room.spotify, let index = view.targets.firstIndex(where: { $0.id == id }) else { return }
        var target = view.targets[index]
        body(&target, &view)
        view.targets[index] = target
        room.spotify = view
    }

    private func updateTarget(_ id: MusicTargetID, _ body: (inout MusicTargetView) -> Void) {
        guard let index = room.music.targets.firstIndex(where: { $0.id == id }) else { return }
        body(&room.music.targets[index])
    }

    private func record(_ domain: WhyDomain, _ text: String) {
        whySequence += 1
        let entry = WhyEntry(id: "mock-\(whySequence)", at: Date(), domain: domain, outcome: .acted, text: text, trigger: "Telefon", conditions: [])
        room.why = Array(([entry] + room.why).prefix(30))
    }

    private func nextOccurrence(of time: String) -> Date {
        let parts = time.split(separator: ":").compactMap { Int($0) }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Stockholm") ?? .current
        let components = DateComponents(hour: parts.first ?? 7, minute: parts.last ?? 0)
        return calendar.nextDate(after: Date(), matching: components, matchingPolicy: .nextTime) ?? Date().addingTimeInterval(8 * 3600)
    }

    private func pause(_ duration: Duration) async throws(TransportError) {
        guard duration > .zero else { return }
        do { try await Task.sleep(for: duration) } catch { throw .unreachable }
    }
}
