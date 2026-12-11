import Foundation
import LugnKit
import Testing

/// The server's generated fixtures (`ios/Fixtures/api`, byte-identical copies
/// of `docs/api/fixtures`) must decode into LugnKit models with nothing
/// dropped or renamed: decode → encode must reproduce the original JSON
/// (explicit `null` and absent are treated as equal).
@Suite("Server contract fixtures")
struct ContractFixtureTests {
    @Test func stateViewDecodesExactly() throws {
        #expect(try roundTripDifference(StateView.self, "api/state.json") == nil)
        #expect(try roundTripDifference(StateView.self, "api/event-snapshot.json") == nil)
    }

    @Test func statePatchDecodesExactly() throws {
        #expect(try roundTripDifference(StatePatch.self, "api/event-patch.json") == nil)
    }

    @Test func deviceAPIPayloadsDecodeExactly() throws {
        #expect(try roundTripDifference(PairRequest.self, "api/pair-request.json") == nil)
        #expect(try roundTripDifference(PairResponse.self, "api/pair-response.json") == nil)
        #expect(try roundTripDifference(PairingCode.self, "api/pairing-code.json") == nil)
        #expect(try roundTripDifference(MeResponse.self, "api/me.json") == nil)
        #expect(try roundTripDifference(CommandRequest.self, "api/command-request.json") == nil)
        #expect(try roundTripDifference(CommandRequest.self, "api/command-bedtime-request.json") == nil)
        #expect(try roundTripDifference(CommandResponse.self, "api/command-response.json") == nil)
        #expect(try roundTripDifference(CommandResponse.self, "api/command-replayed.json") == nil)
        #expect(try roundTripDifference(CommandResponse.self, "api/command-bedtime-response.json") == nil)
        #expect(try roundTripDifference(APIErrorBody.self, "api/error-unauthorized.json") == nil)
        #expect(try roundTripDifference(APIErrorBody.self, "api/error-request-id-conflict.json") == nil)
        #expect(try roundTripDifference(PhoneConfigResponse.self, "api/phone-config.json") == nil)
        #expect(try roundTripDifference(PhoneObservationBatch.self, "api/phone-observations-request.json") == nil)
        #expect(try roundTripDifference(PhoneObservationResponse.self, "api/phone-observations-response.json") == nil)
    }

    @Test func stateViewContent() throws {
        let state = try TestFixtures.serverState()
        #expect(state.apiVersion == 1)
        #expect(state.eventID == "f1x7e5a3c0de-21")
        #expect(state.presence.state == .occupied)
        #expect(state.presence.personCount == 1)
        #expect(state.lighting.currentSceneId == "scene.soft_light")
        #expect(state.lighting.scene("scene.soft_light")?.icon == .moon)
        #expect(state.lighting.scene("scene.cozy")?.icon == nil, "user presets have no icon")
        #expect(state.lighting.scenes.first { $0.allOff }?.id == "scene.all_off")
        let desk = try #require(state.lighting.lights.first { $0.id == "lighting.desk" })
        #expect(desk.overridden == [.brightness])
        let ceiling = try #require(state.lighting.lights.first { $0.id == "lighting.ceiling" })
        #expect(ceiling.observed.brightness == nil, "unknown, not zero")
        #expect(ceiling.intent.brightness == 0)
        let music = try #require(state.music.primary)
        #expect(music.observed.playback == .playing)
        #expect(music.volume?.controller == .lugn)
        #expect(music.playback?.activityReason == "awaiting_new_entry")
        #expect(state.routines?.bedtime?.plan?.time == "07:00")
        #expect(state.environment?.pm25.value == nil)
        #expect(state.phone.devices.first?.signals.geofence["home"]?.inside == true)
        #expect(state.phone.facts.charging?.charging == true)
        #expect(state.why.first?.trigger == "Manuellt")
        #expect(state.why.contains { $0.outcome == .skipped })
    }

