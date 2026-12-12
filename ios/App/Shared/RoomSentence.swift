import Foundation
import LugnKit

/// The one serif line on Hem, assembled from state by fixed rules (no
/// model, no guessing). v2 direction: at most six words, and only what the
/// rest of the screen does not already show (presence is the orb, music the
/// player). The first rule that has something to say wins:
///
/// 1. Offline: "Når inte Lugn."
/// 2. Godnatt running: "Godnatt. Släckt om 11 min." / "Släckt. Sov gott."
/// 3. Exit grace: "Rummet verkar tomt."
/// 4. Presence unknown: "Vet inte om någon är här."
/// 5. Unreachable lamps: "En lampa svarar inte." / "Två lampor svarar inte."
/// 6. Light: "Mysljus i sovrummet." / "Släckt i sovrummet." / "Eget ljus i sovrummet."
/// 7. Nothing known: "" (the line is not drawn).
enum RoomSentence {
    static let maxWords = 6

    struct Input: Equatable {
        var room: StateView?
        /// The scene to name: the optimistic one while a tap is in flight.
        var sceneID: SceneID?
        var offline: Bool
        var now: Date
    }

    static func compose(_ input: Input) -> String {
        if input.offline { return String(localized: "Når inte Lugn.") }
        guard let room = input.room else { return "" }

        if let running = Bedtime.running(room) {
            let end = running.startedAt.addingTimeInterval(Bedtime.fade)
            let minutes = Int((end.timeIntervalSince(input.now) / 60).rounded(.up))
            if minutes <= 0 { return String(localized: "Släckt. Sov gott.") }
            return String(localized: "Godnatt. Släckt om \(minutes)\u{00A0}min.")
        }
        if room.presence.exitPending != nil { return String(localized: "Rummet verkar tomt.") }
        if room.presence.state == .unknown { return String(localized: "Vet inte om någon är här.") }

        let unreachable = room.lighting.lights.filter { $0.availability == .unavailable }.count
        if unreachable > 0 { return String(localized: "\(SwedishCount.lamps(unreachable, capitalized: true)) svarar inte.") }

        return fit(light(room, sceneID: input.sceneID))
    }

    static func light(_ room: StateView, sceneID: SceneID?) -> String {
        let lights = room.lighting.lights
        let scene = room.lighting.scene(sceneID)
        let anyOn = lights.contains(where: \.isObservedOn)
        if scene?.allOff == true { return String(localized: "Släckt i sovrummet.") }
        if lights.contains(where: { !$0.overridden.isEmpty && $0.isObservedOn }) { return String(localized: "Eget ljus i sovrummet.") }
        if let scene { return String(localized: "\(scene.name) i sovrummet.") }
        if lights.isEmpty || lights.allSatisfy({ $0.observed.power == nil }) { return "" }
        return anyOn ? String(localized: "Eget ljus i sovrummet.") : String(localized: "Släckt i sovrummet.")
    }

    /// A long user scene name drops the place, then the line.
    static func fit(_ line: String) -> String {
        if words(line) <= maxWords { return line }
        let suffix = String(localized: " i sovrummet.")
        if line.hasSuffix(suffix) {
            let short = String(line.dropLast(suffix.count)) + "."
            if words(short) <= maxWords { return short }
        }
        return ""
    }

    static func words(_ line: String) -> Int {
        line.split(whereSeparator: { $0 == " " }).count
    }
}

/// Swedish counts in words (DESIGN.md: "en person, två personer").
enum SwedishCount {
    /// Words up to twelve, digits after. Common gender ("en"), which is
    /// what lampa and person take.
    static func word(_ n: Int) -> String {
        let words = ["noll", "en", "två", "tre", "fyra", "fem", "sex", "sju", "åtta", "nio", "tio", "elva", "tolv"]
        return n >= 0 && n < words.count ? words[n] : String(n)
    }

    static func lamps(_ n: Int, capitalized: Bool = false) -> String {
        let count = capitalized ? word(n).capitalizedFirst : word(n)
        return n == 1 ? String(localized: "\(count) lampa") : String(localized: "\(count) lampor")
    }

    /// People are counted in words up to four (DESIGN.md section 2).
    static func people(_ n: Int, capitalized: Bool = false) -> String {
        let raw = n <= 4 ? word(n) : String(n)
        let count = capitalized ? raw.capitalizedFirst : raw
        return n == 1 ? String(localized: "\(count) person") : String(localized: "\(count) personer")
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
