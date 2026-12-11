import SwiftUI

/// 4-point spacing scale.
public enum LugnSpacing {
    public static let xxs: CGFloat = 4
    public static let xs: CGFloat = 8
    public static let s: CGFloat = 12
    public static let m: CGFloat = 16
    public static let l: CGFloat = 24
    public static let xl: CGFloat = 32
    public static let xxl: CGFloat = 48

    /// Horizontal screen margin.
    public static let gutter: CGFloat = 16
}

/// Corner radii from the web panel (`--radius`, `--radius-small`).
public enum LugnRadius {
    public static let card: CGFloat = 16
    public static let small: CGFloat = 12
    public static let icon: CGFloat = 10
}

/// Motion. `ease`/`quick` port the web's `--ease`; the rest are the
/// IMPLEMENTATION-BRIEF.md names and values.
public enum LugnMotion {
    public static let ease = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.35)
    public static let quick = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.2)

    public static let tryckNed = Animation.spring(response: 0.16, dampingFraction: 1.0)
    public static let tryckUpp = Animation.spring(response: 0.30, dampingFraction: 0.72)
    public static let sken = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.46)
    public static let rinnerUr = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.50)
    public static let falt = Animation.easeInOut(duration: 1.2)
    public static let faltBack = Animation.easeInOut(duration: 0.8)
    public static let bock = Animation.easeOut(duration: 0.32).delay(0.05)
    public static let blad = Animation.spring(response: 0.42, dampingFraction: 0.90)
    public static let reglage = Animation.spring(response: 0.22, dampingFraction: 0.90)
    public static let siffra = Animation.snappy(duration: 0.25)

    public static let pressScale: CGFloat = 0.965
    public static let holdDelay: Duration = .milliseconds(380)
    public static let waitingAfter: Duration = .milliseconds(260)
    public static let slowAfter: Duration = .milliseconds(2500)
    public static let failAfter: Duration = .seconds(8)
    public static let confirmHapticWindow: Duration = .seconds(5)
    /// `nej`: the offline push-back on a tile.
    public static let nejDuration: Double = 0.42
    /// `lopare`: the waiting runner's loop.
    public static let runnerPeriod: Double = 1.4

    // MARK: Reduce Motion (DESIGN.md section 8)

    /// `sken`, or a 0.2 s cross-fade.
    public static func sken(reduced: Bool) -> Animation { reduced ? .easeInOut(duration: 0.2) : sken }
    /// `rinnerUr`, or a 0.2 s cross-fade.
    public static func rinnerUr(reduced: Bool) -> Animation { reduced ? .easeInOut(duration: 0.2) : rinnerUr }
    /// `falt`, or 0.3 s.
    public static func falt(reduced: Bool) -> Animation { reduced ? .easeInOut(duration: 0.3) : falt }
    public static func faltBack(reduced: Bool) -> Animation { reduced ? .easeInOut(duration: 0.3) : faltBack }
    /// `tryckUpp`, critically damped under Reduce Motion.
    public static func tryckUpp(reduced: Bool) -> Animation { reduced ? .spring(response: 0.30, dampingFraction: 1) : tryckUpp }
    /// `blad`, or a fade.
    public static func blad(reduced: Bool) -> Animation { reduced ? .easeInOut(duration: 0.25) : blad }
}

/// Shape and space from IMPLEMENTATION-BRIEF.md. `LugnSpacing`/`LugnRadius`
/// hold the foundation's current values until the design pass moves over.
public enum LugnMetric {
    public static let gutter: CGFloat = 20
    public static let tileGap: CGFloat = 10
    public static let cardGap: CGFloat = 12
    public static let sectionAbove: CGFloat = 26
    public static let sectionBelow: CGFloat = 10

    public static let rSheet: CGFloat = 38
    public static let rFader: CGFloat = 30
    public static let rCard: CGFloat = 26
    public static let rTile: CGFloat = 22
    public static let rNotice: CGFloat = 20
    public static let rLampRow: CGFloat = 18
    public static let rEvent: CGFloat = 16

    public static let tileMinHeight: CGFloat = 96
    public static let tilePadding = EdgeInsets(top: 14, leading: 16, bottom: 13, trailing: 14)
    public static let pictogramCircle: CGFloat = 38
    public static let buttonHeight: CGFloat = 54
    public static let faderHeight: CGFloat = 292
    public static let faderWidth: CGFloat = 138
    public static let faderNarrow: CGFloat = 78
    public static let lampRowHeight: CGFloat = 58
    public static let volumeHeight: CGFloat = 56
    public static let hairline: CGFloat = 1
}

/// Minimum touch target.
public enum LugnTarget {
    public static let minimum: CGFloat = 44
}
