import LugnDesign
import Testing

/// IMPLEMENTATION-BRIEF.md section 5: detents, ticks, walls and throttling.
@Suite("Fader detents")
struct FaderEngineTests {
    /// Drags from `from` to `to` in `steps` samples over `seconds`; returns the haptics.
    static func sweep(_ engine: inout FaderEngine, from: Double, to: Double, steps: Int, seconds: Double) -> [(Double, HapticEvent)] {
        engine.begin(raw: from, at: 0)
        var events: [(Double, HapticEvent)] = []
        for i in 1...steps {
            let raw = from + (to - from) * Double(i) / Double(steps)
            if let e = engine.drag(raw: raw, at: seconds * Double(i) / Double(steps)) { events.append((engine.value, e)) }
        }
        return events
    }

    @Test("Slowly: a soft tick every 5 %, a detent at 1, 25, 50, 75 and a wall at 100")
    func slowSweep() {
        var engine = FaderEngine(spec: .brightness, value: 0)
        // 0 → 100 in 10 s = 10 %/s, well under both speed limits.
        let events = Self.sweep(&engine, from: 0, to: 100, steps: 1000, seconds: 10)
        let detents = events.filter { $0.1 == .faderDetent }.map(\.0)
        let walls = events.filter { $0.1 == .faderEnd }.map(\.0)
        let ticks = events.filter { $0.1 == .faderStep }.map { ($0.0 / 5).rounded() * 5 }
        #expect(detents == [1, 25, 50, 75])
        #expect(walls == [100])
        // Every 5 % step outside a magnet zone ticks once.
        #expect(Set(ticks) == Set([5, 10, 15, 20, 30, 35, 40, 45, 55, 60, 65, 70, 80, 85, 90, 95]))
        #expect(ticks.count == 16)
    }

    @Test("Fast: only the walls; detents do not grab and ticks are muted")
    func fastSweep() {
        var engine = FaderEngine(spec: .brightness, value: 0)
        // 0 → 100 in 0.3 s ≈ 333 %/s, above 220 (release) and 160 (quiet).
        let events = Self.sweep(&engine, from: 0, to: 100, steps: 60, seconds: 0.3)
        #expect(events.allSatisfy { $0.1 != .faderStep })
        #expect(events.contains { $0.1 == .faderEnd && $0.0 == 100 })
        // The value is the finger's, not the detent's, while fast.
        var e2 = FaderEngine(spec: .brightness, value: 40)
        e2.begin(raw: 40, at: 0)
        e2.drag(raw: 49, at: 0.01) // 900 %/s, inside the 50 magnet
        #expect(e2.value == 49)
    }

    @Test("A detent holds the value inside its magnet while slow")
    func detentHolds() {
        var engine = FaderEngine(spec: .brightness, value: 45)
        engine.begin(raw: 45, at: 0)
        engine.drag(raw: 48, at: 1)
        #expect(engine.value == 50)
        engine.drag(raw: 52.4, at: 2)
        #expect(engine.value == 50)
        engine.drag(raw: 52.6, at: 3)
        #expect(engine.value == 52.6)
    }

    @Test("A detent clicks once on entry, not on every sample inside it")
    func detentClicksOnce() {
        var engine = FaderEngine(spec: .brightness, value: 45)
        engine.begin(raw: 45, at: 0)
        var events: [HapticEvent] = []
        for (i, raw) in [48.0, 49, 50, 51, 52].enumerated() {
            if let e = engine.drag(raw: raw, at: Double(i + 1)) { events.append(e) }
        }
        #expect(events == [.faderDetent])
    }

    @Test("Touching down on a detent does not click")
    func pressOnDetentIsSilent() {
        var engine = FaderEngine(spec: .brightness, value: 50)
        engine.begin(raw: 50, at: 0)
        let event = engine.drag(raw: 50.5, at: 0.1)
        #expect(event == nil)
    }

