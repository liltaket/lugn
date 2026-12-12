import Foundation
import LugnKit
import Testing

@Suite("Connection state")
struct ConnectionMonitorTests {
    let t0 = Date(timeIntervalSince1970: 2_000_000)
    func at(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }

    @Test func connectingUntilFirstContact() {
        let monitor = ConnectionMonitor(staleAfter: 15, cachedContact: at(-600))
        #expect(monitor.state(at: at(0)) == .connecting, "a cache is not contact")
    }

    @Test func liveThenStaleWithoutEvents() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.streamOpened(at: at(0))
        #expect(monitor.state(at: at(14)) == .live)
        #expect(monitor.state(at: at(15)) == .stale(lastContact: at(0)))
        monitor.didHear(at: at(16))
        #expect(monitor.state(at: at(16)) == .live)
    }

    @Test func fetchedButNotStreamingIsStale() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.didHear(at: at(0))
        #expect(monitor.state(at: at(1)) == .stale(lastContact: at(0)))
    }

    @Test func offlineSinceLastContact() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.streamOpened(at: at(0))
        monitor.didHear(at: at(40))
        monitor.didFail(at: at(50))
        monitor.didFail(at: at(80))
        #expect(monitor.state(at: at(90)) == .offline(since: at(40)))
    }

    @Test func offlineOnColdStartUsesCachedTime() {
        var monitor = ConnectionMonitor(staleAfter: 15, cachedContact: at(-3600))
        monitor.didFail(at: at(1))
        #expect(monitor.state(at: at(2)) == .offline(since: at(-3600)))
    }

    @Test func offlineWithoutAnyHistoryUsesFirstFailure() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.didFail(at: at(1))
        monitor.didFail(at: at(5))
        #expect(monitor.state(at: at(6)) == .offline(since: at(1)))
    }

    @Test func recoversToLive() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.didFail(at: at(1))
        monitor.streamOpened(at: at(10))
        #expect(monitor.state(at: at(11)) == .live)
    }

    @Test func deliberateStopIsNotOffline() {
        var monitor = ConnectionMonitor(staleAfter: 15)
        monitor.streamOpened(at: at(0))
        monitor.stopped()
        #expect(monitor.state(at: at(1)) == .stale(lastContact: at(0)))
    }
}
