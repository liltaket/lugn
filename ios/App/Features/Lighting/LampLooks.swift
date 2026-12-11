import LugnDesign
import LugnKit
import SwiftUI

// What a lamp on Lugn's firmware may show: the screen ambilight and the
// music look (`firmware[].modes`, written with `settings.lampMode`).
//
// One choice per lamp, the lamp's hold. Auto lets each look run in its own
// situation, each with a switch of its own (film, game, music); Stilla runs
// none; Ambilight and Musik force that one look whatever the room does. The
// screen shows a change at once from the write in flight and takes the
// server's answer over when it comes.

/// The lamp's looks: "Läge" and what it shows now, the hold as four chips,
/// and the switches and menus that belong to it (Auto's own switches only
/// in Auto).
struct LampLooks: View {
    @Environment(RoomStore.self) private var store
    let modes: LampModes
    let tint: RGB
    @State private var choices = 0

    var body: some View {
        let shown = shown
        VStack(alignment: .leading, spacing: Space.x2) {
            VStack(alignment: .leading, spacing: Space.x1) {
                HStack(alignment: .center) {
                    Text("Läge").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: Space.x1)
                    if let now = shown.now, now != .unknown {
                        NowBadge(Text(verbatim: Self.nowText(now)), tint: tint)
                            .accessibilityLabel(Text("Visar nu \(Self.nowText(now))"))
                    }
                }
                HStack(spacing: Space.x1) {
                    ForEach(shown.holds, id: \.self) { hold in
                        ModeChip(symbol: Self.symbol(hold), title: Self.title(hold), chosen: shown.hold == hold, tint: tint) {
                            choices += 1
                            store.change(.lampMode(light: modes.lightId, change: LampModeChange(hold: hold)))
                        }
                    }
                }
                .haptic(.choice, trigger: choices)
                if shown.hold == .unknown {
                    Self.note(shown).lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                }
            }
            rows(shown)
        }
        .disabled(!store.canChangeSettings)
    }

    // MARK: Rows

    @ViewBuilder
    private func rows(_ shown: LampModes) -> some View {
        let saving = store.settingWrite(.lampMode(modes.lightId))?.isSaving == true
        let auto = shown.hold == .auto
        let autoRows = auto && (shown.film != nil || shown.game != nil || shown.music != nil)
        if autoRows || (shown.beat != nil && shown.hasMusic) || shown.area != nil {
            SettingsBlock(title: nil, slots: [.lampMode(modes.lightId)]) {
                if auto, let film = shown.film {
                    SettingToggleRow(symbol: "film", name: Text("Ambilight vid film"), isOn: film, saving: saving) { change(film: $0) }
                }
                if auto, let game = shown.game {
                    SettingToggleRow(symbol: "gamecontroller", name: Text("Ambilight vid spel"), isOn: game, saving: saving) { change(game: $0) }
                }
                if auto, let music = shown.music {
                    SettingToggleRow(symbol: "music.note", name: Text("Musik när något spelar"), isOn: music, saving: saving) { change(music: $0) }
                }
                if let beat = shown.beat, shown.hasMusic {
                    SettingMenuRow(
                        symbol: "waveform",
                        name: Text("Musikens rörelse"),
                        value: Text(verbatim: beat.choices.first { $0.value == beat.value }?.label ?? ""),
                        options: beat.choices.map { (value: $0.value, label: $0.label) },
                        selected: beat.value,
                        saving: saving
                    ) { change(beat: $0) }
                }
                if let area = shown.area {
                    SettingMenuRow(
                        symbol: "rectangle.bottomhalf.inset.filled",
                        name: Text("Ambilight följer"),
                        value: Self.areaLabel(area),
                        options: Self.areas.map { (value: $0, label: Self.areaText($0)) },
                        selected: area,
                        saving: saving
                    ) { change(area: $0) }
                }
            }
        }
    }

    private func change(film: Bool? = nil, game: Bool? = nil, music: Bool? = nil, area: LampModes.Area? = nil, beat: Int? = nil) {
        store.change(.lampMode(light: modes.lightId, change: LampModeChange(film: film, game: game, music: music, area: area, beat: beat)))
    }

    /// The server's modes with a write in flight laid over them.
    private var shown: LampModes {
        if let write = store.settingWrite(.lampMode(modes.lightId)), write.isSaving, case let .lampMode(_, change) = write.change {
            return modes.applying(change)
        }
        return modes
    }

    // MARK: Words

    private static let areas: [LampModes.Area] = [.bottom, .average, .weighted, .top]

    static func symbol(_ hold: LampModes.Hold) -> String {
        switch hold {
        case .auto: "sparkles"
        case .still: "pause"
        case .ambilight: "display"
        case .music: "music.note"
        case .unknown: "questionmark"
        }
    }

    static func title(_ hold: LampModes.Hold) -> Text {
        switch hold {
        case .auto: Text("Auto")
        case .still: Text("Stilla")
        case .ambilight: Text("Ambilight")
        case .music: Text("Musik")
        case .unknown: Text("Okänt")
        }
    }

    static func nowText(_ look: LampModes.Look?) -> String {
        switch look {
        case .off: String(localized: "Släckt")
        case .still: String(localized: "Eget ljus")
        case .ambilight: String(localized: "Ambilight")
        case .music: String(localized: "Musik")
        case .unknown, nil: ""
        }
    }


    static func areaText(_ area: LampModes.Area) -> String {
        switch area {
        case .bottom: String(localized: "Skärmens nederkant")
        case .average: String(localized: "Hela bilden")
        case .weighted: String(localized: "Hela bilden, mest nederkant")
        case .top: String(localized: "Skärmens överkant")
        case .unknown: ""
        }
    }

    static func areaLabel(_ area: LampModes.Area) -> Text { Text(verbatim: areaText(area)) }

    /// One line on what the hold means, in the lamp's own words.
    static func note(_ modes: LampModes) -> Text {
        switch modes.hold {
        case .auto:
            var parts: [String] = []
            switch (modes.film == true, modes.game == true) {
            case (true, true): parts.append(String(localized: "Ambilight vid film och spel"))
            case (true, false): parts.append(String(localized: "Ambilight vid film"))
            case (false, true): parts.append(String(localized: "Ambilight vid spel"))
            case (false, false): break
            }
            if modes.music == true { parts.append(String(localized: "musik när något spelar")) }
            guard !parts.isEmpty else { return Text("Inget är på i Auto: lampan visar bara sin egen färg.") }
            let line = parts.joined(separator: ", ")
            return Text(verbatim: line.prefix(1).uppercased() + line.dropFirst() + ".")
        case .still: return Text("Ingen rörelse. Lampan visar bara sin egen färg, vad som än händer.")
        case .ambilight: return Text("Ambilight hela tiden, även utan film. Följer skärmen.")
        case .music: return Text("Följer musiken så fort något spelar, i alla scener.")
        case .unknown: return Text("Ett läge den här appen inte känner till.")
        }
    }
}

