import LugnDesign
import LugnSelf
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// Shared pieces of the Jag tab. Copy lives in the "Me" string table
// (Me.xcstrings), so it never collides with Localizable.xcstrings.

/// Starts the Jag data at launch (also on a background launch for a visit).
enum MeBootstrap {
    @MainActor static func run() {
        #if DEBUG
        // `-LugnSelfDemo YES`: invented data for screenshots and review.
        let demo = UserDefaults.standard.bool(forKey: "LugnSelfDemo")
        #else
        let demo = false
        #endif
        SelfRuntime.bootstrap(demo: demo)
    }
}

extension EnvironmentValues {
    @Entry var visitMonitor: VisitMonitor? = nil
}

// MARK: Colour

/// One hue per subject. Content colours, never glass; dark and light differ
/// so each keeps its contrast on `raised`.
enum MeColor {
    static let sleep = dynamic(dark: 0xB4A5FF, light: 0x5A47C0)
    static let deep = dynamic(dark: 0x7B66EC, light: 0x3A2A9A)
    static let core = dynamic(dark: 0xA898FF, light: 0x6D5AD4)
    static let rem = dynamic(dark: 0x8CD2FF, light: 0x1D7DBE)
    static let awake = dynamic(dark: 0xF2C878, light: 0xA26600)
    static let unspecified = dynamic(dark: 0x8F88BC, light: 0x7C75A6)
    static let activity = dynamic(dark: 0x96E18C, light: 0x2D7A33)
    static let heart = dynamic(dark: 0xFF8FA3, light: 0xC0304B)
    static let places = dynamic(dark: 0x82B9FF, light: 0x1F5EBD)
    static let watch = dynamic(dark: 0x7FDCCF, light: 0x0E7469)

    /// Place colours in the order places are ranked; unnamed places are grey.
    static let placeTints: [Color] = [
        places,
        dynamic(dark: 0x8FF0C4, light: 0x0B7A55),
        dynamic(dark: 0xF2C878, light: 0xA26600),
        dynamic(dark: 0xBEA5FF, light: 0x6A4CC6),
    ]
    static let unnamedPlace = dynamic(dark: 0x6F7C88, light: 0x9AA6A2)

    static func stage(_ stage: SleepStage) -> Color {
        switch stage {
        case .awake: awake
        case .rem: rem
        case .core: core
        case .deep: deep
        case .unspecified: unspecified
        }
    }

    private static func dynamic(dark: UInt32, light: UInt32) -> Color {
        #if canImport(UIKit)
        let d = UIColor(Color(hex: dark)), l = UIColor(Color(hex: light))
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .light ? l : d })
        #else
        return Color(hex: dark)
        #endif
    }
}

// MARK: Words for model values

enum MeCopy {
    static func stage(_ stage: SleepStage) -> LocalizedStringResource {
        switch stage {
        case .awake: LocalizedStringResource("Vaken", table: "Me")
        case .rem: LocalizedStringResource("REM", table: "Me")
        case .core: LocalizedStringResource("Kärnsömn", table: "Me")
        case .deep: LocalizedStringResource("Djupsömn", table: "Me")
        case .unspecified: LocalizedStringResource("Sömn", table: "Me")
        }
    }

    static func workout(_ kind: WorkoutSummary.Kind) -> LocalizedStringResource {
        switch kind {
        case .walking: LocalizedStringResource("Promenad", table: "Me")
        case .running: LocalizedStringResource("Löpning", table: "Me")
        case .cycling: LocalizedStringResource("Cykling", table: "Me")
        case .swimming: LocalizedStringResource("Simning", table: "Me")
        case .hiking: LocalizedStringResource("Vandring", table: "Me")
        case .strength: LocalizedStringResource("Styrka", table: "Me")
        case .yoga: LocalizedStringResource("Yoga", table: "Me")
        case .dance: LocalizedStringResource("Dans", table: "Me")
        case .other: LocalizedStringResource("Träning", table: "Me")
        }
    }

    static func workoutSymbol(_ kind: WorkoutSummary.Kind) -> String {
        switch kind {
        case .walking: "figure.walk"
        case .running: "figure.run"
        case .cycling: "figure.outdoor.cycle"
        case .swimming: "figure.pool.swim"
        case .hiking: "figure.hiking"
        case .strength: "figure.strengthtraining.traditional"
        case .yoga: "figure.yoga"
        case .dance: "figure.dance"
        case .other: "figure.mixed.cardio"
        }
    }

    static func placeName(_ place: Place?) -> Text {
        if let name = place?.name { return Text(verbatim: name) }
        return Text("Namnlös plats", tableName: "Me")
    }
}

// MARK: Formatting

enum MeFormat {
    static let locale = Locale(identifier: "sv_SE")

    /// "7 h 12 min", "45 min".
    static func duration(_ seconds: TimeInterval) -> String {
        let minutes = Int((seconds / 60).rounded())
        let h = minutes / 60, m = minutes % 60
        if h == 0 { return "\(m) min" }
        if h >= 24 { return "\(h) h" }
        if m == 0 { return "\(h) h" }
        return "\(h) h \(m) min"
    }

