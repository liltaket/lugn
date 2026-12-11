import Foundation
import LugnKit
import SwiftUI

// What the room screens show, as plain data: the groups in Enheter, the
// actions on Hem, what a lamp can do, and where a player can play from.
// Views only draw these.

// MARK: Enheter

/// One group in Enheter, in the order they are drawn.
enum DeviceGroup: String, CaseIterable, Identifiable {
    case light, window, sound, screens, computer, printer, plugs, sensors, routines

    var id: String { rawValue }
}

/// One tile in Enheter.
enum DeviceItem: Hashable, Identifiable {
    /// A page of its own.
    case page(DeviceRoute)
    /// A switch (a smart plug), toggled in place; its page holds the timer.
    case toggle(String)

    var id: String {
        switch self {
        case let .page(route): "page-\(route)"
        case let .toggle(id): "switch-\(id)"
        }
    }
}

enum DeviceCatalog {
    /// Every device the room view exposes, grouped. A group with nothing in
    /// it is left out.
    static func groups(_ room: StateView) -> [(group: DeviceGroup, items: [DeviceItem])] {
        DeviceGroup.allCases.compactMap { group in
            let items = items(group, in: room)
            return items.isEmpty ? nil : (group, items)
        }
    }

    static func items(_ group: DeviceGroup, in room: StateView) -> [DeviceItem] {
        switch group {
        case .light:
            // A lamp with a rear is one device: its front stands for it.
            return room.lighting.lights.filter { !LampZones.isRear($0.id, room: room) }.map { .page(.lamp($0.id)) }
        case .window:
            // The window light and the switches its season schedules.
            let window: [DeviceItem] = room.settings?.window == nil ? [] : [.page(.windowLighting)]
            return window + (room.switches ?? []).filter { $0.schedule != .none }.map { .toggle($0.id) }
        case .plugs:
            return (room.switches ?? []).filter { $0.schedule == .none }.map { .toggle($0.id) }
        case .sound:
            return room.music.targets.map { .page(.speaker($0.id)) }
        case .screens:
            return (room.hubs ?? []).map { .page(.hub($0.id)) }
        case .computer:
            return room.computer.map { .page(.computer($0.deviceId)) }
        case .printer:
            return room.printer == nil ? [] : [.page(.printer)]
        case .sensors:
            return [.page(.presence)] + (room.environment == nil ? [] : [.page(.air)])
        case .routines:
            guard let routines = room.routines else { return [] }
            let bedtime: [DeviceItem] = routines.bedtime == nil ? [] : [.page(.routine(.bedtimeNight))]
            let wake: [DeviceItem] = room.wake == nil ? [] : [.page(.wake)]
            return bedtime + wake + OtherRoutines.list(routines).map { .page(.routine($0.id)) }
        }
    }
}

/// Routines other than Godnatt's own two, from what runs next and what runs now.
enum OtherRoutines {
    struct Item: Equatable {
        var id: RoutineID
        var name: String
        var kind: RoutineKind
        var next: Date?
        var running: Bool
    }

    static func list(_ routines: RoutinesView) -> [Item] {
        var list: [Item] = []
        for run in routines.next where run.routineId != .bedtimeNight && run.routineId != .bedtimeMorning {
            guard !list.contains(where: { $0.id == run.routineId }) else { continue }
            list.append(Item(id: run.routineId, name: run.name, kind: run.kind, next: run.at, running: routines.running.contains { $0.routineId == run.routineId }))
        }
        for run in routines.running where run.routineId != .bedtimeNight && run.routineId != .bedtimeMorning && !list.contains(where: { $0.id == run.routineId }) {
            list.append(Item(id: run.routineId, name: run.routineId.rawValue, kind: .custom, next: nil, running: true))
        }
        return list
    }
}

// MARK: Hem

/// The actions under the modes on Hem: each is one v1 command or opens the
/// sheet that sends it.
enum HomeAction: Hashable, Identifiable {
    /// Godnatt (`routines.bedtime` start), or the run under way.
    case goodnight(running: Bool)
    /// God morgon, while the button is offered.
    case goodMorning
    /// The next wake ("06:45", Av, Hoppar över); opens Väckning, or
    /// Godnatt's page from a server without the `wake` section.
    case wake(WakeLabel)
    /// Correct the doorway sensor's count (`presence.setCount`).
    case people(count: Int?)
    /// Back to the scene (`lighting.reapplyScene`); `changed` when a lamp
    /// was changed by hand.
    case restore(changed: Bool)

    var id: String {
        switch self {
        case .goodnight: "goodnight"
        case .goodMorning: "goodMorning"
        case .wake: "wake"
        case .people: "people"
        case .restore: "restore"
        }
    }

