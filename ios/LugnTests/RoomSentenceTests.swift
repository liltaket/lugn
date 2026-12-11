import Foundation
@testable import Lugn
import LugnKit
import Testing

/// The Hem line: fixed rules, Swedish grammar, never more than six words.
@MainActor
@Suite("Room sentence")
struct RoomSentenceTests {
    static let now = Date(timeIntervalSince1970: 1_794_853_800)

    /// The evening fixture with every lamp reachable, occupied, Mysljus.
    static func room(_ edit: (inout StateView) -> Void = { _ in }) throws -> StateView {
        var room = try TestFixtures.evening()
        room.lighting.lights = room.lighting.lights.map { light in
            var light = light
            if light.availability == .unavailable {
                light.availability = .available
                light.observed = LightValues(power: true, brightness: 25, colorTemperature: 2400)
                light.matchesIntent = true
            }
            light.overridden = []
            return light
        }
        room.presence.state = .occupied
        room.presence.exitPending = nil
        room.routines?.running = []
        edit(&room)
        return room
    }

    static func say(_ room: StateView?, scene: SceneID? = nil, offline: Bool = false) -> String {
        RoomSentence.compose(.init(room: room, sceneID: scene ?? room?.lighting.currentSceneId, offline: offline, now: now))
    }

    @Test("A lit scene names itself and the room")
    func scene() throws {
        #expect(Self.say(try Self.room()) == "Mysljus i sovrummet.")
    }

    @Test("The optimistic scene is named before the lamps answer")
    func optimistic() throws {
        #expect(Self.say(try Self.room(), scene: "scene.focus_light") == "Fokus i sovrummet.")
    }

    @Test("Helt släckt, and no scene with every lamp off, both read Släckt")
    func off() throws {
        #expect(Self.say(try Self.room(), scene: "scene.all_off") == "Släckt i sovrummet.")
        let dark = try Self.room { room in
            room.lighting.currentSceneId = nil
            room.lighting.lights = room.lighting.lights.map { var l = $0; l.observed.power = false; return l }
        }
        #expect(Self.say(dark) == "Släckt i sovrummet.")
    }

    @Test("Lamps changed by hand are Eget ljus, even inside a scene")
    func override() throws {
        let room = try Self.room { room in room.lighting.lights[1].overridden = [.brightness] }
        #expect(Self.say(room) == "Eget ljus i sovrummet.")
        let noScene = try Self.room { room in room.lighting.currentSceneId = nil }
        #expect(Self.say(noScene) == "Eget ljus i sovrummet.")
    }

    @Test("Unknown lamp state says nothing rather than guess")
    func unknownLamps() throws {
        let room = try Self.room { room in
            room.lighting.currentSceneId = nil
            room.lighting.lights = room.lighting.lights.map { var l = $0; l.observed.power = nil; return l }
        }
        #expect(Self.say(room) == "")
        #expect(Self.say(nil) == "")
    }

    @Test("Offline overrides everything, even with no cached room")
    func offline() throws {
        #expect(Self.say(try Self.room(), offline: true) == "Når inte Lugn.")
        #expect(Self.say(nil, offline: true) == "Når inte Lugn.")
    }

    @Test("Godnatt counts down in whole minutes, then says goodnight", arguments: [
        (TimeInterval(0), "Godnatt. Släckt om 15\u{00A0}min."),
        (TimeInterval(4 * 60 + 10), "Godnatt. Släckt om 11\u{00A0}min."),
        (TimeInterval(14 * 60 + 30), "Godnatt. Släckt om 1\u{00A0}min."),
        (TimeInterval(15 * 60), "Släckt. Sov gott."),
        (TimeInterval(40 * 60), "Släckt. Sov gott."),
    ])
    func bedtime(elapsed: TimeInterval, expected: String) throws {
        let room = try Self.room { room in
            room.routines?.running = [RunningRoutine(routineId: .bedtimeNight, runId: "r1", startedAt: Self.now.addingTimeInterval(-elapsed))]
        }
        #expect(Self.say(room) == expected)
    }

    @Test("Presence rules: exit grace, then unknown; neither is called empty")
    func presence() throws {
        let leaving = try Self.room { $0.presence.exitPending = ExitPending(startedAt: Self.now, until: Self.now.addingTimeInterval(45)) }
        #expect(Self.say(leaving) == "Rummet verkar tomt.")
        let unknown = try Self.room { $0.presence.state = .unknown }
        #expect(Self.say(unknown) == "Vet inte om någon är här.")
        let empty = try Self.room { $0.presence.state = .confirmedEmpty }
        #expect(Self.say(empty) == "Mysljus i sovrummet.")
    }

