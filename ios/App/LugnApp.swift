import LugnDesign
import LugnKit
import LugnSignals
import SwiftUI
import UIKit

@main
struct LugnApp: App {
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        LaunchMetrics.markAppInit()
        _model = State(initialValue: AppModel())
        // Phone signals: registers background refresh and recreates the
        // geofence monitor before launch ends (also on background launches).
        PhoneSignalsRuntime.bootstrap()
        // Jag: sets the visit delegate before launch ends, so a background
        // launch for a visit delivers it. Reads no Health here.
        MeBootstrap.run()
        // Page titles in the app's grotesk, like Hem's scene name, so the
        // sheets read as one app with the tabs.
        let title = LugnTextStyle.voiceHero.uiFont()
        UINavigationBar.appearance().largeTitleTextAttributes = [.font: title, .kern: LugnTextStyle.voiceHero.tracking]
        #if DEBUG
        ATSProbe.runIfRequested()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(model.store)
                .environment(\.locale, LugnFormat.locale)
                .tint(LugnColor.ember)
                .preferredColorScheme(.dark)
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            switch phase {
            case .active: model.becameActive()
            case .background: model.enteredBackground()
            default: break
            }
        }
    }
}
