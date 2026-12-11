import SwiftUI

/// Scene pictograms. v2 direction: SF Symbols in one weight and rendering
/// mode everywhere, so scene icons sit in the same family as every other
/// glyph (DESIGN-NOTES.md). Same meanings as the Hub's vocabulary.
public enum Pictogram: String, Sendable, CaseIterable {
    case power, moon, sun, film, deskLamp, discoBall
    /// Dynamisk (follows what happens in the room), the music scene and
    /// the sleep scene: named by id on the Hubs, so by id here too.
    case sparkles, music, sleep

    public var symbol: String {
        switch self {
        case .power: "power"
        case .moon: "moon"
        case .sun: "sun.max"
        case .film: "play.tv"
        case .deskLamp: "lamp.desk"
        case .discoBall: "party.popper"
        case .sparkles: "sparkles"
        case .music: "music.note"
        case .sleep: "bed.double"
        }
    }
}
