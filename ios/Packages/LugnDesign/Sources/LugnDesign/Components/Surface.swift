import SwiftUI

// One surface, one chip, one section label, one "Nu". Content sits on calm
// dark surfaces under the sky; their hairline is lit from above, as if by
// it. Nothing here animates on its own.

// MARK: Surface

/// The hairline every surface shares: lit from above in the dark (the sky
/// catches its top edge), a plain line in the light.
public struct SurfaceEdge: ShapeStyle {
    public init() {}

    public func resolve(in environment: EnvironmentValues) -> some ShapeStyle {
        let palette = LugnPalette.for(environment.colorScheme)
        let increased = environment.colorSchemeContrast == .increased
        if environment.colorScheme == .dark {
            return LinearGradient(
                colors: [Color.white.opacity(increased ? 0.24 : 0.13), Color.white.opacity(increased ? 0.14 : 0.04)],
                startPoint: .top,
                endPoint: .bottom
            )
        }
        let line = palette.lineBase.color(opacity: increased ? palette.lineStrongAlpha : palette.lineAlpha)
        return LinearGradient(colors: [line, line], startPoint: .top, endPoint: .bottom)
    }
}

extension ShapeStyle where Self == SurfaceEdge {
    /// The shared surface hairline.
    public static var surfaceEdge: SurfaceEdge { SurfaceEdge() }
}

/// A content surface: `raised` (or another fill), the lit hairline, one of
/// the scale's radii.
public struct LugnSurface<Fill: ShapeStyle>: ViewModifier {
    let radius: CGFloat
    let fill: Fill

    public func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .background(fill, in: shape)
            .overlay { shape.strokeBorder(.surfaceEdge, lineWidth: 1) }
            .contentShape(shape)
    }
}

extension View {
    /// The one content surface. `radius` is from `Radius`: `row` for a
    /// one-row tile or bar, `tile` for a tall tile, `hero` for a card on a sky.
    public func lugnSurface(_ radius: CGFloat = Radius.row) -> some View {
        modifier(LugnSurface(radius: radius, fill: LugnColor.raised))
    }

    /// The surface with another fill (a lit tile, a selected chip).
    public func lugnSurface<Fill: ShapeStyle>(_ radius: CGFloat, fill: Fill) -> some View {
        modifier(LugnSurface(radius: radius, fill: fill))
    }
}

// MARK: Chip

/// The one chip: a capsule on the surface, or, chosen, a wash of its light
/// ringed in it. Mode chips on Hem, the rear's modes on a lamp page.
public struct ChipBackground: ViewModifier {
    let chosen: Bool
    let tint: RGB

    @Environment(\.colorScheme) private var scheme

    public func body(content: Content) -> some View {
        content
            .background(chosen ? AnyShapeStyle(tint.color(opacity: scheme == .dark ? 0.20 : 0.16)) : AnyShapeStyle(LugnColor.raised), in: .capsule)
            .overlay {
                if chosen {
                    Capsule().strokeBorder(tint.color(opacity: 0.62), lineWidth: 1.5)
                } else {
                    Capsule().strokeBorder(.surfaceEdge, lineWidth: 1)
                }
            }
            .contentShape(.capsule)
    }
}

extension View {
    /// The shared chip: plain, or chosen in `tint`.
    public func lugnChip(chosen: Bool, tint: RGB) -> some View {
        modifier(ChipBackground(chosen: chosen, tint: tint))
    }
}

// MARK: Section label

/// The quiet label over a small group (Fler lägen): smaller than a
/// `SectionTitle`, never in capitals.
public struct SectionLabel: View {
    private let title: Text
    private let onSky: Bool

    /// - Parameter onSky: on the sky, it takes the field's second ink.
    public init(_ title: Text, onSky: Bool = false) {
        self.title = title
        self.onSky = onSky
    }

    public var body: some View {
        title
            .lugnStyle(.status.weight(.medium))
            .foregroundStyle(onSky ? LugnColor.inkField2 : LugnColor.ink2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: Now

/// "Nu": what is in effect, wherever a list offers the alternatives (the
/// scenes in "Spara i ett läge…"). A dot of its light and the word.
public struct NowBadge: View {
    private let label: Text
    private let tint: RGB

    public init(_ label: Text, tint: RGB) {
        self.label = label
        self.tint = tint
    }

    public var body: some View {
        HStack(spacing: 5) {
            Circle().fill(tint.color).frame(width: 6, height: 6)
            label.lugnStyle(.unit.weight(.semibold))
        }
        .foregroundStyle(LugnColor.ink)
        .padding(.horizontal, 8)
        .frame(minHeight: 22)
        .background(LugnColor.raised2, in: .capsule)
        .overlay { Capsule().strokeBorder(.surfaceEdge, lineWidth: 1) }
        .accessibilityElement(children: .combine)
    }
}
