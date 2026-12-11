import LugnDesign
import SwiftUI

// Jag's charts, drawn with Canvas. Each is drawn once per value and never
// animates. Swift Charts is deliberately not linked: loading it cost about
// a second before `main` on every cold start, for views most launches
// never open.

/// The plot area inside a chart: room for value labels on the left and
/// time labels underneath, with the grid lines and labels drawn.
struct Plot {
    static let font = Font.system(size: 11, weight: .regular).monospacedDigit()
    /// Width kept for the value labels.
    static let gutter: CGFloat = 30

    let rect: CGRect
    let low: Double
    let high: Double

    /// - Parameters:
    ///   - ticks: values that get a grid line and a label.
    ///   - minimumSpan: the least range the plot covers, so flat data is not stretched.
    init(_ context: inout GraphicsContext, size: CGSize, low: Double, high: Double, ticks: [Double], gutter: CGFloat = Plot.gutter, minimumSpan: Double = 1, label: (Double) -> String) {
        self.low = low
        self.high = max(high, low + minimumSpan)
        rect = CGRect(x: gutter, y: 6, width: max(size.width - gutter, 1), height: max(size.height - 26, 1))
        for tick in ticks {
            let y = self.y(tick)
            var line = Path()
            line.move(to: CGPoint(x: rect.minX, y: y))
            line.addLine(to: CGPoint(x: rect.maxX, y: y))
            context.stroke(line, with: .color(LugnColor.line), lineWidth: 1)
            context.draw(Text(verbatim: label(tick)).font(Plot.font).foregroundStyle(LugnColor.ink3), at: CGPoint(x: rect.minX - 6, y: y), anchor: .trailing)
        }
    }

    func y(_ value: Double) -> CGFloat {
        rect.maxY - CGFloat((value - low) / (high - low)) * rect.height
    }

    /// A label under the plot, centred on `x` and kept inside it.
    func label(_ context: inout GraphicsContext, _ text: String, x: CGFloat, grid: Bool = false) {
        if grid {
            var line = Path()
            line.move(to: CGPoint(x: x, y: rect.minY))
            line.addLine(to: CGPoint(x: x, y: rect.maxY))
            context.stroke(line, with: .color(LugnColor.line), lineWidth: 1)
        }
        let resolved = context.resolve(Text(verbatim: text).font(Plot.font).foregroundStyle(LugnColor.ink3))
        let width = resolved.measure(in: CGSize(width: 200, height: 40)).width
        let clamped = min(max(x, rect.minX + width / 2), rect.maxX - width / 2)
        context.draw(resolved, at: CGPoint(x: clamped, y: rect.maxY + 12), anchor: .center)
    }

    /// About `count` round values covering `low...high`.
    static func ticks(_ low: Double, _ high: Double, count: Int = 3) -> [Double] {
        let span = max(high - low, 1e-9)
        let raw = span / Double(max(count, 1))
        let magnitude = pow(10, floor(log10(raw)))
        let step = [1, 2, 5, 10].map { $0 * magnitude }.first { $0 >= raw } ?? raw
        var ticks: [Double] = []
        var tick = (low / step).rounded(.up) * step
        while tick <= high + step * 0.001 {
            ticks.append(tick)
            tick += step
        }
        return ticks
    }
}

// MARK: Bars

/// One bar per slot: a stack of coloured parts (one part for a plain bar).
struct BarChart: View {
    struct Bar: Identifiable {
        let id: Int
        /// Bottom to top.
        var parts: [(value: Double, colour: Color)]
        /// Under the bar, when this slot is labelled.
        var label: String?
        var dimmed = false

        var total: Double { parts.reduce(0) { $0 + $1.value } }
    }

    let bars: [Bar]
    let ticks: [Double]
    /// How wide a bar is in its slot, 0–1.
    var ratio: CGFloat = 0.62
    /// A dashed line across the plot (an average).
    var rule: Double?
    var tickLabel: (Double) -> String
    /// Called with the bar's id while a finger is on the chart.
    var onSelect: ((Int) -> Void)?