    /// "23:41"
    static func time(_ date: Date) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(locale))
    }

    /// "8 412"
    static func integer(_ value: Double) -> String {
        Int(value.rounded()).formatted(.number.locale(locale))
    }

    /// "6,2 km"
    static func kilometres(_ metres: Double) -> String {
        (metres / 1000).formatted(.number.precision(.fractionLength(1)).locale(locale)) + " km"
    }

    /// "03": an hour mark under a chart.
    static func hour(_ date: Date) -> String {
        date.formatted(Date.FormatStyle().hour(.twoDigits(amPM: .omitted)).locale(locale))
    }

    /// "7 dec."
    static func dayMonth(_ date: Date) -> String {
        date.formatted(Date.FormatStyle().day().month(.abbreviated).locale(locale))
    }

    /// "7 dec. 2025"
    static func dayMonthYear(_ date: Date) -> String {
        date.formatted(Date.FormatStyle().day().month(.abbreviated).year().locale(locale))
    }

    /// "M", "T", "O": a weekday under a bar.
    static func weekdayNarrow(_ date: Date) -> String {
        date.formatted(Date.FormatStyle().weekday(.narrow).locale(locale))
    }

    /// "7,5k": thousands on a value axis.
    static func thousands(_ value: Double) -> String {
        (value / 1000).formatted(.number.precision(.fractionLength(0...1)).locale(locale)) + "k"
    }

    /// "mån 7 dec."
    static func shortDay(_ date: Date) -> String {
        date.formatted(Date.FormatStyle().weekday(.abbreviated).day().month(.abbreviated).locale(locale))
    }
}

/// A duration with large numerals and small units: "7 h 12 min".
struct DurationText: View {
    let seconds: TimeInterval
    var style: LugnTextStyle = .voiceHero

    var body: some View {
        let minutes = Int((seconds / 60).rounded())
        let h = minutes / 60, m = minutes % 60
        HStack(alignment: .firstTextBaseline, spacing: 3) {
            if h > 0 {
                Text(verbatim: "\(h)").lugnStyle(style)
                Text(verbatim: "h").lugnStyle(.label).foregroundStyle(LugnColor.ink2)
                    .padding(.trailing, 6)
            }
            if m > 0 || h == 0 {
                Text(verbatim: "\(m)").lugnStyle(style)
                Text(verbatim: "min").lugnStyle(.label).foregroundStyle(LugnColor.ink2)
            }
        }
        .foregroundStyle(LugnColor.ink)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: MeFormat.duration(seconds)))
    }
}

// MARK: Surfaces

/// A solid content card. Glass stays in the toolbar and buttons. Last
/// night's card carries the night sky instead, always dark.
struct MeCard<Content: View>: View {
    var padding: CGFloat = Space.x2
    var sky: SkyPhase?
    /// The light low in the sky card's corner (dawn, for a night).
    var glow: [RGB] = []
    @ViewBuilder var content: Content

    var body: some View {
        let card = VStack(alignment: .leading, spacing: 12) { content }
            .padding(padding)
            // maxHeight lets two cards in a fixed-size row share one height.
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        if let sky {
            let shape = RoundedRectangle(cornerRadius: Radius.tile, style: .continuous)
            card
                .background { SkyCardBackground(phase: sky, pools: glow, glowAt: UnitPoint(x: 0.96, y: 1.3)).clipShape(shape) }
                .overlay { shape.strokeBorder(Color.white.opacity(0.10), lineWidth: 1) }
                .contentShape(shape)
                .environment(\.colorScheme, .dark)
                .environment(\.onSky, true)
        } else {
            card.lugnSurface(Radius.tile)
        }
    }
}

/// Icon, name and (when the card opens a detail) a chevron.
struct MeCardHeader: View {
    let title: Text
    let symbol: String
    let tint: Color
    var opens = true

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: Icon.small, weight: .semibold))
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            title
                .lugnStyle(.rowTitle)
                .foregroundStyle(LugnColor.ink2)
            Spacer(minLength: 0)
            if opens {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(LugnColor.ink3)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// A small value over a small label.
struct MeStat: View {
    let value: String
    let label: Text
    var tint: Color?
    @Environment(\.onSky) private var onSky

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                if let tint {
                    Circle().fill(tint).frame(width: 7, height: 7).accessibilityHidden(true)
                }
                Text(verbatim: value).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
            }
            // ink3 is too faint on a sky's lit lower edge.
            label.lugnStyle(.caption).foregroundStyle(onSky ? LugnColor.ink2 : LugnColor.ink3)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Asks for one permission, in context, with one button.
struct PermissionCard: View {
    let symbol: String
    let tint: Color
    let title: Text
    let message: Text
    let action: Text
    let perform: () -> Void

    var body: some View {
        MeCard {
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(tint)
                    .frame(width: 30)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    title.lugnStyle(.name).foregroundStyle(LugnColor.ink)
                    message.lugnStyle(.label).foregroundStyle(LugnColor.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Button(action: perform) {
                action
                    .font(.body.weight(.semibold))
                    .foregroundStyle(tint)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.glass)
            .controlSize(.large)
        }
    }
}

/// A quiet line for "nothing here, and why".
struct MeNote: View {
    let text: Text

    var body: some View {
        text.lugnStyle(.label)
            .foregroundStyle(LugnColor.ink3)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Opens the app's page in Settings (location, motion).
@MainActor
func openAppSettings() {
    #if canImport(UIKit)
    if let url = URL(string: UIApplication.openSettingsURLString) {
        UIApplication.shared.open(url)
    }
    #endif
}
