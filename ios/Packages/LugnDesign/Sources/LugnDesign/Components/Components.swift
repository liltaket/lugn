import SwiftUI

// Base components. Content surfaces are solid (`raised`); Liquid Glass is for
// system chrome only (tab bar, navigation bar), which SwiftUI provides.
// Components take `Text`, never string literals: all copy lives in the app's
// String Catalog.

/// A solid content surface.
public struct LugnCard<Content: View>: View {
    private let padding: CGFloat
    private let content: Content

    public init(padding: CGFloat = LugnSpacing.m, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    public var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LugnColor.raised, in: .rect(cornerRadius: LugnRadius.card))
            .overlay {
                RoundedRectangle(cornerRadius: LugnRadius.card)
                    .strokeBorder(LugnColor.line, lineWidth: 1)
            }
    }
}

/// A serif section heading with an optional trailing accessory.
public struct LugnSectionHeader<Accessory: View>: View {
    private let title: Text
    private let accessory: Accessory

    public init(_ title: Text, @ViewBuilder accessory: () -> Accessory) {
        self.title = title
        self.accessory = accessory()
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline) {
            title
                .font(LugnFont.heading)
                .foregroundStyle(LugnColor.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: LugnSpacing.xs)
            accessory
        }
    }
}

extension LugnSectionHeader where Accessory == EmptyView {
    public init(_ title: Text) {
        self.init(title) { EmptyView() }
    }
}

/// A small capsule with an optional status dot.
public struct LugnStatusPill: View {
    private let label: Text
    private let tone: LugnTone
    private let showsDot: Bool

    public init(_ label: Text, tone: LugnTone = .neutral, showsDot: Bool = true) {
        self.label = label
        self.tone = tone
        self.showsDot = showsDot
    }

    public var body: some View {
        HStack(spacing: LugnSpacing.xxs + 2) {
            if showsDot {
                Circle()
                    .fill(tone.color)
                    .frame(width: 7, height: 7)
                    .accessibilityHidden(true)
            }
            label
                .font(LugnFont.caption.weight(.medium))
                .foregroundStyle(tone == .neutral ? LugnColor.inkMuted : tone.color)
                .lineLimit(1)
        }
        .padding(.horizontal, LugnSpacing.s - 2)
        .padding(.vertical, LugnSpacing.xxs + 1)
        .background(LugnColor.raisedStrong, in: .capsule)
        .overlay { Capsule().strokeBorder(LugnColor.line, lineWidth: 1) }
        .accessibilityElement(children: .combine)
    }
}

/// An eyebrow label above a large value, e.g. "CO₂ / 812 ppm".
public struct LugnReading: View {
    private let label: Text
    private let value: Text
    private let unit: Text?
    private let tone: LugnTone
    private let isStale: Bool
    private let staleLabel: Text?

    public init(label: Text, value: Text, unit: Text? = nil, tone: LugnTone = .neutral, isStale: Bool = false, staleLabel: Text? = nil) {
        self.label = label
        self.value = value
        self.unit = unit
        self.tone = tone
        self.isStale = isStale
        self.staleLabel = staleLabel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: LugnSpacing.xxs) {
            label
                .font(LugnFont.eyebrow)
                .foregroundStyle(LugnColor.inkSubtle)
            HStack(alignment: .firstTextBaseline, spacing: LugnSpacing.xxs) {
                value
                    .font(LugnFont.metric)
                    .foregroundStyle(tone == .neutral ? LugnColor.ink : tone.color)
                if let unit {
                    unit
                        .font(LugnFont.caption)
                        .foregroundStyle(LugnColor.inkMuted)
                }
            }
            .opacity(isStale ? 0.45 : 1)
            if isStale, let staleLabel {
                staleLabel
                    .font(LugnFont.caption)
                    .foregroundStyle(LugnColor.warn)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// A tinted rounded square holding an SF Symbol (web settings-row icon).
public struct LugnIconBadge: View {
    private let systemName: String
    private let hue: Color

    public init(systemName: String, hue: Color = LugnColor.Hue.mint) {
        self.systemName = systemName
        self.hue = hue
    }

    public var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(hue)
            .frame(width: 34, height: 34)
            .background(hue.opacity(0.16), in: .rect(cornerRadius: LugnRadius.icon))
            .accessibilityHidden(true)
    }
}

/// A full-width selectable tile (scenes, presets). Selected = mint outline.
public struct LugnTileButtonStyle: ButtonStyle {
    private let isSelected: Bool

    public init(isSelected: Bool) {
        self.isSelected = isSelected
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(maxWidth: .infinity, minHeight: LugnTarget.minimum * 2)
            .padding(LugnSpacing.s)
            .background(
                configuration.isPressed || isSelected ? LugnColor.raisedStrong : LugnColor.raised,
                in: .rect(cornerRadius: LugnRadius.card)
            )
            .overlay {
                RoundedRectangle(cornerRadius: LugnRadius.card)
                    .strokeBorder(isSelected ? LugnColor.accent : LugnColor.line, lineWidth: isSelected ? 1.5 : 1)
            }
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(LugnMotion.quick, value: configuration.isPressed)
    }
}

/// What a screen stands on.
public enum Backdrop: Equatable, Sendable {
    /// The room's sky (`roomSky`): the time of day and the room's light.
    case room
    /// The room's sky with less of the room's light (Enheter).
    case calmRoom
    /// A sky of its own: a lamp's, or the night for sleep.
    case sky(SkyState)
    /// The page alone.
    case plain
}

/// Screen background: a sky at the top fading into `page`.
///
/// iOS 26's tab view paints an opaque layer that `containerBackground`
/// cannot clear, so each tab root draws its sky itself. Tabs stay alive;
/// a sky only redraws while a change cross-fades on screen.
public struct LugnBackground: ViewModifier {
    @Environment(\.roomSky) private var roomSky
    let backdrop: Backdrop

    public init(_ backdrop: Backdrop = .room) { self.backdrop = backdrop }

    private var state: SkyState? {
        switch backdrop {
        case .room: roomSky
        case .calmRoom: roomSky?.with(lightShare: SkyState.calm)
        case let .sky(state): state
        case .plain: nil
        }
    }

    public func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background {
                if let state {
                    Sky(state: state)
                } else {
                    LugnColor.page.ignoresSafeArea()
                }
            }
    }
}

extension View {
    public func lugnBackground(_ backdrop: Backdrop = .room) -> some View { modifier(LugnBackground(backdrop)) }

    /// A sky behind the top of a page in a sheet, fading into the sheet's
    /// own background (a lamp's page from Hem).
    public func skyHeader(_ state: SkyState) -> some View {
        background(alignment: .top) { Sky(state: state, floor: .clear) }
    }
}
