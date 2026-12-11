import Foundation
import LugnKit
import Testing

@Suite("Optimistic command pipeline")
struct CommandPipelineTests {
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    let timing = CommandTiming(slowAfter: 3, failAfter: 30, confirmedLinger: 2, failedLinger: 6)
    let focus = SceneID("scene.focus_light")

    func at(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }

    /// The evening fixture with Fokus selected at `revision`; lamps converged
    /// unless `converging`.
    func focusRoom(revision: Int, converging: Bool = false, instance: String? = nil) throws -> StateView {
        var room = try TestFixtures.evening()
        room.revision = revision
        room.lighting.currentSceneId = focus
        if converging { room.lighting.lights[1].matchesIntent = false }
        if let instance { room.instanceId = instance }
        return room
    }

    @Test func happyPathSendingWaitingConfirmed() throws {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        #expect(pipeline.command(id)?.phase == .sending)

        pipeline.accept(id, revision: 4182, instance: "mock7f3a9c21", at: at(0.2))
        #expect(pipeline.command(id)?.phase == .waiting)

        // The acceptance revision already includes the accepted change.
        pipeline.reconcile(with: try focusRoom(revision: 4182), at: at(1))
        #expect(pipeline.command(id)?.phase == .confirmed)
        #expect(pipeline.command(id)?.settledAt == at(1))
    }

    @Test func stateFromBeforeAcceptanceCannotConfirm() throws {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        pipeline.accept(id, revision: 100, instance: "mock7f3a9c21", at: at(0.2))

        // Older revision: a read that started before acceptance.
        pipeline.reconcile(with: try focusRoom(revision: 99), at: at(0.5))
        #expect(pipeline.command(id)?.phase == .waiting)

        // Current, but lamps still converging: not achieved yet.
        pipeline.reconcile(with: try focusRoom(revision: 101, converging: true), at: at(0.6))
        #expect(pipeline.command(id)?.phase == .waiting)

        // A restarted server (new instance) is newer regardless of revision.
        pipeline.reconcile(with: try focusRoom(revision: 3, instance: "mock-restarted"), at: at(0.7))
        #expect(pipeline.command(id)?.phase == .confirmed)
    }

