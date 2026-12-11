import Foundation
@testable import Lugn
import LugnKit
import Testing

/// The "Byggd för Lugn" card: the same facts for every firmware kind, the
/// dial and free memory only when the lamp reports them, and a status line
/// only when something is off.
@Suite("Byggd för Lugn")
@MainActor
struct FirmwarePanelTests {
    private let now = Date(timeIntervalSince1970: 1_794_853_800)

    private func lamp(_ kind: String, link: String = "native", confirmed: Bool? = true, dial: LampFirmwareView.Dial? = nil, freeHeapBytes: Int? = nil) -> LampFirmwareView {
        LampFirmwareView(lightId: LightID(rawValue: "lighting.x"), kind: kind, link: link, firmware: "1.2.1", confirmed: confirmed, uptimeSeconds: 3600, rssi: -63, resetReason: "watchdog", dial: dial, freeHeapBytes: freeHeapBytes, observedAt: now)
    }

    @Test("lamp15 shows uptime, Wi-Fi and last restart like an LB100; the link is the seal")
    func sameFactsForBothKinds() {
        let symbols = ["clock", "wifi", "arrow.counterclockwise"]
        #expect(FirmwarePanel.facts(lamp("lamp15"), now: now).map(\.symbol) == symbols)
        #expect(FirmwarePanel.facts(lamp("lb100"), now: now).map(\.symbol) == symbols)
    }

    @Test("Vred and Ledigt minne show only when reported")
    func optionalRows() {
        let dial = LampFirmwareView.Dial(events: 3, missed: 0, lastEvent: "press", lastAt: now)
        let symbols = FirmwarePanel.facts(lamp("lamp15", dial: dial, freeHeapBytes: 45056), now: now).map(\.symbol)
        #expect(symbols.suffix(2) == ["dial.medium", "memorychip"])
        let noDetail = FirmwarePanel.facts(lamp("lamp15", dial: LampFirmwareView.Dial(events: 0, missed: 0)), now: now)
        #expect(noDetail.last?.symbol == "dial.medium" && noDetail.last?.detail == nil)
    }

    @Test("The dial's value counts events and, when any, missed ones")
    func dialValue() {
        #expect(FirmwarePanel.dialValue(.init(events: 14, missed: 0)) == "14 händelser")
        #expect(FirmwarePanel.dialValue(.init(events: 1, missed: 0)) == "1 händelse")
        #expect(FirmwarePanel.dialValue(.init(events: 14, missed: 2)) == "14 händelser")
        #expect(FirmwarePanel.dialLabel(.init(events: 14, missed: 0)) == "Vred")
        #expect(FirmwarePanel.dialLabel(.init(events: 14, missed: 2)) == "Vred, 2 missade")
        #expect(FirmwarePanel.dialLabel(.init(events: 37, missed: 1)) == "Vred, 1 missad")
    }

    @Test("The subtitle names the gesture and how long ago, and is gone before one")
    func dialDetail() {
        let ago = now.addingTimeInterval(-180)
        let relative = LugnFormat.relative(ago, now: now)
        #expect(relative.contains("3"))
        #expect(FirmwarePanel.dialDetail(.init(events: 1, missed: 0, lastEvent: "press_right", lastAt: ago), now: now) == "senast: tryck + höger \(relative)")
        #expect(FirmwarePanel.dialDetail(.init(events: 1, missed: 0, lastEvent: "double_press", lastAt: ago), now: now) == "senast \(relative)")
        #expect(FirmwarePanel.dialDetail(.init(events: 0, missed: 0), now: now) == nil)
        let names = ["press", "press_right", "press_left", "right", "left", "long_press"].compactMap(FirmwarePanel.gesture)
        #expect(names == ["tryck", "tryck + höger", "tryck + vänster", "höger", "vänster", "långt tryck"])
    }

    @Test("Free memory reads in kB")
    func freeMemory() {
        #expect(FirmwarePanel.freeMemory(45056) == "44 kB")
        #expect(FirmwarePanel.freeMemory(812) == "812 B")
    }

    @Test("A status line only when something is off")
    func statusOnlyWhenOff() {
        #expect(FirmwarePanel.status(lamp("lb100")) == nil)
        #expect(FirmwarePanel.healthy(lamp("lb100")))
        #expect(FirmwarePanel.status(lamp("lb100", confirmed: nil)) == nil)
        #expect(FirmwarePanel.status(lamp("lb100", confirmed: false)) != nil)
        #expect(!FirmwarePanel.healthy(lamp("lb100", confirmed: false)))
        #expect(FirmwarePanel.status(lamp("lamp15", link: "fallback")) != nil)
        #expect(FirmwarePanel.status(lamp("lamp15", link: "down")) != nil)
        #expect(!FirmwarePanel.healthy(lamp("lamp15", link: "down")))
    }
}
