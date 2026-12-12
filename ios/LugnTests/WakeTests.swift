import Foundation
@testable import Lugn
import LugnKit
import Testing

/// The `wake` section, its three writes, the schedule arithmetic the page
/// and the mock server share, and Hem's wake button.
@Suite("Wake contract")
struct WakeContractTests {
    @Test func fixturesDecodeExactly() throws {
        #expect(try roundTripDifference(StateView.self, "api/state-wake.json") == nil)
        for name in ["wake", "wake-skip", "wake-unskip"] {
            #expect(try roundTripDifference(SettingRequest.self, "api/setting-\(name)-request.json") == nil, "\(name) request")
            #expect(try roundTripDifference(SettingResponse.self, "api/setting-\(name)-response.json") == nil, "\(name) response")
        }
        // Older state fixtures carry the wake their routines imply.
        let state = try TestFixtures.serverState()
        #expect(state.wake?.next?.source == .once)
        #expect(state.wake?.settings == WakeSettings.defaults)
    }

    @Test func stateCarriesASkippedNextWake() throws {
        let state = try TestFixtures.library.decode(StateView.self, "api/state-wake.json")
        let wake = try #require(state.wake)
        #expect(wake.generation == state.routines?.generation)
        let next = try #require(wake.next)
        #expect(next.date == "2026-11-17")
        #expect(next.time == "06:45")
        #expect(next.skipped)
        #expect(next.source == .scheduled)
        #expect(next.wakeAt.timeIntervalSince(next.startAt) == 25 * 60)
        #expect(wake.afterSkip?.date == "2026-11-18")
        #expect(wake.upcoming == wake.afterSkip)
        #expect(wake.skipDates == ["2026-11-17"])
        #expect(wake.settings.schedule.days == ["06:45", "06:45", "06:45", "06:45", "07:30", nil, "09:00"])
        #expect(wake.settings.light == WakeSettings.Light(brightness: 60, colorTemperature: 2700, sunriseMinutes: 25, timing: .reach))
        #expect(wake.settings.music == WakeSettings.Music(enabled: true, at: .wake, offsetMinutes: 5, volume: 0.18))
        #expect(wake.defaultTargets == ["lighting.bed", "lighting.desk"])
        #expect(WakeLabel(wake) == .skipped)
    }

    @Test func responsesCarryTheWake() throws {
        let saved = try TestFixtures.library.decode(SettingResponse.self, "api/setting-wake-response.json")
        #expect(saved.result == SettingResult())
        #expect(saved.wake?.next?.skipped == false)
        let back = try TestFixtures.library.decode(SettingResponse.self, "api/setting-wake-unskip-response.json")
        #expect(back.wake?.next?.date == "2026-11-17")
        #expect(back.wake?.afterSkip == nil)
    }

