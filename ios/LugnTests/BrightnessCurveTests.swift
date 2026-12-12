import LugnDesign
import Testing

/// The lamp brightness curve: the dim end gets the travel, the far left is
/// 1 % and never off.
@Suite("Brightness curve")
struct BrightnessCurveTests {
    let curve = BrightnessCurve.lamp

    @Test("The far left is 1 %, the far right 100 %")
    func ends() {
        #expect(curve.percent(at: 0) == 1)
        #expect(curve.percent(at: -0.3) == 1)
        #expect(curve.percent(at: 1) == 100)
        #expect(curve.percent(at: 1.4) == 100)
    }

    @Test("1–10 % take about a third of the travel")
    func dimEndGetsTravel() {
        let tenPercent = curve.position(of: 10)
        #expect(tenPercent > 0.28 && tenPercent < 0.33)
        // Linear would give 1–10 % a tenth of the bar.
        #expect(curve.position(of: 50) > 0.65)
        #expect(curve.percent(at: 0.5) == 26)
    }

    @Test("Position and percent round-trip at every whole percent")
    func roundTrip() {
        for percent in 1...100 {
            #expect(curve.percent(at: curve.position(of: Double(percent))) == percent)
        }
    }

    @Test("Positions climb monotonically and never skip low levels")
    func monotonic() {
        var last = 0
        var seen = Set<Int>()
        for i in 0...1000 {
            let percent = curve.percent(at: Double(i) / 1000)
            #expect(percent >= last)
            last = percent
            seen.insert(percent)
        }
        #expect(Set(1...20).isSubset(of: seen))
    }

    @Test("Off sits at the far left, like the floor")
    func offIsFarLeft() {
        #expect(curve.position(of: 0) == 0)
        #expect(curve.position(of: 1) == 0)
    }

    @Test("Steps, chips and drags stay inside 1–100")
    func floor() {
        #expect(curve.clamped(0) == 1)
        #expect(curve.clamped(0.4) == 1)
        #expect(curve.clamped(140) == 100)
        #expect(curve.step(1, by: -1) == 1)
        #expect(curve.step(2, by: -1) == 1)
        #expect(curve.step(100, by: 1) == 100)
        #expect(curve.step(9, by: 1) == 10)
    }

    @Test("VoiceOver walks fine stops at the dim end and stops at the floor")
    func voiceOverStops() {
        #expect(curve.adjusted(1, up: false) == 1)
        #expect(curve.adjusted(0, up: true) == 1)
        #expect(curve.adjusted(1, up: true) == 2)
        #expect(curve.adjusted(4, up: true) == 5)
        #expect(curve.adjusted(4, up: false) == 3)
        #expect(curve.adjusted(100, up: true) == 100)
        #expect(curve.adjusted(100, up: false) == 90)
    }

    @Test("The curved bar's walls sit at 1 % and 100 %")
    func walls() {
        var engine = FaderEngine(spec: .lampCurve, value: 20)
        engine.begin(raw: 20, at: 0)
        var events: [HapticEvent] = []
        for i in 1...200 {
            if let event = engine.drag(raw: 20 - Double(i) * 0.2, at: Double(i) * 0.05) { events.append(event) }
        }
        #expect(engine.value == 0)
        #expect(curve.percent(at: engine.value / 100) == 1)
        #expect(events.last == .faderEnd)
    }
}
