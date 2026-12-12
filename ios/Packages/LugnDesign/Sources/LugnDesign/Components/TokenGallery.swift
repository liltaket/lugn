import SwiftUI

/// Every colour token and the voice font, for previews and the debug screen.
public struct TokenGallery: View {
    public init() {}

    private let swatches: [(String, Color)] = [
        ("page", LugnColor.page), ("raised", LugnColor.raised), ("raised2", LugnColor.raised2),
        ("raised3", LugnColor.raised3), ("ink", LugnColor.ink), ("ink2", LugnColor.ink2),
        ("ink3", LugnColor.ink3), ("inkField2", LugnColor.inkField2), ("mint", LugnColor.mint),
        ("mintInk", LugnColor.mintInk), ("warn", LugnColor.warn), ("bad", LugnColor.bad),
        ("line", LugnColor.line), ("lineStrong", LugnColor.lineStrong),
    ]

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text(verbatim: "Mysljus i sovrummet.")
                    .lugnStyle(.voiceHero)
                    .foregroundStyle(LugnColor.ink)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 10)], spacing: 10) {
                    ForEach(swatches, id: \.0) { name, colour in
                        VStack(alignment: .leading, spacing: 6) {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(colour)
                                .frame(height: 44)
                                .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(LugnColor.line) }
                            Text(verbatim: name)
                                .lugnStyle(.caption)
                                .foregroundStyle(LugnColor.ink2)
                        }
                    }
                }
            }
            .padding(LugnMetric.gutter)
        }
        .background(LugnColor.page)
    }
}

#Preview("Mörkt") {
    TokenGallery().preferredColorScheme(.dark)
}

#Preview("Ljust") {
    TokenGallery().preferredColorScheme(.light)
}