    var body: some View {
        Canvas { context, size in
            let top = max(ticks.max() ?? 0, bars.map(\.total).max() ?? 0, rule ?? 0)
            let plot = Plot(&context, size: size, low: 0, high: top, ticks: ticks, label: tickLabel)
            guard !bars.isEmpty else { return }
            let slot = plot.rect.width / CGFloat(bars.count)
            let width = max(slot * ratio, 2)
            for (index, bar) in bars.enumerated() {
                let x = plot.rect.minX + slot * (CGFloat(index) + 0.5)
                var base = 0.0
                var column = Path()
                let full = CGRect(x: x - width / 2, y: plot.y(bar.total), width: width, height: plot.rect.maxY - plot.y(bar.total))
                column.addRoundedRect(in: full, cornerSize: CGSize(width: min(width / 2, 5), height: min(width / 2, 5)))
                // Parts are clipped to the bar's rounded outline.
                var clipped = context
                clipped.clip(to: column)
                clipped.opacity = bar.dimmed ? 0.45 : 1
                for part in bar.parts where part.value > 0 {
                    let y0 = plot.y(base), y1 = plot.y(base + part.value)
                    clipped.fill(Path(CGRect(x: x - width / 2, y: y1, width: width, height: y0 - y1)), with: .color(part.colour))
                    base += part.value
                }
                if let label = bar.label { plot.label(&context, label, x: x) }
            }
            if let rule {
                var line = Path()
                line.move(to: CGPoint(x: plot.rect.minX, y: plot.y(rule)))
                line.addLine(to: CGPoint(x: plot.rect.maxX, y: plot.y(rule)))
                context.stroke(line, with: .color(LugnColor.ink3), style: StrokeStyle(lineWidth: 1, dash: [3, 4]))
            }
        }
        .contentShape(.rect)
        .gesture(select, isEnabled: onSelect != nil)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .accessibilityElement()
    }

    @State private var width: CGFloat = 0

    /// A tap, or a finger moved along the bars.
    private var select: some Gesture {
        SpatialTapGesture(coordinateSpace: .local)
            .onEnded { pick($0.location.x) }
            .simultaneously(with: DragGesture(minimumDistance: 12, coordinateSpace: .local).onChanged { pick($0.location.x) })
    }

    private func pick(_ x: CGFloat) {
        guard let onSelect, !bars.isEmpty, width > Plot.gutter else { return }
        let slot = (width - Plot.gutter) / CGFloat(bars.count)
        let index = min(max(Int((x - Plot.gutter) / slot), 0), bars.count - 1)
        onSelect(bars[index].id)
    }
}

// MARK: Lanes

/// Blocks in lanes along a time axis: the night's stages.
struct LaneChart: View {
    struct Block {
        var start: Date
        var end: Date
        var lane: Int
        var colour: Color
    }

    let blocks: [Block]
    let lanes: Int
    /// Hour marks under the plot.
    let marks: [Date]

    var body: some View {
        Canvas { context, size in
            guard let first = blocks.map(\.start).min(), let last = blocks.map(\.end).max(), last > first else { return }
            let plot = Plot(&context, size: size, low: 0, high: 1, ticks: [], gutter: 0) { _ in "" }
            let span = last.timeIntervalSince(first)
            func x(_ date: Date) -> CGFloat { plot.rect.minX + CGFloat(date.timeIntervalSince(first) / span) * plot.rect.width }
            for mark in marks where mark >= first && mark <= last {
                plot.label(&context, MeFormat.hour(mark), x: x(mark), grid: true)
            }
            let gap: CGFloat = 4
            let height = (plot.rect.height - gap * CGFloat(lanes - 1)) / CGFloat(lanes)
            for block in blocks {
                let rect = CGRect(x: x(block.start), y: plot.rect.minY + CGFloat(block.lane) * (height + gap), width: max(x(block.end) - x(block.start), 2), height: height)
                context.fill(Path(roundedRect: rect, cornerRadius: min(4, rect.width / 2)), with: .color(block.colour))
            }
        }
        .accessibilityElement()
    }
}