    @Test("The ends are walls: pulling past them clamps and fires once")
    func walls() {
        var engine = FaderEngine(spec: .brightness, value: 95)
        engine.begin(raw: 95, at: 0)
        var events: [HapticEvent] = []
        for (i, raw) in [97.0, 99, 101, 120, 140].enumerated() {
            if let e = engine.drag(raw: raw, at: Double(i + 1)) { events.append(e) }
        }
        #expect(events == [.faderEnd])
        #expect(engine.value == 100)
    }

    @Test("Release inside a magnet settles on the detent")
    func releaseSettles() {
        var engine = FaderEngine(spec: .brightness, value: 30)
        engine.begin(raw: 30, at: 0)
        engine.drag(raw: 73.4, at: 0.05) // fast: not grabbed during the drag
        #expect(engine.value == 73.4)
        let settled = engine.end()
        #expect(settled == 75)
    }

    @Test("Warmth stops at 2200, 2700, 4000 and 6500 K; 6500 is a wall")
    func warmth() {
        var engine = FaderEngine(spec: .warmth, value: 2000)
        let events = Self.sweep(&engine, from: 2000, to: 6500, steps: 900, seconds: 12)
        #expect(events.filter { $0.1 == .faderDetent }.map(\.0) == [2200, 2700, 4000])
        #expect(events.filter { $0.1 == .faderEnd }.map(\.0) == [6500])
        #expect(!events.contains { $0.1 == .faderStep })
    }

    @Test("Colour: one soft tick entering each of the eight hues")
    func hueBands() {
        var engine = FaderEngine(spec: .hue, value: 0)
        let events = Self.sweep(&engine, from: 0, to: 1, steps: 800, seconds: 8)
        #expect(events.map(\.1) == Array(repeating: .hueBand, count: 7))
        #expect(HueRamp.band(0) == 0 && HueRamp.band(0.999) == 7 && HueRamp.band(1) == 7)
    }

    @Test("Lamp rows: selection at 25, 50, 75; rigid at 0 and 100")
    func lampRow() {
        var engine = FaderEngine(spec: .lampRow, value: 0)
        let up = Self.sweep(&engine, from: 0, to: 100, steps: 500, seconds: 10)
        #expect(up.filter { $0.1 == .faderDetent }.map(\.0) == [25, 50, 75])
        #expect(up.filter { $0.1 == .faderEnd }.map(\.0) == [100])
        let down = Self.sweep(&engine, from: 100, to: 0, steps: 500, seconds: 10)
        #expect(down.filter { $0.1 == .faderEnd }.map(\.0) == [0])
    }

    @Test("Volume ticks every 5 points with the volume haptic")
    func volume() {
        var engine = FaderEngine(spec: .volume, value: 20)
        let events = Self.sweep(&engine, from: 20, to: 40, steps: 400, seconds: 10)
        #expect(events.map(\.0) == [25, 30, 35, 40])
        #expect(events.allSatisfy { $0.1 == .volumeStep })
    }

    @Test("Rubber band: grows with the pull, never reaches the track length")
    func rubberBand() {
        #expect(FaderEngine.rubberBand(0, dimension: 292) == 0)
        let a = FaderEngine.rubberBand(20, dimension: 292)
        let b = FaderEngine.rubberBand(200, dimension: 292)
        #expect(a > 0 && a < 20)
        #expect(b > a && b < 292 * 0.3)
        #expect(FaderEngine.rubberBand(-20, dimension: 292) == -a)
    }

    @Test("Sends at most every 120 ms while dragging and once on release")
    func throttle() {
        var throttle = SendThrottle()
        var sent: [Double] = []
        for i in 0..<50 { // 50 samples, 10 ms apart = 0.5 s
            let value = Double(i)
            if throttle.shouldSend(value, at: Double(i) * 0.01) { sent.append(value) }
        }
        #expect(sent == [0, 12, 24, 36, 48])
        let final = throttle.shouldSendFinal(49)
        #expect(final)
        // A release on a value that already went out sends nothing more.
        var t2 = SendThrottle()
        let first = t2.shouldSend(30, at: 0)
        let again = t2.shouldSendFinal(30)
        #expect(first)
        #expect(!again)
    }
}
