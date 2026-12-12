import SwiftUI

/// Tiles in equal columns, row by row. When the last row is short, its tiles
/// share the whole row, so a grid never ends in a lone tile beside a hole.
public struct TileGrid: Layout {
    public var columns: Int
    public var spacing: CGFloat

    public init(columns: Int, spacing: CGFloat) {
        self.columns = max(columns, 1)
        self.spacing = spacing
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 0
        let heights = rows(subviews.count).map { row in
            row.map { subviews[$0].sizeThatFits(.init(width: cellWidth(width, count: row.count), height: nil)).height }.max() ?? 0
        }
        let height = heights.reduce(0, +) + spacing * CGFloat(max(heights.count - 1, 0))
        return CGSize(width: width, height: height)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(subviews.count) {
            let width = cellWidth(bounds.width, count: row.count)
            let height = row.map { subviews[$0].sizeThatFits(.init(width: width, height: nil)).height }.max() ?? 0
            for (column, index) in row.enumerated() {
                let x = bounds.minX + CGFloat(column) * (width + spacing)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: .init(width: width, height: height))
            }
            y += height + spacing
        }
    }

    private func rows(_ count: Int) -> [[Int]] {
        stride(from: 0, to: count, by: columns).map { Array($0 ..< min($0 + columns, count)) }
    }

    private func cellWidth(_ width: CGFloat, count: Int) -> CGFloat {
        (width - spacing * CGFloat(count - 1)) / CGFloat(count)
    }
}