// MARK: Ranges

/// A low–high capsule per hour of the day: today's heart rate.
struct RangeChart: View {
    struct Span {
        /// Hours since midnight.
        var hour: Double
        var low: Double
        var high: Double
    }

    let spans: [Span]
    let colour: Color

    var body: some View {
        Canvas { context, size in
            guard let low = spans.map(\.low).min(), let high = spans.map(\.high).max() else { return }
            let pad = max((high - low) * 0.12, 4)
            let ticks = Plot.ticks(low - pad, high + pad)
            let plot = Plot(&context, size: size, low: low - pad, high: high + pad, ticks: ticks) { MeFormat.integer($0) }
            let slot = plot.rect.width / 24
            for hour in [0, 6, 12, 18] {
                plot.label(&context, String(format: "%02d", hour), x: plot.rect.minX + slot * CGFloat(hour), grid: true)
            }
            let width = max(slot * 0.45, 3)
            for span in spans {
                let x = plot.rect.minX + slot * (CGFloat(span.hour) + 0.5)
                let y0 = plot.y(span.high), y1 = plot.y(span.low)
                let rect = CGRect(x: x - width / 2, y: y0, width: width, height: max(y1 - y0, width))
                context.fill(Path(roundedRect: rect, cornerRadius: width / 2), with: .color(colour))
            }
        }
        .accessibilityElement()
    }
}

// MARK: Trend

/// A value per day as a line, its mean dashed, the latest marked.
struct TrendChart: View {
    let values: [(day: Date, value: Double)]
    /// Days that get a grid line and a date.
    let marks: [Date]
    let colour: Color
    /// Least room above and below the line, in the values' units.
    var minimumPad: Double = 1
    /// Width kept for the value labels.
    var gutter: CGFloat = Plot.gutter
    var label: (Double) -> String = { MeFormat.integer($0) }

    var body: some View {
        Canvas { context, size in
            guard let first = values.first?.day, let last = values.last?.day, let low = values.map(\.value).min(), let high = values.map(\.value).max() else { return }
            let pad = max((high - low) * 0.15, minimumPad)
            let plot = Plot(&context, size: size, low: low - pad, high: high + pad, ticks: Plot.ticks(low - pad, high + pad), gutter: gutter, minimumSpan: minimumPad * 2, label: label)
            let span = max(last.timeIntervalSince(first), 1)
            // The latest point keeps clear of the right edge.
            func x(_ day: Date) -> CGFloat { plot.rect.minX + 4 + CGFloat(day.timeIntervalSince(first) / span) * (plot.rect.width - 10) }
            for mark in marks where mark >= first && mark <= last {
                plot.label(&context, MeFormat.dayMonth(mark), x: x(mark), grid: true)
            }
            let mean = values.map(\.value).reduce(0, +) / Double(values.count)
            var rule = Path()
            rule.move(to: CGPoint(x: plot.rect.minX, y: plot.y(mean)))
            rule.addLine(to: CGPoint(x: plot.rect.maxX, y: plot.y(mean)))
            context.stroke(rule, with: .color(LugnColor.ink3), style: StrokeStyle(lineWidth: 1, dash: [3, 4]))
            let points = values.map { CGPoint(x: x($0.day), y: plot.y($0.value)) }
            context.stroke(TrendChart.smooth(points), with: .color(colour), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            if let end = points.last {
                context.fill(Path(ellipseIn: CGRect(x: end.x - 4, y: end.y - 4, width: 8, height: 8)), with: .color(colour))
            }
        }
        .accessibilityElement()
    }

    /// A curve through the points that never overshoots between them.
    static func smooth(_ points: [CGPoint]) -> Path {
        var path = Path()
        guard let first = points.first else { return path }
        path.move(to: first)
        for (a, b) in zip(points, points.dropFirst()) {
            let dx = (b.x - a.x) / 2
            path.addCurve(to: b, control1: CGPoint(x: a.x + dx, y: a.y), control2: CGPoint(x: b.x - dx, y: b.y))
        }
        return path
    }
}
