import Foundation
@testable import Lugn
import LugnKit
import SwiftUI
import Testing

@MainActor
@Suite("Room face")
struct RoomFaceTests {
    @Test("Tap follows the lamps, including manual changes inside the target scene")
    func tap() throws {
        var lighting = try TestFixtures.evening().lighting
        let now = Date()
        let offScene = lighting.scenes.first(where: \.allOff)
        let off = try #require(offScene)
        #expect(RoomPower.resolve(lighting, at: now)?.command == .activateScene(off.id))
        lighting.currentSceneId = off.id
        #expect(RoomPower.resolve(lighting, at: now)?.command == .reapplyScene)
        for index in lighting.lights.indices { lighting.lights[index].observed.power = false }
        #expect(RoomPower.resolve(lighting, at: now)?.command == .activateScene(HomeScenes.dynamic))
        lighting.currentSceneId = HomeScenes.dynamic
        #expect(RoomPower.resolve(lighting, at: now)?.command == .reapplyScene)
        lighting.lights[0].observed.power = nil
        #expect(RoomPower.resolve(lighting, at: now) == nil)
        lighting.lights.removeAll()
        #expect(RoomPower.resolve(lighting, at: now) == nil)
    }

    @Test("Missing scenes and unreachable lights never fabricate a power command")
    func missing() throws {
        var lighting = try TestFixtures.evening().lighting
        lighting.scenes.removeAll(where: \.allOff)
        #expect(RoomPower.resolve(lighting, at: Date()) == nil)
        for index in lighting.lights.indices { lighting.lights[index].availability = .unavailable }
        #expect(RoomPower.resolve(lighting, at: Date()) == nil)
    }

    @Test("A running night takes precedence over playback on the home screen")
    func night() throws {
        var room = try TestFixtures.evening()
        let store = RoomStore(transport: UnconfiguredTransport(), cache: InMemorySnapshotCache())
        room.routines?.running = [RunningRoutine(routineId: .bedtimeNight, runId: "night", startedAt: Date())]
        #expect(SceneHero.why(room, store: store) == Text("Godnatt · Ljuset tonas ned"))
        #expect(RibbonMood.from(room, store: store).sleep == 1)
        #expect(RibbonMood.from(room, store: store).pulse == 0)
    }

    @Test("Dark, morning and playing have distinct expressions")
    func expression() throws {
        var room = try TestFixtures.evening()
        let store = RoomStore(transport: UnconfiguredTransport(), cache: InMemorySnapshotCache())
        #expect(RibbonMood.from(room, store: store).pulse > 0)
        for i in room.lighting.lights.indices { room.lighting.lights[i].observed.power = false }
        let asleep = RibbonMood.from(room, store: store)
        #expect(asleep.sleep == 1)
        #expect(asleep.pulse == 0)
        room.routines?.bedtime?.ready = BedtimeReady(until: Date().addingTimeInterval(60), music: false)
        let awake = RibbonMood.from(room, store: store)
        #expect(awake.sleep == 0)
        #expect(awake.palette != asleep.palette)
    }

    @Test("Music only pulses on hits and rests under Reduce Motion")
    func pulse() {
        let engine = RibbonEngine()
        var mood = RibbonMood.off
        mood.pulse = 1
        let now = Date()
        let still = engine.frame(at: now, mood: mood, running: true)
        #expect(still.pulse < 0.0001)
        let hit = engine.frame(at: now.addingTimeInterval(0.04), mood: mood, running: true, hit: now)
        #expect(hit.pulse > 0.8)
        let rest = engine.frame(at: now.addingTimeInterval(0.06), mood: mood, running: false, hit: now)
        #expect(rest.pulse == 0)
        #expect(rest.phase == hit.phase)
        let later = engine.frame(at: now.addingTimeInterval(0.8), mood: mood, running: true, hit: now)
        #expect(later.pulse < 0.01)
    }

    @Test("Bass hits at different tempos, silence and sustained notes", arguments: [90, 120, 160])
    func rhythm(bpm: Int) {
        let samples = (0..<960).map { Float(sin(2 * Double.pi * 100 * Double($0) / 48000)) * 0.1 }
        let loud = samples.withUnsafeBufferPointer { BeatDetector.energy($0, rate: 48000) }
        var detector = BeatDetector()
        let period = 60.0 / Double(bpm)
        var hits = 0
        for index in 0..<Int(8 * period / 0.02) {
            let time = Double(index) * 0.02
            let energy = time.truncatingRemainder(dividingBy: period) < 0.1 ? loud : 0
            if detector.ingest(energy: energy, duration: 0.02) { hits += 1 }
        }
        #expect(hits == 8)
        detector = BeatDetector()
        let silence = detector.ingest(energy: 0, duration: 1)
        let onset = detector.ingest(energy: loud, duration: 0.02)
        #expect(!silence && onset)
        let sustained = (0..<100).filter { _ in detector.ingest(energy: loud, duration: 0.02) }
        #expect(sustained.isEmpty)
    }

    @Test("No microphone session starts on appearance or after a stop")
    func microphone() {
        let beat = RoomBeat()
        beat.startIfPermitted()
        #expect(!beat.listening)
        beat.toggle()
        #expect(beat.requested)
        beat.stop()
        beat.startIfPermitted()
        #expect(!beat.requested && !beat.listening && beat.hit == nil)
    }
}