    @Test func eventsTextParsesIntoTheContractEvents() throws {
        let text = try TestFixtures.text("api/events.txt")
        var parser = SSEParser()
        var messages: [SSEMessage] = []
        for line in SSELineSplitter.lines(of: text) {
            if let message = parser.feed(line) { messages.append(message) }
        }
        #expect(messages.map(\.event) == ["snapshot", "patch", "patch", "patch", "patch"])
        #expect(messages.map(\.lastEventID) == ["f1x7e5a3c0de-7", "f1x7e5a3c0de-18", "f1x7e5a3c0de-20", "f1x7e5a3c0de-20", "f1x7e5a3c0de-21"])
        #expect(messages.first?.retry == nil, "retry is a separate, data-less block")

        let events = try messages.compactMap(RoomEvent.decode)
        guard case var .snapshot(state)? = events.first else {
            Issue.record("first event is not a snapshot")
            return
        }
        for event in events.dropFirst() {
            guard case let .patch(patch) = event else {
                Issue.record("expected patch")
                continue
            }
            state = try #require(state.applying(patch))
        }
        // The replayed stream converges on the final state.
        let final = try TestFixtures.serverState()
        #expect(state.revision == final.revision)
        #expect(state.lighting == final.lighting)
        #expect(state.routines == final.routines)
        #expect(state.phone == final.phone)
    }

    @Test func patchReplacesOnlyListedSections() throws {
        let state = try TestFixtures.serverState()
        let patch = try TestFixtures.library.decode(StatePatch.self, "api/event-patch.json")
        #expect(patch.sections.names == ["lighting", "routines", "why"])
        let next = try #require(state.applying(patch))
        #expect(next.lighting == patch.sections.lighting)
        #expect(next.routines?.bedtime?.plan == nil, "routines replaced wholesale")
        #expect(next.music == state.music, "unlisted sections untouched")
        #expect(next.revision == state.revision, "an older patch never lowers the revision")

        var other = patch
        other.instanceId = "restarted"
        #expect(state.applying(other) == nil, "another instance needs a fresh snapshot")
    }

    @Test func patchDistinguishesNullFromAbsent() throws {
        let json = #"{"instanceId":"a","revision":2,"generatedAt":1,"sections":{"routines":null}}"#
        let patch = try JSONDecoder.lugn().decode(StatePatch.self, from: Data(json.utf8))
        #expect(patch.sections.routines != nil, "present")
        #expect(patch.sections.routines! == nil, "and null")
        #expect(patch.sections.environment == nil, "absent")
    }

    @Test func unknownEnumValuesDegradeInsteadOfFailing() throws {
        var json = try TestFixtures.text("api/state.json")
        json = json
            .replacingOccurrences(of: "\"state\": \"occupied\"", with: "\"state\": \"levitating\"")
            .replacingOccurrences(of: "\"icon\": \"moon\"", with: "\"icon\": \"hologram\"")
            .replacingOccurrences(of: "\"playback\": \"playing\"", with: "\"playback\": \"buffering\"")
        let state = try JSONDecoder.lugn().decode(StateView.self, from: Data(json.utf8))
        #expect(state.presence.state == .unknown)
        #expect(state.lighting.scene("scene.soft_light")?.icon == .unknown)
        #expect(state.music.primary?.observed.playback == .unknown)
    }
}

@Suite("Command wire format")
struct CommandWireTests {
    @Test func sceneActivationMatchesTheFixture() throws {
        let fixture = try TestFixtures.library.decode(CommandRequest.self, "api/command-request.json")
        let wire = RoomCommand.activateScene("scene.soft_light").wire
        #expect(CommandRequest(requestId: fixture.requestId, command: wire.command, input: wire.input) == fixture)
    }

    @Test func bedtimePlanMatchesTheFixture() throws {
        let fixture = try TestFixtures.library.decode(CommandRequest.self, "api/command-bedtime-request.json")
        let request = BedtimeRequest(
            action: .plan,
            wakeTime: "07:00",
            mode: .auto,
            music: false,
            expectedGeneration: "6e5e2cd0-585d-4238-8829-14c04bffff4c",
            requestId: "fixture-bedtime-plan"
        )
        let wire = RoomCommand.bedtime(request).wire
        #expect(wire.command == fixture.command)
        #expect(wire.input == fixture.input)
    }