    @Test func writesMatchTheFixtures() throws {
        let request = try TestFixtures.library.decode(SettingRequest.self, "api/setting-wake-request.json")
        let state = try TestFixtures.library.decode(StateView.self, "api/state-wake.json")
        let settings = try #require(state.wake?.settings)
        let wire = SettingChange.wake(settings: settings, expectedGeneration: "55543322-b0e1-433e-b1de-95b7f44b1764").wire
        #expect(wire.command == request.command)
        #expect(wire.input == request.input)
        // Nulls go out as nulls: the server's schema wants every key.
        #expect(wire.input["settings"]?["light"]?["targets"] == .null)
        var keep = settings
        keep.music.volume = nil
        #expect(SettingChange.wake(settings: keep, expectedGeneration: "g").wire.input["settings"]?["music"]?["volume"] == .null)

        let skip = try TestFixtures.library.decode(SettingRequest.self, "api/setting-wake-skip-request.json")
        let skipWire = SettingChange.wakeSkip(date: nil, expectedGeneration: try #require(skip.input["expectedGeneration"]?.stringValue)).wire
        #expect(skipWire.command == skip.command)
        #expect(skipWire.input == skip.input)
        #expect(SettingChange.wakeSkip(date: "2026-11-20", expectedGeneration: "g").wire.input["date"] == .string("2026-11-20"))

        let unskip = try TestFixtures.library.decode(SettingRequest.self, "api/setting-wake-unskip-request.json")
        let unskipWire = SettingChange.wakeUnskip(date: "2026-11-17", expectedGeneration: try #require(unskip.input["expectedGeneration"]?.stringValue)).wire
        #expect(unskipWire.command == unskip.command)
        #expect(unskipWire.input == unskip.input)
        #expect(SettingChange.wakeSkip(date: nil, expectedGeneration: "g").slot == SettingChange.wakeUnskip(date: "d", expectedGeneration: "g").slot)
    }

    @Test func anOlderServerOrAnUnreadableWakeLeavesItOut() throws {
        var object = try #require(try JSONSerialization.jsonObject(with: TestFixtures.library.data("api/state-wake.json")) as? [String: Any])
        object["wake"] = ["generation": 7]
        let broken = try JSONDecoder.lugn().decode(StateView.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(broken.wake == nil)
        object["wake"] = nil
        let older = try JSONDecoder.lugn().decode(StateView.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(older.wake == nil)
    }
}

@Suite("Wake schedule")
struct WakeScheduleTests {
    /// Monday 16 November 2026, 19:30 in Stockholm (the fixtures' clock).
    let monday = Date(timeIntervalSince1970: 1_794_853_800)

    func view() throws -> WakeView {
        var wake = try #require(try TestFixtures.library.decode(StateView.self, "api/state-wake.json").wake)
        wake.skipDates = []
        return wake.recomputed(now: monday)
    }

    @Test func weekdaysAreMondayFirstInStockholm() throws {
        #expect(WakeCalendar.weekday(monday) == 0)
        #expect(WakeCalendar.dateString(monday) == "2026-11-16")
        // 23:30 UTC on Sunday is already Monday in Stockholm.
        #expect(WakeCalendar.weekday(Date(timeIntervalSince1970: 1_794_785_400)) == 0)
    }

    @Test func nextWakeStartsTheSunriseBeforeTheTime() throws {
        let wake = try view()
        let next = try #require(wake.next)
        #expect(next.date == "2026-11-17")
        #expect(next.time == "06:45")
        #expect(next.wakeAt == Date(timeIntervalSince1970: 1_794_894_300))
        #expect(next.startAt == Date(timeIntervalSince1970: 1_794_894_300 - 25 * 60))
        #expect(next.music)
        #expect(!next.skipped)
        #expect(wake.afterSkip == nil)

        var start = wake.settings
        start.light.timing = .start
        #expect(wake.with(start, now: monday).next?.startAt == next.wakeAt, "start timing: the light starts at the wake time")
        var button = wake.settings
        button.mode = .button
        #expect(wake.with(button, now: monday).next?.mode == .button)
    }

    @Test func skippingShowsWhatRunsInsteadAndUndoes() throws {
        let wake = try view()
        let skipped = wake.skipping(now: monday)
        #expect(skipped.next?.date == "2026-11-17")
        #expect(skipped.next?.skipped == true)
        #expect(skipped.afterSkip?.date == "2026-11-18")
        #expect(skipped.skipDates == ["2026-11-17"])
        #expect(WakeLabel(skipped) == .skipped)

        let back = skipped.unskipping("2026-11-17", now: monday)
        #expect(back.next == wake.next)
        #expect(back.afterSkip == nil)
        #expect(back.skipDates.isEmpty)
    }

    @Test func emptyDaysAndAWeekendAreSteppedOver() throws {
        var wake = try view()
        var settings = wake.settings
        // Friday evening: Saturday has no time, Sunday is 09:00.
        let friday = monday.addingTimeInterval(4 * 86_400)
        wake = wake.with(settings, now: friday)
        #expect(wake.next?.date == "2026-11-22")
        #expect(wake.next?.time == "09:00")

        settings.set(day: 6, to: nil)
        #expect(wake.with(settings, now: friday).next?.date == "2026-11-23")
        settings.schedule.enabled = false
        let off = wake.with(settings, now: friday)
        #expect(off.next == nil)
        #expect(WakeLabel(off) == .off)
    }

    @Test func settingADayTurnsTheWeekOn() {
        var settings = WakeSettings.defaults
        #expect(!settings.hasDays)
        settings.set(day: 2, to: "06:30")
        #expect(settings.schedule.enabled)
        #expect(settings.time(on: 2) == "06:30")
        #expect(settings.time(on: 9) == nil)
    }

    @Test func aGodnattOneOffWinsItsDateAndSkippingRemovesIt() throws {
        var wake = try view()
        let wakeAt = Date(timeIntervalSince1970: 1_794_895_200) // 07:00 on the 17th
        wake.next = WakeOccurrence(date: "2026-11-17", time: "07:00", wakeAt: wakeAt, startAt: wakeAt.addingTimeInterval(-1500), source: .once, mode: .auto, music: false, skipped: false)
        wake.skipDates = ["2026-11-17"]
        let kept = wake.recomputed(now: monday)
        #expect(kept.next?.source == .once)
        #expect(kept.next?.time == "07:00")
        #expect(kept.afterSkip == nil)

        let skipped = kept.skipping(now: monday)
        #expect(skipped.next?.source == .scheduled)
        #expect(skipped.next?.skipped == true)
        #expect(skipped.afterSkip?.date == "2026-11-18")
    }

    @Test func pageChoicesKeepAnUnusualValue() {
        #expect(WakeChoices.sunrise(including: 7) == [0, 7, 10, 15, 20, 25, 30, 40, 45, 60])
        #expect(WakeChoices.volumeKey(nil) == 0)
        #expect(WakeChoices.volumeKey(0.18) == 18)
        #expect(WakeChoices.volumes(including: 0.18).contains(18))
        #expect(WakeChoices.musicStart(WakeSettings.Music(enabled: true, at: .sunrise, offsetMinutes: 10, volume: nil)) == -1)
    }
}

@Suite("Wake through the store (mock server)")
@MainActor
struct WakeStoreTests {
    func started() async throws -> (RoomStore, MockTransport) {
        let transport = try MockTransport(fixtures: TestFixtures.library, configuration: .instant())
        let store = RoomStore(transport: transport, cache: InMemorySnapshotCache())
        store.start()
        #expect(await waitUntil { store.connection == .live && store.scopes != nil })
        return (store, transport)
    }

    @Test func hemShowsTheNextWake() async throws {
        let (store, _) = try await started()
        let room = try #require(store.snapshot)
        let wake = try #require(room.wake)
        let next = try #require(wake.next)
        #expect(next.startAt > Date())
        #expect(HomeAction.list(room).contains(.wake(.time(next.time))))
        #expect(room.routines?.bedtime?.plan?.time == next.time, "Godnatt's plan follows the wake")
        store.stop()
    }

    @Test func savesSkipsUndoesAndRefuses() async throws {
        let (store, transport) = try await started()
        let wake = try #require(store.snapshot?.wake)
        var settings = wake.settings
        settings.light.brightness = 80
        store.change(.wake(settings: settings, expectedGeneration: wake.generation))
        #expect(await waitUntil { store.settingWrite(.wake)?.phase == .saved })
        let saved = try #require(store.snapshot?.wake)
        #expect(saved.settings.light.brightness == 80)
        #expect(saved.generation != wake.generation)
        #expect(store.snapshot?.routines?.generation == saved.generation)

        let date = try #require(saved.next?.date)
        store.change(.wakeSkip(date: nil, expectedGeneration: saved.generation))
        #expect(await waitUntil { store.settingWrite(.wakeSkip)?.phase == .saved })
        #expect(store.snapshot?.wake?.next?.skipped == true)
        #expect(store.snapshot?.wake?.skipDates == [date])

        store.change(.wakeUnskip(date: date, expectedGeneration: try #require(store.snapshot?.wake?.generation)))
        #expect(await waitUntil { store.settingWrite(.wakeSkip)?.phase == .saved && store.snapshot?.wake?.next?.skipped == false })

        // Changed on a Hub meanwhile: 409 and nothing applied.
        await transport.changeWakeElsewhere()
        settings.light.brightness = 20
        store.change(.wake(settings: settings, expectedGeneration: try #require(store.snapshot?.wake?.generation)))
        #expect(await waitUntil { store.settingWrite(.wake)?.phase == .conflict })
        #expect(store.snapshot?.wake?.settings.light.brightness == 80)
        store.stop()
    }
}
