import LugnDesign
import LugnKit
import LugnSelf
import SwiftUI

/// Hem · Ljus · Musik · Rutiner, as in the approved mobile design: a header
/// (the tab's name, Enheter and Inställningar), the tab's page, the mini
/// player and the tab bar, both always in reach. The app is always dark.
/// Every sheet is presented here, from one item, so a pairing link can
/// replace whatever is open: SwiftUI drops a presentation asked for while
/// another sheet is up.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(RoomStore.self) private var store
    @State private var selection: MainTab = .home
    @State private var sheet: RootSheet?
    @Namespace private var sceneTiles
    @State private var topInset: CGFloat = 0
    @State private var skyPhase = SkyClock.phase(at: Date())
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let _ = LaunchMetrics.markSceneStart()
        let welcome = model.needsPairing && store.snapshot == nil
        MainShell(selection: $selection)
            .environment(\.roomCovered, presented.wrappedValue != nil)
            .environment(\.skyPhase, skyPhase)
            .environment(\.roomSky, SkyState(phase: skyPhase, light: welcome ? RoomLook.welcome : RoomLook.field(store), tall: welcome))
            // The sky (lamp pages, wake) changes six times a day: sleep until
            // the next change, and look again on coming to the front.
            .task(id: scenePhase) {
                while !Task.isCancelled {
                    let now = Date()
                    skyPhase = SkyClock.phase(at: now)
                    let wait = max(60, SkyPhase.nextChange(after: now).timeIntervalSince(now) + 1)
                    try? await Task.sleep(for: .seconds(wait))
                }
            }
            .environment(\.openDevice, OpenDeviceAction { sheet = .device($0) })
            .environment(\.openSettings, OpenSettingsAction { sheet = .settings })
            .environment(\.openSheet, OpenSheetAction { sheet = $0 })
            .environment(\.openTab, OpenTabAction { selection = $0 })
            .environment(\.sceneTiles, sceneTiles)
            .environment(\.windowTopInset, topInset)
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { topInset = $0 }
            .sheet(item: presented) { sheet in
                content(sheet)
                    .environment(\.openTab, OpenTabAction { tab in
                        self.sheet = nil
                        selection = tab
                    })
            }
            // Pairing links can arrive anywhere: the system camera, Safari or a tap.
            .onOpenURL { url in
                sheet = RootSheet.keptForLink(sheet)
                model.handle(url: url)
            }
            .alert(Text("Kan inte para ihop"), isPresented: rejectedLinkShown, presenting: model.rejectedLink) { _ in
                Button { model.rejectedLink = nil } label: { Text("OK") }
            } message: { problem in
                Copy.linkProblem(problem)
            }
            .preferredColorScheme(.dark)
    }

    @ViewBuilder
    private func content(_ sheet: RootSheet) -> some View {
        switch sheet {
        case let .device(route):
            DeviceSheet(route: route)
        case let .scene(scene):
            HoldSheet(scene: scene)
                .navigationTransition(.zoom(sourceID: scene.id, in: sceneTiles))
        case .sceneChooser:
            SceneChooserSheet()
        case .devices:
            DevicesSheet()
        case .me:
            MeScreen()
        case .settings:
            SettingsSheet()
        case .pairing:
            PairingSheet()
        case .privacy:
            let runtime = SelfRuntime.bootstrap()
            MePrivacyView()
                .environment(runtime.store)
                .environment(runtime.places)
                .environment(\.visitMonitor, runtime.visits)
        case let .offer(offer):
            PairingConfirmSheet(offer: offer)
        }
    }

    /// The open sheet, or a pairing offer in its place. Inställningar and
    /// the pairing page confirm offers on top of themselves instead.
    private var presented: Binding<RootSheet?> {
        Binding(
            get: { RootSheet.shown(sheet, offer: model.pendingOffer) },
            set: { next in
                guard next == nil else { return }
                if model.pendingOffer != nil, sheet?.confirmsOffers != true {
                    model.cancelPairing()
                } else {
                    sheet = nil
                }
            }
        )
    }

    private var rejectedLinkShown: Binding<Bool> {
        Binding(get: { model.rejectedLink != nil }, set: { if !$0 { model.rejectedLink = nil } })
    }
}

/// Everything the tabs present, as one sheet at a time.
enum RootSheet: Identifiable {
    case device(DeviceRoute)
    /// A scene held in Ljus: its lamps' values in that scene.
    case scene(SceneView)
    /// Hem's scene name: every scene, one tap to choose.
    case sceneChooser
    /// Enheter: every device the room view exposes, with its settings.
    case devices
    /// Jag: sleep, activity, heart and places from the phone.
    case me
    case settings
    /// Scan, paste or type a pairing code (first run, or a rejected token).
    case pairing
    /// Jag's Integritet.
    case privacy
    case offer(PairingOffer)

    var id: String {
        switch self {
        case let .device(route): "device-\(route)"
        case let .scene(scene): "scene-\(scene.id.rawValue)"
        case .sceneChooser: "scene-chooser"
        case .devices: "devices"
        case .me: "me"
        case .settings: "settings"
        case .pairing: "pairing"
        case .privacy: "privacy"
        case let .offer(offer): "offer-\(offer.id)"
        }
    }

    /// Presents "Para ihop med …?" on top of itself.
    var confirmsOffers: Bool {
        switch self {
        case .settings, .pairing: true
        case .device, .scene, .sceneChooser, .devices, .me, .privacy, .offer: false
        }
    }

    /// What the root presents: a pending offer replaces any sheet that
    /// cannot confirm it on top of itself.
    static func shown(_ sheet: RootSheet?, offer: PairingOffer?) -> RootSheet? {
        if let offer, sheet?.confirmsOffers != true { return .offer(offer) }
        return sheet
    }

    /// The sheet left open when a pairing link arrives: only one that
    /// confirms the offer itself, so nothing returns after the pairing.
    static func keptForLink(_ sheet: RootSheet?) -> RootSheet? {
        sheet?.confirmsOffers == true ? sheet : nil
    }
}

/// Opens a device's sheet from any screen.
struct OpenDeviceAction: Sendable {
    let action: @MainActor @Sendable (DeviceRoute) -> Void

    @MainActor func callAsFunction(_ route: DeviceRoute) { action(route) }
}

/// Opens the app settings sheet (the toolbar's gear).
struct OpenSettingsAction: Sendable {
    let action: @MainActor @Sendable () -> Void

    @MainActor func callAsFunction() { action() }
}

/// Presents any root sheet.
struct OpenSheetAction: Sendable {
    let action: @MainActor @Sendable (RootSheet) -> Void

    @MainActor func callAsFunction(_ sheet: RootSheet) { action(sheet) }
}

/// Switches the main tab (Hem's "Visa alla", a mini player tap).
struct OpenTabAction: Sendable {
    let action: @MainActor @Sendable (MainTab) -> Void

    @MainActor func callAsFunction(_ tab: MainTab) { action(tab) }
}

extension EnvironmentValues {
    @Entry var openTab = OpenTabAction { _ in }
    @Entry var openDevice = OpenDeviceAction { _ in }
    @Entry var openSettings = OpenSettingsAction {}
    @Entry var openSheet = OpenSheetAction { _ in }
    /// Hem's scene tiles zoom into their sheet from here.
    @Entry var sceneTiles: Namespace.ID?
}