    static func list(_ room: StateView) -> [HomeAction] {
        var actions: [HomeAction] = []
        if let bedtime = room.routines?.bedtime {
            if bedtime.ready != nil, bedtime.morningAvailable {
                actions.append(.goodMorning)
            } else {
                actions.append(.goodnight(running: Bedtime.isRunning(room)))
            }
            actions.append(.wake(room.wake.map(WakeLabel.init) ?? bedtime.plan.map { .time($0.time) } ?? .unknown))
        }
        actions.append(.people(count: PeopleCount.reported(room.presence)))
        if room.lighting.currentSceneId != nil {
            actions.append(.restore(changed: room.lighting.lights.contains { !$0.overridden.isEmpty }))
        }
        return actions
    }
}

enum PeopleCount {
    /// What the sensor says, as a number: `nil` while it does not know.
    static func reported(_ presence: PresenceView) -> Int? {
        switch presence.state {
        case .confirmedEmpty: 0
        case .occupied: presence.personCount
        case .unknown: nil
        }
    }

    /// The counts the correction menu offers: 0–5, and the current one.
    static func choices(current: Int?) -> [Int] {
        var counts = Array(0...5)
        if let current, (0...10).contains(current), !counts.contains(current) { counts.append(current) }
        return counts
    }
}

// MARK: Lamps

enum LightAbility {
    /// Whether a lamp takes a colour, not only white. The server says so in
    /// `settings.sceneLights` once the lamp has reported. Without that: a
    /// lamp that has reported or been given a colour can; tunable-white
    /// strips (`…_cct`) cannot; the rest are offered it.
    static func supportsColour(_ light: LightView, described: [SceneLightView] = []) -> Bool {
        if let rgb = described.first(where: { $0.id == light.id })?.rgb { return rgb }
        if light.observed.rgb != nil || light.intent.rgb != nil { return true }
        return !light.id.rawValue.hasSuffix("_cct")
    }
}

// MARK: Music

/// Where a player can play from: its presets first, then its sources.
enum MusicSources {
    enum Choice: Hashable, Identifiable {
        case preset(MusicPreset)
        case source(String)

        var id: String {
            switch self {
            case let .preset(preset): "preset-\(preset.rawValue)"
            case let .source(source): "source-\(source)"
            }
        }
    }

    /// A source a preset already covers (Optical) is not listed twice.
    static func choices(_ target: MusicTargetView) -> [Choice] {
        let presets = target.presets.filter { $0 != .unknown }
        let covered = Set(presets.compactMap { $0 == .optical ? "optical" : nil })
        var seen = Set<String>()
        let sources = target.allowedSources.filter { source in
            let key = source.lowercased()
            return !covered.contains(key) && seen.insert(key).inserted
        }
        return presets.map(Choice.preset) + sources.map(Choice.source)
    }

    /// Whether this choice is what the player reports playing from.
    static func isCurrent(_ choice: Choice, _ target: MusicTargetView) -> Bool {
        guard let source = target.observed.source?.lowercased() else { return false }
        switch choice {
        case let .source(name): return source == name.lowercased()
        case .preset(.optical): return source.contains("optical")
        case .preset(.spotifyDJ), .preset(.unknown): return false
        }
    }

    /// A fade under way (`active` or `settling`).
    static func isFading(_ target: MusicTargetView) -> Bool {
        guard let fade = target.fade else { return false }
        return fade.status == "active" || fade.status == "settling"
    }
}

/// Menu choices for a setting held as a fraction: the standard percentages,
/// plus the current value when it is not one of them.
enum PercentChoices {
    static func options(_ standard: [Int], current: Double?) -> [Int] {
        guard let current else { return standard }
        let percent = Int((current * 100).rounded())
        return standard.contains(percent) ? standard : (standard + [percent]).sorted()
    }

    static func percent(_ fraction: Double?) -> Int? {
        fraction.map { Int(($0 * 100).rounded()) }
    }
}


/// What the wake shows in one word: Hem's button and the Enheter tile.
enum WakeLabel: Hashable {
    /// The next wake runs at this time.
    case time(String)
    /// The next wake is skipped.
    case skipped
    /// No wake coming.
    case off
    /// An older server: nothing planned that the app knows of.
    case unknown

    init(_ wake: WakeView) {
        if let next = wake.next {
            self = next.skipped ? .skipped : .time(next.time)
        } else {
            self = .off
        }
    }

    var text: Text {
        switch self {
        case let .time(time): Text(verbatim: time)
        case .skipped: Text("Hoppar över")
        case .off: Text("Av")
        case .unknown: Text("Väckning")
        }
    }

    var spoken: Text {
        switch self {
        case let .time(time): Text("Väckning \(time)")
        case .skipped: Text("Väckning, hoppar över nästa")
        case .off: Text("Väckning av")
        case .unknown: Text("Väckning")
        }
    }

    var symbol: String {
        switch self {
        case .time: "alarm.fill"
        case .skipped: "forward.end.alt"
        case .off, .unknown: "alarm"
        }
    }

    var isOn: Bool { if case .time = self { true } else { false } }
}