    @Test func sendingIsNotConfirmedByStateButIsByAConfirmedResponse() throws {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))

        // Re-selecting an already-active scene must not confirm before acceptance.
        pipeline.reconcile(with: try focusRoom(revision: 500), at: at(0.1))
        #expect(pipeline.command(id)?.phase == .sending)

        // A `status: confirmed` response settles it directly.
        pipeline.confirm(id, at: at(0.2))
        #expect(pipeline.command(id)?.phase == .confirmed)
    }

    @Test func slowThenConfirmed() throws {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        pipeline.accept(id, revision: 100, instance: "mock7f3a9c21", at: at(0.2))

        pipeline.tick(at(2.9))
        #expect(pipeline.command(id)?.phase == .waiting)
        pipeline.tick(at(3))
        #expect(pipeline.command(id)?.phase == .slow)

        pipeline.reconcile(with: try focusRoom(revision: 101), at: at(5))
        #expect(pipeline.command(id)?.phase == .confirmed)
    }

    @Test func slowWhileSendingKeepsAcceptance() {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        pipeline.tick(at(4))
        #expect(pipeline.command(id)?.phase == .slow)

        pipeline.accept(id, revision: 100, instance: "mock7f3a9c21", at: at(4.5))
        #expect(pipeline.command(id)?.phase == .slow, "accepting does not hide slowness")
        #expect(pipeline.command(id)?.acceptedRevision == 100)
    }

    @Test func timesOut() {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        pipeline.accept(id, revision: 100, instance: "mock7f3a9c21", at: at(0.1))
        pipeline.tick(at(30))
        #expect(pipeline.command(id)?.phase == .failed(.timedOut))
    }

    @Test func rejectionAndTransportFailure() {
        var pipeline = CommandPipeline(timing: timing)
        let rejected = CommandID(rawValue: "r")
        let lost = CommandID(rawValue: "l")
        pipeline.begin(.setLightPower(LightID("lighting.cleverio_bar"), on: true), id: rejected, at: at(0))
        pipeline.begin(.setPlayback(MusicTargetID("music.room"), playing: false), id: lost, at: at(0))

        pipeline.fail(rejected, .rejected(reason: "light_unavailable"), at: at(0.2))
        pipeline.fail(lost, .transport, at: at(0.3))
        #expect(pipeline.command(rejected)?.phase == .failed(.rejected(reason: "light_unavailable")))
        #expect(pipeline.command(lost)?.phase == .failed(.transport))
    }

    @Test func terminalPhasesIgnoreLaterEvents() throws {
        var pipeline = CommandPipeline(timing: timing)
        let id = CommandID(rawValue: "a")
        pipeline.begin(.activateScene(focus), id: id, at: at(0))
        pipeline.fail(id, .transport, at: at(0.1))

        pipeline.accept(id, revision: 100, instance: "mock7f3a9c21", at: at(0.2))
        pipeline.confirm(id, at: at(0.3))
        pipeline.reconcile(with: try focusRoom(revision: 101), at: at(0.4))
        pipeline.tick(at(1))
        #expect(pipeline.command(id)?.phase == .failed(.transport))
        #expect(pipeline.command(id)?.acceptedAt == nil)
    }

    @Test func newerCommandInSameSlotReplacesOlder() {
        var pipeline = CommandPipeline(timing: timing)
        let first = CommandID(rawValue: "1")
        let second = CommandID(rawValue: "2")
        let other = CommandID(rawValue: "3")
        pipeline.begin(.activateScene(SceneID("scene.soft_light")), id: first, at: at(0))
        pipeline.begin(.setVolume(MusicTargetID("music.room"), level: 0.3), id: other, at: at(0))
        let superseded = pipeline.begin(.activateScene(focus), id: second, at: at(0.5))

        #expect(superseded == [first])
        #expect(pipeline.command(first) == nil)
        #expect(pipeline.latest(for: .scene)?.id == second)
        #expect(pipeline.command(other) != nil, "other slots are untouched")
    }

    @Test func settledCommandsArePrunedAfterLinger() {
        var pipeline = CommandPipeline(timing: timing)
        let confirmed = CommandID(rawValue: "c")
        let failed = CommandID(rawValue: "f")
        pipeline.begin(.activateScene(focus), id: confirmed, at: at(0))
        pipeline.begin(.setLightPower(LightID("lighting.desk"), on: false), id: failed, at: at(0))
        pipeline.confirm(confirmed, at: at(1))
        pipeline.fail(failed, .transport, at: at(1))

        pipeline.tick(at(2.9))
        #expect(pipeline.command(confirmed) != nil)
        pipeline.tick(at(3))
        #expect(pipeline.command(confirmed) == nil)
        #expect(pipeline.command(failed) != nil, "failures stay visible longer")
        pipeline.tick(at(7))
        #expect(pipeline.command(failed) == nil)
        #expect(!pipeline.needsTicks)
    }

    @Test func satisfactionPredicates() throws {
        let room = try TestFixtures.evening()
        let player = MusicTargetID("music.room")
        #expect(RoomCommand.activateScene("scene.soft_light").isSatisfied(by: room))
        #expect(!RoomCommand.activateScene(focus).isSatisfied(by: room))
        #expect(RoomCommand.setPlayback(player, playing: true).isSatisfied(by: room))
        #expect(RoomCommand.setVolume(player, level: 0.32).isSatisfied(by: room))
        #expect(!RoomCommand.setVolume(player, level: 0.37).isSatisfied(by: room))
        #expect(RoomCommand.playPreset(player, .spotifyDJ).isSatisfied(by: room), "inferred from the Spotify source")
        #expect(!RoomCommand.playPreset(player, .optical).isSatisfied(by: room))
        #expect(RoomCommand.setVolumeMode(player, .auto).isSatisfied(by: room))
        #expect(RoomCommand.setLightPower("lighting.ceiling", on: false).isSatisfied(by: room))
        // Unknown observed power satisfies neither on nor off.
        #expect(!RoomCommand.setLightPower("lighting.cleverio_bar", on: false).isSatisfied(by: room))
        // Bedtime confirms through a new routine generation.
        let generation = try #require(room.routines?.generation)
        let bedtime = RoomCommand.bedtime(BedtimeRequest(action: .clear, expectedGeneration: generation))
        #expect(!bedtime.isSatisfied(by: room))
        var after = room
        after.routines?.generation = "new"
        #expect(bedtime.isSatisfied(by: after))
        #expect(RoomCommand.respondToSuggestion(id: "x", .dismiss).confirmsOnAcceptance)
    }
}