    @Test("Unreachable lamps are counted in Swedish", arguments: [
        (1, "En lampa svarar inte."),
        (2, "Två lampor svarar inte."),
        (5, "Fem lampor svarar inte."),
        (6, "Sex lampor svarar inte."),
    ])
    func unreachable(count: Int, expected: String) throws {
        let room = try Self.room { room in
            for i in 0..<count { room.lighting.lights[i % room.lighting.lights.count].availability = .unavailable }
        }
        #expect(Self.say(room) == expected)
    }

    @Test("Rules apply in order: offline > Godnatt > exit grace > unknown > lamps > light")
    func priority() throws {
        let everything = try Self.room { room in
            room.routines?.running = [RunningRoutine(routineId: .bedtimeNight, runId: "r", startedAt: Self.now)]
            room.presence.exitPending = ExitPending(startedAt: Self.now, until: Self.now)
            room.presence.state = .unknown
            room.lighting.lights[0].availability = .unavailable
        }
        #expect(Self.say(everything, offline: true) == "Når inte Lugn.")
        #expect(Self.say(everything).hasPrefix("Godnatt."))
        var noBedtime = everything
        noBedtime.routines?.running = []
        #expect(Self.say(noBedtime) == "Rummet verkar tomt.")
        noBedtime.presence.exitPending = nil
        #expect(Self.say(noBedtime) == "Vet inte om någon är här.")
        noBedtime.presence.state = .occupied
        #expect(Self.say(noBedtime) == "En lampa svarar inte.")
    }

    @Test("Long user scene names drop the place, then the line")
    func longNames() throws {
        func named(_ name: String) throws -> String {
            let room = try Self.room { room in
                room.lighting.scenes.append(SceneView(id: "scene.user", name: name, icon: nil, canEdit: true, allOff: false))
                room.lighting.currentSceneId = "scene.user"
            }
            return Self.say(room)
        }
        #expect(try named("Läsa") == "Läsa i sovrummet.")
        #expect(try named("Kväll med film och te") == "Kväll med film och te.")
        #expect(try named("En mycket lång scen med sju ord") == "")
    }

    @Test("No line is ever longer than six words", arguments: 0..<64)
    func wordBudget(seed: Int) throws {
        var generator = SeededGenerator(seed: UInt64(seed))
        let room = try Self.room { room in
            room.presence.state = [.occupied, .confirmedEmpty, .unknown].randomElement(using: &generator)!
            if Bool.random(using: &generator) { room.presence.exitPending = ExitPending(startedAt: Self.now, until: Self.now) }
            if Bool.random(using: &generator) { room.lighting.lights[0].availability = .unavailable }
            if Bool.random(using: &generator) { room.lighting.lights[1].overridden = [.power] }
            room.lighting.currentSceneId = room.lighting.scenes.randomElement(using: &generator)!.id
            if Bool.random(using: &generator) {
                room.routines?.running = [RunningRoutine(routineId: .bedtimeNight, runId: "r", startedAt: Self.now.addingTimeInterval(-Double(Int.random(in: 0...1200, using: &generator))))]
            }
        }
        let line = Self.say(room, offline: seed % 13 == 0)
        #expect(RoomSentence.words(line) <= 6, "\(line)")
        #expect(!line.contains("!") && !line.contains("…"))
    }

    @Test("Swedish counts: words to twelve for lamps, to four for people")
    func counts() {
        #expect(SwedishCount.lamps(1) == "en lampa")
        #expect(SwedishCount.lamps(1, capitalized: true) == "En lampa")
        #expect(SwedishCount.lamps(2) == "två lampor")
        #expect(SwedishCount.lamps(12) == "tolv lampor")
        #expect(SwedishCount.lamps(13) == "13 lampor")
        #expect(SwedishCount.people(1) == "en person")
        #expect(SwedishCount.people(2, capitalized: true) == "Två personer")
        #expect(SwedishCount.people(4) == "fyra personer")
        #expect(SwedishCount.people(5) == "5 personer")
        #expect(SwedishCount.people(0) == "noll personer")
    }
}

/// Deterministic randomness for the budget sweep.
struct SeededGenerator: RandomNumberGenerator {
    private var state: UInt64
    init(seed: UInt64) { state = seed &+ 0x9E37_79B9_7F4A_7C15 }
    mutating func next() -> UInt64 {
        state = state &* 6364136223846793005 &+ 1442695040888963407
        return state
    }
}