    @Test func otherCommandsUseContractNamesAndInputs() {
        let room: MusicTargetID = "music.room"
        #expect(RoomCommand.setPlayback(room, playing: true).wire.command == "music.play")
        #expect(RoomCommand.setPlayback(room, playing: false).wire.command == "music.pause")
        #expect(RoomCommand.setVolume(room, level: 0.3).wire.input == ["target": "music.room", "volume": 0.3])
        #expect(RoomCommand.setVolumeMode(room, .manual).wire == ("music.setVolumeAuthority", ["target": "music.room", "mode": "manual"]))
        #expect(RoomCommand.playPreset(room, .spotifyDJ).wire.input["preset"] == "spotify_dj")
        #expect(RoomCommand.setLightBrightness("lighting.desk", percent: 40).wire.input == ["target": "lighting.desk", "values": ["power": true, "brightness": 40]])
        #expect(RoomCommand.reapplyScene.wire == ("lighting.reapplyScene", [:]))
        #expect(RoomCommand.bedtime(BedtimeRequest(action: .start, wakeTime: "06:30", mode: .noMorning, expectedGeneration: "g", requestId: "r")).wire.input["mode"] == "none")
        #expect(RoomCommand.routine("bedtime-morning", .snooze).wire.input == ["id": "bedtime-morning", "action": "snooze"])
    }

    @Test func commandIDsAreUUIDs() {
        #expect(UUID(uuidString: CommandID.make().rawValue) != nil)
    }
}

@Suite("Mock scenario fixtures")
struct MockFixtureTests {
    @Test("Every mock scenario decodes exactly", arguments: FixtureLibrary.Scenario.allCases)
    func decodes(_ scenario: FixtureLibrary.Scenario) throws {
        #expect(try roundTripDifference(StateView.self, "mock/\(scenario.rawValue).json") == nil)
        let state = try TestFixtures.library.state(scenario)
        #expect(state.lighting.scenes.contains { $0.allOff })
        #expect(state.why.map(\.at) == state.why.map(\.at).sorted(by: >), "why is newest first")
    }

    @Test func scenarioContent() throws {
        let away = try TestFixtures.library.state(.away)
        #expect(away.presence.state == .confirmedEmpty)
        #expect(away.presence.home.state == .away)
        #expect(away.lighting.lights.allSatisfy { $0.observed.power != true }, "physically off")
        #expect(!away.lighting.isConverged, "intent kept while empty, so matchesIntent is false")

        let busy = try TestFixtures.library.state(.busy)
        #expect(busy.presence.personCount == 2)
        #expect(busy.music.primary?.volume?.controller == .you)
        #expect(!busy.suggestions.isEmpty)
        let now = busy.generatedAt
        #expect(busy.environment?.pm25.isStale(at: now) == true)
        #expect(busy.environment?.airLevel(at: now) == .elevated, "stale PM2.5 ignored; CO₂ decides")
    }

    @Test func rebasingShiftsEveryTimestampByTheSameOffset() throws {
        let original = try TestFixtures.evening()
        let now = Date(timeIntervalSince1970: 1_900_000_000)
        let rebased = try TestFixtures.library.state(.evening, rebasedTo: now)
        let offset = now.timeIntervalSince(original.generatedAt)
        #expect(rebased.generatedAt == now)
        #expect(abs(rebased.session.startedAt!.timeIntervalSince(original.session.startedAt!) - offset) < 0.001)
        #expect(abs(rebased.why[0].at.timeIntervalSince(original.why[0].at) - offset) < 0.001)
    }

    @Test func mockSceneTableCoversEverySceneAndLight() throws {
        let state = try TestFixtures.evening()
        let table = try TestFixtures.library.sceneTable()
        for scene in state.lighting.scenes {
            let entry = try #require(table[scene.id.rawValue], "missing \(scene.id)")
            for light in state.lighting.lights {
                #expect(entry[light.id.rawValue] != nil, "\(scene.id) lacks \(light.id)")
            }
        }
    }
}

