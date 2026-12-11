import LugnDesign
import SwiftUI
import Testing

/// DESIGN.md section 9, entry by entry.
@Suite("Haptic map")
struct HapticMapTests {
    @Test("Each moment plays the feedback the design names", arguments: [
        (HapticEvent.tileDown, SensoryFeedback.impact(flexibility: .soft, intensity: 0.5)),
        (.confirmed, .impact(flexibility: .soft, intensity: 0.4)),
        (.failed, .error),
        (.refused, .warning),
        (.holdOpened, .impact(weight: .medium)),
        (.faderStep, .impact(flexibility: .soft, intensity: 0.35)),
        (.faderDetent, .selection),
        (.faderEnd, .impact(flexibility: .rigid, intensity: 0.7)),
        (.hueBand, .impact(flexibility: .soft, intensity: 0.35)),
        (.volumeStep, .selection),
        (.transport, .impact(weight: .light)),
        (.choice, .selection),
        (.countTap, .impact(weight: .light)),
        (.countAcknowledged, .impact(flexibility: .soft, intensity: 0.4)),
        (.countLimit, .impact(flexibility: .rigid, intensity: 0.7)),
        (.wakeStep, .selection),
        (.hourDetent, .impact(flexibility: .rigid, intensity: 0.6)),
        (.bedtimeStart, .impact(weight: .heavy, intensity: 0.6)),
        (.saved, .success),
    ])
    func feedback(event: HapticEvent, expected: SensoryFeedback) {
        #expect(event.feedback == expected)
    }

    @Test("Every event is covered by the table above")
    func coverage() {
        #expect(HapticEvent.allCases.count == 19)
    }

    @Test("Fader neighbours feel different: step, detent and wall never share a feedback")
    func faderNeighboursDiffer() {
        let fader: [HapticEvent] = [.faderStep, .faderDetent, .faderEnd]
        #expect(Set(fader.map(\.generator.debugKey)).count == 3)
        #expect(Set(fader.map { "\($0.feedback)" }).count == 3)
    }

    @Test("Tap, confirmation and failure on a tile are three different feelings")
    func tileNeighboursDiffer() {
        let tile: [HapticEvent] = [.tileDown, .confirmed, .failed, .refused, .holdOpened]
        #expect(Set(tile.map(\.generator.debugKey)).count == tile.count)
    }

    @Test("Direct generators match the SwiftUI feedback", arguments: HapticEvent.allCases)
    func generatorMatches(event: HapticEvent) {
        switch (event.generator, event.feedback) {
        case (.selection, .selection): break
        case (.notification(.error), .error), (.notification(.warning), .warning), (.notification(.success), .success): break
        case let (.impact(style, intensity), feedback):
            let expected: SensoryFeedback = switch style {
            case .soft: .impact(flexibility: .soft, intensity: intensity)
            case .rigid: .impact(flexibility: .rigid, intensity: intensity)
            case .light: .impact(weight: .light, intensity: intensity)
            case .medium: .impact(weight: .medium, intensity: intensity)
            case .heavy: .impact(weight: .heavy, intensity: intensity)
            }
            #expect(feedback == expected)
        default:
            Issue.record("\(event) generator \(event.generator) does not match \(event.feedback)")
        }
    }
}

extension FeedbackGenerator {
    var debugKey: String { "\(self)" }
}
