import Foundation
import LugnKit
import Testing
@testable import LugnSignals

@Suite("EventQueue")
struct EventQueueTests {
    let directory = temporaryDirectory()
    let clock = ManualSignalClock()
    let ids = SequentialIDs()

    var fileURL: URL { directory.appending(path: "queue.json") }

    func makeQueue(session: String = "11111111-1111-4111-8111-111111111111", policy: QueuePolicy = QueuePolicy()) -> EventQueue {
        EventQueue(fileURL: fileURL, clock: clock, sessionId: session, policy: policy, makeID: ids.make)
    }

    // MARK: Ordering

    @Test func sequencesIncreaseWithinASessionAndBatchesAreInOrder() async throws {
        let queue = makeQueue()
        for zone in ["home", "work", "gym"] {
            try await queue.append(draft(.geofence(zoneId: zone, transition: .enter), at: clock.now))
            clock.advance(by: 1)
        }
        let (batch, _) = try await queue.nextBatch()
        let events = try #require(batch).events
        #expect(events.map(\.observation.sequence) == [1, 2, 3])
        #expect(Set(events.map(\.sessionId)) == ["11111111-1111-4111-8111-111111111111"])
        #expect(Set(events.map(\.id)).count == 3)
    }

    @Test func orderIgnoresTheWallClockGoingBackwards() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))
        clock.set(clock.now.addingTimeInterval(-600)) // iOS corrects the clock
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        let (batch, _) = try await queue.nextBatch()
        let events = try #require(batch).events
        #expect(events.map(\.observation.sequence) == [1, 2])
        #expect(events.map(\.observation.payload) == [
            .geofence(zoneId: "home", transition: .exit),
            .geofence(zoneId: "home", transition: .enter),
        ])
    }

    @Test func aNewSessionRestartsSequencesAndOldEventsKeepTheirSession() async throws {
        let first = makeQueue(session: "aaaaaaaa-0000-4000-8000-000000000001")
        try await first.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))
        try await first.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))

        // The process dies; the next launch has a new session.
        let second = makeQueue(session: "bbbbbbbb-0000-4000-8000-000000000002")
        try await second.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))

        let (oldBatch, _) = try await second.nextBatch()
        #expect(oldBatch?.sessionId == "aaaaaaaa-0000-4000-8000-000000000001")
        #expect(oldBatch?.events.map(\.observation.sequence) == [1, 2])
        try await second.complete(try #require(oldBatch), with: applied(oldBatch!, serverTime: clock.now))

        let (newBatch, _) = try await second.nextBatch()
        #expect(newBatch?.sessionId == "bbbbbbbb-0000-4000-8000-000000000002")
        #expect(newBatch?.events.map(\.observation.sequence) == [1])
    }

    @Test func maxBatchSizeSplitsInSequenceOrder() async throws {
        let queue = makeQueue()
        for index in 0..<5 {
            try await queue.append(draft(.geofence(zoneId: "z\(index)", transition: .enter), at: clock.now))
        }
        let (first, _) = try await queue.nextBatch(maxCount: 2)
        #expect(first?.events.map(\.observation.sequence) == [1, 2])
        // The in-flight events are not handed out twice.
        let (second, _) = try await queue.nextBatch(maxCount: 2)
        #expect(second?.events.map(\.observation.sequence) == [3, 4])
    }

    // MARK: Crash safety

    @Test func appendIsOnDiskBeforeItReturns() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        // Read the file directly, without the actor: the event is there.
        let data = try Data(contentsOf: fileURL)
        let document = try JSONDecoder.lugn().decode(EventQueue.Document.self, from: data)
        #expect(document.pending.count == 1)
        #expect(document.pending.first?.observation.payload == .geofence(zoneId: "home", transition: .enter))
    }

    @Test func killedBetweenWriteAndSendResendsTheSameEvents() async throws {
        var queue: EventQueue? = makeQueue(session: "aaaaaaaa-0000-4000-8000-000000000001")
        try await queue!.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))
        try await queue!.append(draft(.app(state: .background), at: clock.now))
        let (sent, _) = try await queue!.nextBatch()
        let lost = try #require(sent)
        queue = nil // killed with the batch on the wire, no answer recorded

        let relaunched = makeQueue(session: "bbbbbbbb-0000-4000-8000-000000000002")
        let (resend, _) = try await relaunched.nextBatch()
        let again = try #require(resend)
        #expect(again.sessionId == lost.sessionId)
        #expect(again.events.map(\.id) == lost.events.map(\.id))
        #expect(again.events.map(\.observation) == lost.events.map(\.observation))
        #expect(again.wire == lost.wire)
    }

    @Test func aCorruptFileStartsEmptyInsteadOfCrashing() async throws {
        try Data("{not json".utf8).write(to: fileURL)
        let queue = makeQueue()
        #expect(await queue.snapshot().depth == 0)
        try await queue.append(draft(.app(state: .foreground), at: clock.now))
        #expect(await queue.snapshot().depth == 1)
    }

    // MARK: Dedupe and results

    @Test func everyFinalStatusLeavesTheQueueAndMissingResultsStay() async throws {
        let queue = makeQueue()
        for zone in ["a", "b", "c", "d", "e", "f"] {
            try await queue.append(draft(.geofence(zoneId: zone, transition: .enter), at: clock.now))
        }
        let (next, _) = try await queue.nextBatch()
        let batch = try #require(next)
        let ids = batch.eventIds
        let response = PhoneObservationResponse(serverTime: clock.now, results: [
            .init(eventId: ids[0], status: .applied),
            .init(eventId: ids[1], status: .duplicate),
            .init(eventId: ids[2], status: .superseded, reason: "older_than_current"),
            .init(eventId: ids[3], status: .rejected, reason: "stale"),
            .init(eventId: ids[4], status: .ignored, reason: "signal_disabled"),
            // ids[5]: no result
        ])
        let changes = try await queue.complete(batch, with: response)
        #expect(changes.contains(.dropped(batch.events[3], .rejected("stale"))))
        #expect(changes.contains(.dropped(batch.events[4], .ignored("signal_disabled"))))
        let snapshot = await queue.snapshot()
        #expect(snapshot.pending.map(\.id) == [ids[5]])
        #expect(snapshot.pending.first?.attempts == 1)
        #expect(snapshot.lastAckAt == clock.now)
    }

    @Test func aDuplicateAnswerAfterAResendCountsAsDelivered() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        let (first, _) = try await queue.nextBatch()
        _ = try await queue.fail(try #require(first), error: .unreachable(.timedOut))
        clock.advance(by: 15)
        let (resend, _) = try await queue.nextBatch()
        let batch = try #require(resend)
        #expect(batch.eventIds == first?.eventIds)
        let changes = try await queue.complete(batch, with: .init(serverTime: clock.now, results: [.init(eventId: batch.eventIds[0], status: .duplicate)]))
        #expect(changes == [.delivered(batch.events[0], .duplicate, reason: nil)])
        #expect(await queue.snapshot().depth == 0)
    }

    // MARK: Coalescing

    @Test func appStateKeepsOnlyTheLatestUnsentValue() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.app(state: .foreground), at: clock.now))
        clock.advance(by: 5)
        let changes = try await queue.append(draft(.app(state: .background), at: clock.now))
        #expect(changes.contains { if case .replaced = $0 { true } else { false } })
        let pending = await queue.snapshot().pending
        #expect(pending.map(\.observation.payload) == [.app(state: .background)])
    }

    @Test func geofenceTransitionsAreAllKept() async throws {
        let queue = makeQueue()
        for transition in [PhoneObservation.GeofenceTransition.exit, .enter, .exit, .enter] {
            try await queue.append(draft(.geofence(zoneId: "home", transition: transition), at: clock.now))
        }
        #expect(await queue.snapshot().depth == 4)
    }

    @Test func unchangedPowerIsSuppressedAndTransitionsAreKept() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.power(charging: false, batteryLevel: 0.80), at: clock.now))
        clock.advance(by: 60)
        // Within the 5-point step: unchanged.
        let same = try await queue.append(draft(.power(charging: false, batteryLevel: 0.78), at: clock.now))
        #expect(same.count == 1)
        guard case .suppressed(_, .unchanged) = same[0] else { Issue.record("expected suppressed"); return }
        // Plugged in: a transition, both kept.
        clock.advance(by: 60)
        try await queue.append(draft(.power(charging: true, batteryLevel: 0.78), at: clock.now))
        // Level moves while charging: replaces the unsent charging snapshot only.
        clock.advance(by: 600)
        try await queue.append(draft(.power(charging: true, batteryLevel: 0.90), at: clock.now))
        let payloads = await queue.snapshot().pending.map(\.observation.payload)
        #expect(payloads == [.power(charging: false, batteryLevel: 0.80), .power(charging: true, batteryLevel: 0.90)])
    }

    @Test func anUnchangedSnapshotIsQueuedAgainAfterTheRefreshInterval() async throws {
        let queue = makeQueue(policy: QueuePolicy(unchangedRefresh: 1800))
        try await queue.append(draft(.network(kind: .wifi, homeNetwork: true), at: clock.now))
        let (batch, _) = try await queue.nextBatch()
        try await queue.complete(try #require(batch), with: applied(batch!, serverTime: clock.now))
        clock.advance(by: 1799)
        #expect(try await queue.append(draft(.network(kind: .wifi, homeNetwork: true), at: clock.now)).count == 1)
        #expect(await queue.snapshot().depth == 0)
        clock.advance(by: 2)
        try await queue.append(draft(.network(kind: .wifi, homeNetwork: true), at: clock.now))
        #expect(await queue.snapshot().depth == 1)
    }

    @Test func anInFlightSnapshotIsNeverReplaced() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.app(state: .foreground), at: clock.now))
        let (batch, _) = try await queue.nextBatch()
        try await queue.append(draft(.app(state: .background), at: clock.now))
        let pending = await queue.snapshot().pending.map(\.observation.payload)
        #expect(pending == [.app(state: .foreground), .app(state: .background)])
        try await queue.complete(try #require(batch), with: applied(batch!, serverTime: clock.now))
        #expect(await queue.snapshot().pending.map(\.observation.payload) == [.app(state: .background)])
    }

    // MARK: Retry and errors

    @Test func transportFailuresBackOff15_60_120_300_900Seconds() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        var waits: [TimeInterval] = []
        for _ in 0..<7 {
            let (batch, _) = try await queue.nextBatch()
            let (disposition, _) = try await queue.fail(try #require(batch), error: .unreachable(.offline))
            guard case let .retry(at, cause) = disposition else { Issue.record("expected retry"); return }
            #expect(cause == .transport)
            waits.append(at.timeIntervalSince(clock.now))
            #expect(await queue.mayAttempt(bypassingTransportBackoff: false) == false)
            #expect(await queue.mayAttempt(bypassingTransportBackoff: true) == true)
            clock.advance(by: at.timeIntervalSince(clock.now))
            #expect(await queue.mayAttempt(bypassingTransportBackoff: false) == true)
        }
        #expect(waits == [15, 60, 120, 300, 900, 900, 900])
        #expect(await queue.snapshot().pending.first?.attempts == 7)
    }

    @Test func successResetsTheBackoff() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        for _ in 0..<3 {
            let (batch, _) = try await queue.nextBatch()
            _ = try await queue.fail(try #require(batch), error: .server(status: 503, code: nil))
        }
        let (batch, _) = try await queue.nextBatch()
        try await queue.complete(try #require(batch), with: applied(batch!, serverTime: clock.now))
        try await queue.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))
        let (next, _) = try await queue.nextBatch()
        let (disposition, _) = try await queue.fail(try #require(next), error: .unreachable(.offline))
        #expect(disposition == .retry(at: clock.now.addingTimeInterval(15), cause: .transport))
    }

    @Test func rateLimitIsHonouredEvenByWakes() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        let (batch, _) = try await queue.nextBatch()
        let (disposition, _) = try await queue.fail(try #require(batch), error: .rateLimited(retryAfter: 42))
        #expect(disposition == .retry(at: clock.now.addingTimeInterval(42), cause: .rateLimited))
        #expect(await queue.mayAttempt(bypassingTransportBackoff: true) == false)
        clock.advance(by: 42)
        #expect(await queue.mayAttempt(bypassingTransportBackoff: false) == true)
    }

    @Test func unauthorizedHaltsUntilANewPairingDiscardsTheOldQueue() async throws {
        let queue = makeQueue()
        try await queue.bind(deviceId: "dev_aaaaaaaaaaaaaaaa")
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        let (batch, _) = try await queue.nextBatch()
        let (disposition, _) = try await queue.fail(try #require(batch), error: .unauthorized)
        #expect(disposition == .halted(.unauthorized))
        #expect(await queue.mayAttempt(bypassingTransportBackoff: true) == false)
        // Same device again: still halted.
        #expect(try await queue.bind(deviceId: "dev_aaaaaaaaaaaaaaaa").isEmpty)
        #expect(await queue.mayAttempt(bypassingTransportBackoff: true) == false)
        // Re-paired: a new identity, the old hints are dropped.
        let changes = try await queue.bind(deviceId: "dev_bbbbbbbbbbbbbbbb")
        #expect(changes.count == 1)
        #expect(await queue.snapshot().depth == 0)
        #expect(await queue.mayAttempt(bypassingTransportBackoff: false) == true)
    }

    @Test func aPoisonEventIsIsolatedByHalvingAndDropped() async throws {
        let queue = makeQueue()
        for zone in ["a", "b", "c", "d"] {
            try await queue.append(draft(.geofence(zoneId: zone, transition: .enter), at: clock.now))
        }
        let poison = "00000000-0000-4000-8000-000000000003"
        var posts: [[String]] = []
        while let batch = try await queue.nextBatch().0 {
            posts.append(batch.eventIds)
            if batch.eventIds.contains(poison) {
                let (disposition, _) = try await queue.fail(batch, error: .rejected(status: 400, code: "invalid_body"))
                #expect(disposition == .retryNow)
            } else {
                try await queue.complete(batch, with: applied(batch, serverTime: clock.now))
            }
        }
        // [a b c d] 400 → [a b] ok → [c d] 400 → [c] 400, dropped → [d] ok
        #expect(posts.map(\.count) == [4, 2, 2, 1, 1])
        #expect(posts[3] == [poison])
        #expect(await queue.snapshot().depth == 0)
    }

    @Test func eventsOlderThanTheServerMaximumAreDroppedNotSent() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .exit), at: clock.now))
        clock.advance(by: 3600)
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        clock.advance(by: 2 * 3600 + 1)
        let (batch, changes) = try await queue.nextBatch(maxAge: 3 * 3600)
        #expect(batch?.events.map(\.observation.payload) == [.geofence(zoneId: "home", transition: .enter)])
        #expect(changes.contains { if case .dropped(_, .expired) = $0 { true } else { false } })
    }

    @Test func purgeRemovesOnlyThatSignal() async throws {
        let queue = makeQueue()
        try await queue.append(draft(.geofence(zoneId: "home", transition: .enter), at: clock.now))
        try await queue.append(draft(.power(charging: true, batteryLevel: 0.5), at: clock.now))
        try await queue.purge([.power], reason: .disabledLocally)
        #expect(await queue.snapshot().pending.map(\.signal) == [.geofence])
    }

    @Test func theRowCapEvictsSnapshotsBeforeEdges() async throws {
        let queue = makeQueue(policy: QueuePolicy(maxRows: 3))
        try await queue.append(draft(.geofence(zoneId: "a", transition: .enter), at: clock.now))
        try await queue.append(draft(.power(charging: true, batteryLevel: 0.5), at: clock.now))
        try await queue.append(draft(.geofence(zoneId: "b", transition: .enter), at: clock.now))
        try await queue.append(draft(.geofence(zoneId: "c", transition: .enter), at: clock.now))
        #expect(await queue.snapshot().pending.map(\.signal) == [.geofence, .geofence, .geofence])
    }
}