@Suite("Server address policy")
struct ServerAddressTests {
    func accepts(_ text: String) -> Bool { (try? ServerAddress.parse(text).get()) != nil }

    @Test func httpsIsAllowedAnywhere() throws {
        #expect(try ServerAddress.parse("https://relay.tail1234.ts.net:8789/").get().absoluteString == "https://relay.tail1234.ts.net:8789")
        #expect(accepts("https://lugn.example.com"))
        #expect(accepts("https://203.0.113.9:8789"))
    }

    @Test("HTTP to loopback and the local network", arguments: [
        "http://127.0.0.1:8789", "http://localhost:8789", "http://[::1]:8789",
        "http://192.168.1.20:8789", "http://10.0.0.5:8789", "http://172.16.0.1:8789", "http://172.31.255.254",
        "http://169.254.3.4:8789", "http://[fe80::1]:8789",
        "http://roomhost.local:8789", "http://RoomHost.local", "http://roomhost:8789",
    ])
    func localHTTPIsAllowed(_ text: String) {
        #expect(accepts(text), "\(text)")
    }

    @Test("HTTP anywhere else is refused", arguments: [
        "http://lugn.example.com:8789", "http://relay.tail1234.ts.net:8789", "http://100.101.102.103:8789",
        "http://172.32.0.1", "http://172.15.0.1", "http://8.8.8.8", "http://192.169.1.1",
        "http://127.evil.example", "http://192.168.1.1.evil.example", "http://roomhost.local.evil.com",
        "http://[2001:db8::1]",
    ])
    func remoteHTTPIsRefused(_ text: String) {
        #expect(ServerAddress.parse(text) == .failure(.insecureHTTP), "\(text)")
    }

    @Test func rejectsJunk() {
        #expect(ServerAddress.parse("  ") == .failure(.empty))
        #expect(ServerAddress.parse("lugn.local") == .failure(.malformed))
        #expect(ServerAddress.parse("ftp://lugn.local") == .failure(.unsupportedScheme))
        #expect(ServerAddress.parse("javascript://lugn.local") == .failure(.unsupportedScheme))
        #expect(ServerAddress.parse("https://user:pw@lugn.example.com") == .failure(.unexpectedComponents))
        #expect(ServerAddress.parse("https://lugn.example.com?x=1") == .failure(.unexpectedComponents))
        #expect(ServerAddress.parse("https://lugn.example.com/api") == .failure(.unexpectedComponents))
    }

    @Test func displayHost() throws {
        #expect(ServerAddress.displayHost(try ServerAddress.parse("http://192.168.1.20:8789").get()) == "192.168.1.20:8789")
        #expect(ServerAddress.displayHost(try ServerAddress.parse("https://lugn.example.com").get()) == "lugn.example.com")
    }
}

@Suite("Pairing link (untrusted input)")
struct PairingLinkTests {
    @Test func parsesThePanelsLink() throws {
        // The example from docs/IOS-API.md.
        let link = try PairingLink.parse("lugn://pair?server=https%3A%2F%2Flugn.example.ts.net%3A8789&code=7K3Q-M9TD").get()
        #expect(link.server.absoluteString == "https://lugn.example.ts.net:8789")
        #expect(link.code == "7K3Q-M9TD")
        #expect(link.host == "lugn.example.ts.net:8789")
    }

    @Test func acceptsALanServer() throws {
        let link = try PairingLink.parse("lugn://pair?server=http%3A%2F%2F192.168.1.20%3A8789&code=jnaj4are").get()
        #expect(link.server.absoluteString == "http://192.168.1.20:8789")
    }

    @Test func refusesPlainHTTPToTheInternet() {
        #expect(PairingLink.parse("lugn://pair?server=http%3A%2F%2Fevil.example.com%3A8789&code=7K3Q-M9TD") == .failure(.server(.insecureHTTP)))
    }

