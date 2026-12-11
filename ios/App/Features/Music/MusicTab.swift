import LugnDesign
import LugnKit
import SwiftUI

/// Musik: the full player for the room's player (or a switch between
/// players): cover, seek, transport, volume with Auto or Manuellt, and
/// Spotify's queue, lists and recent tracks when the player has Spotify.
struct MusicTab: View {
    @Environment(RoomStore.self) private var store

    var body: some View {
        if let target = store.snapshot?.music.primary {
            MusicPlayer(initial: target.id)
        } else {
            ContentUnavailableView {
                Label { Text("Ingen spelare") } icon: { Image(systemName: "hifispeaker") }
            } description: {
                Text("Servern rapporterar ingen musikspelare.")
            }
        }
    }
}
