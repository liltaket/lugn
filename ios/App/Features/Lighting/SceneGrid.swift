import LugnDesign
import LugnKit
import SwiftUI

/// Scene tiles in two columns (one column from accessibility1); an odd last
/// tile takes the whole row. Tap sends,
/// hold opens the hold sheet. Offline taps are refused, never queued.
struct SceneGrid: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicType
    let scenes: [SceneView]
    let lights: [LightView]
    /// One-row tiles: every scene on one screen (Hem).
    var compact = false
    var namespace: Namespace.ID?
    let onHold: (SceneView) -> Void

    @State private var refusals: [SceneID: Int] = [:]

    var body: some View {
        // An odd count gives the last scene the whole row (`TileGrid`), so
        // no tile sits alone beside a hole.
        TileGrid(columns: dynamicType.isAccessibilitySize ? 1 : 2, spacing: Space.x1) {
            ForEach(scenes) { scene in tile(scene) }
        }
        // Confirmation is felt only for this phone's own tap, within 5 s,
        // while the app is in front. Automatic changes are silent.
        .sensoryFeedback(trigger: store.pending(.scene)?.phase) { _, phase in
            guard scenePhase == .active, let pending = store.pending(.scene) else { return nil }
            switch phase {
            case .confirmed?:
                let age = Date().timeIntervalSince(pending.issuedAt)
                return age < 5 ? HapticEvent.confirmed.feedback : nil
            case .failed(.superseded)?: return nil
            case .failed?: return HapticEvent.failed.feedback
            default: return nil
            }
        }
    }

    private func tile(_ scene: SceneView) -> some View {
        SceneTile(
            name: scene.name,
            initial: RoomLook.pictogram(scene) == nil && !scene.allOff ? String(scene.name.prefix(1)) : nil,
            look: RoomLook.look(scene, lights: lights),
            isAllOff: scene.allOff,
            phase: SceneGrid.phase(of: scene.id, store: store),
            refusals: refusals[scene.id, default: 0],
            compact: compact,
            accessibilityState: Copy.tilePhase(SceneGrid.phase(of: scene.id, store: store), allOff: scene.allOff),
            adjustLabel: Text("Justera"),
            onTap: { tap(scene) },
            onHold: { onHold(scene) }
        )
        .modifier(TransitionSource(id: scene.id, namespace: namespace, radius: compact ? Radius.row : Radius.tile))
    }

    private func tap(_ scene: SceneView) {
        if case .offline = store.connection {
            refusals[scene.id, default: 0] += 1
            AccessibilityNotification.Announcement(Copy.offlineAnnouncement).post()
            return
        }
        store.send(.activateScene(scene.id))
    }

    /// The tile phase for a scene: the command in flight wins; else the
    /// room's current scene is confirmed (or an outline when offline).
    @MainActor
    static func phase(of id: SceneID, store: RoomStore) -> TilePhase {
        if let pending = store.pending(.scene), case let .activateScene(target) = pending.command {
            if target == id {
                switch pending.phase {
                case .sending: return .sending
                case .waiting: return .waiting
                case .slow: return .slow
                case .confirmed: return .confirmed
                case .failed(.superseded): return .idle
                case .failed: return .failed
                }
            }
            // The last tap wins: every other tile clears at once.
            if !pending.phase.isTerminal { return .idle }
        }
        guard let room = store.snapshot, room.lighting.currentSceneId == id else { return .idle }
        switch store.connection {
        case .offline, .stale: return .stale
        case .connecting, .live: return room.lighting.isConverged ? .confirmed : .waiting
        }
    }
}

/// The tile the hold sheet zooms out of.
struct TransitionSource: ViewModifier {
    let id: SceneID
    let namespace: Namespace.ID?
    let radius: CGFloat

    func body(content: Content) -> some View {
        if let namespace {
            content.matchedTransitionSource(id: id, in: namespace) { $0.clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous)) }
        } else {
            content
        }
    }
}