    @Test("Malformed links are refused", arguments: [
        ("https://pair?server=https%3A%2F%2Fa.b&code=7K3Q-M9TD", PairingLink.Problem.notAPairingLink),
        ("lugn://unpair?server=https%3A%2F%2Fa.b&code=7K3Q-M9TD", .notAPairingLink),
        ("lugn://pair/extra?server=https%3A%2F%2Fa.b&code=7K3Q-M9TD", .notAPairingLink),
        ("lugn://pair?server=https%3A%2F%2Fa.b", .malformedQuery),
        ("lugn://pair?server=https%3A%2F%2Fa.b&code=7K3Q-M9TD&token=x", .malformedQuery),
        ("lugn://pair?server=https%3A%2F%2Fa.b&server=https%3A%2F%2Fc.d&code=7K3Q-M9TD", .malformedQuery),
        ("lugn://pair?server=https%3A%2F%2Fa.b&code=7K3Q-M9TI", .code),
        ("lugn://pair?server=https%3A%2F%2Fa.b&code=7K3Q-M9T", .code),
        ("lugn://pair?server=https%3A%2F%2Fa.b%2Fpath&code=7K3Q-M9TD", .server(.unexpectedComponents)),
        ("lugn://pair?server=https%3A%2F%2Fuser%40a.b&code=7K3Q-M9TD", .server(.unexpectedComponents)),
    ])
    func refuses(_ pair: (String, PairingLink.Problem)) {
        #expect(PairingLink.parse(pair.0) == .failure(pair.1), "\(pair.0)")
    }

    @Test func codePatternMatchesTheContract() {
        #expect(PairingLink.isValidCode("JNAJ-4ARE"))
        #expect(PairingLink.isValidCode("jnaj4are"))
        for bad in ["JNAJ-4ARI", "JNAJ-4ARL", "JNAJ-4ARO", "JNAJ-4ARU", "JNAJ--4ARE", "JNAJ 4ARE", "", "JNAJ-4AREX"] {
            #expect(!PairingLink.isValidCode(bad), "\(bad)")
        }
    }
}

@Suite("Device name")
struct DeviceNameTests {
    @Test func swedishGenitive() {
        #expect(DeviceName.owned(by: "Lisa") == "Lisas iPhone")
        #expect(DeviceName.owned(by: "Lars") == "Lars iPhone")
        #expect(DeviceName.owned(by: "Max") == "Max iPhone")
        #expect(DeviceName.owned(by: "  ") == "Min iPhone")
    }

    @Test func suggestionAvoidsTheGenericName() {
        #expect(DeviceName.suggestion(deviceName: "iPhone", model: "iPhone", remembered: nil, owner: "Lisa") == "Lisas iPhone")
        #expect(DeviceName.suggestion(deviceName: "Köksluren", model: "iPhone", remembered: nil, owner: "Lisa") == "Köksluren")
        #expect(DeviceName.suggestion(deviceName: "iPhone", model: "iPhone", remembered: "Sovrummet", owner: "Lisa") == "Sovrummet")
    }

    @Test func validation() {
        #expect(DeviceName.normalized("  Lisas iPhone ") == "Lisas iPhone")
        #expect(DeviceName.normalized("") == nil)
        #expect(DeviceName.normalized(String(repeating: "a", count: 65)) == nil)
        #expect(DeviceName.normalized("Lisa\u{0007}") == nil, "control character")
        #expect(DeviceName.normalized("Bru\u{200B}no") == nil, "format character")
    }
}

@Suite("Round-trip comparator")
struct JSONDifferenceTests {
    @Test func detectsDroppedRenamedAndChangedFields() {
        #expect(jsonDifference(["a": 1, "b": 2], ["a": 1]) != nil, "dropped field")
        #expect(jsonDifference(["a": 1], ["A": 1]) != nil, "renamed field")
        #expect(jsonDifference(["a": [1, 2]], ["a": [1, 3]]) != nil, "changed value")
        #expect(jsonDifference(["a": "x"], ["a": 1]) != nil, "changed type")
    }

    @Test func treatsNullAsAbsent() {
        #expect(jsonDifference(["a": 1, "b": NSNull()], ["a": 1]) == nil)
        #expect(jsonDifference(["a": 1794853803000], ["a": 1794853803000.0]) == nil)
    }
}
