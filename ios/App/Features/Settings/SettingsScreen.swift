import LugnDesign
import LugnKit
import SwiftUI

/// Inställningar, opened from the header's gear and from Enheter. One
/// short list; pairing and the developer tools have their own pages.
struct SettingsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openSheet) private var openSheet
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker(selection: transportBinding) {
                        Text("Exempel").tag(TransportKind.mock)
                        Text("Lugn-servern").tag(TransportKind.live)
                    } label: {
                        Label { Text("Källa") } icon: { LugnIconBadge(systemName: "house", hue: LugnColor.Hue.blue) }
                    }
                    NavigationLink {
                        ServerScreen()
                    } label: {
                        LabeledContent {
                            if let host = model.pairedHost { Text(verbatim: host) } else { Text("Inte ihopparad") }
                        } label: {
                            Label { Text("Server") } icon: { LugnIconBadge(systemName: "server.rack", hue: LugnColor.Hue.slate) }
                        }
                    }
                    .accessibilityIdentifier("server-row")
                    PhoneSignalsSettingsRow()
                }
                Section {
                    Button { openSheet(.devices) } label: {
                        Label { Text("Enheter").foregroundStyle(LugnColor.ink) } icon: { LugnIconBadge(systemName: "square.grid.2x2", hue: LugnColor.Hue.violet) }
                    }
                    .accessibilityIdentifier("settings-devices")
                    Button { openSheet(.me) } label: {
                        Label { Text("Jag").foregroundStyle(LugnColor.ink) } icon: { LugnIconBadge(systemName: "person.crop.circle", hue: LugnColor.Hue.blue) }
                    }
                    .accessibilityIdentifier("settings-me")
                }
                Section {
                    NavigationLink {
                        DeveloperScreen()
                    } label: {
                        Label { Text("Utveckling") } icon: { LugnIconBadge(systemName: "hammer", hue: LugnColor.Hue.amber) }
                    }
                    LabeledContent {
                        Text(verbatim: Self.version)
                    } label: {
                        Label { Text("Version") } icon: { LugnIconBadge(systemName: "info", hue: LugnColor.Hue.green) }
                    }
                    NavigationLink {
                        FontLicenceScreen()
                    } label: {
                        Label { Text("Typsnitt") } icon: { LugnIconBadge(systemName: "textformat", hue: LugnColor.Hue.slate) }
                    }
                }
            }
            .navigationTitle(Text("Inställningar"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                        .tint(LugnColor.ink)
                }
            }
        }
        // Pairing offers made here (scan, paste, manual) are confirmed on
        // top of this sheet; the root cannot present over it.
        .sheet(item: pendingOffer) { offer in
            PairingConfirmSheet(offer: offer)
        }
    }

    private var pendingOffer: Binding<PairingOffer?> {
        Binding(get: { model.pendingOffer }, set: { if $0 == nil { model.cancelPairing() } })
    }

    private var transportBinding: Binding<TransportKind> {
        Binding(get: { model.transportKind }, set: { model.select($0) })
    }

    private static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }
}

/// The pairing page on its own, from the first-run screen or the toolbar's
/// Para ihop. It confirms offers on top of itself and closes once paired.
struct PairingSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ServerScreen(title: Text("Para ihop"))
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(role: .close) { dismiss() }
                        .tint(LugnColor.ink)
                    }
                }
        }
        .sheet(item: pendingOffer) { offer in
            PairingConfirmSheet(offer: offer)
        }
        .onChange(of: model.isPaired) { _, paired in
            if paired { dismiss() }
        }
    }

    private var pendingOffer: Binding<PairingOffer?> {
        Binding(get: { model.pendingOffer }, set: { if $0 == nil { model.cancelPairing() } })
    }
}

/// Inställningar > Server: scan, paste a link, or type address and code.
/// Every path ends in the "Para ihop med <host>?" confirmation.
struct ServerScreen: View {
    var title = Text("Server")
    @Environment(AppModel.self) private var model
    @State private var showsScanner = false
    @State private var code = ""

    var body: some View {
        @Bindable var model = model
        Form {
        Section {
            if let credentials = model.credentials {
                LabeledContent {
                    Text(verbatim: ServerAddress.displayHost(credentials.baseURL))
                        .foregroundStyle(LugnColor.inkMuted)
                } label: {
                    Text("Ihopparad med")
                }
                LabeledContent {
                    Text(verbatim: credentials.deviceId.rawValue)
                        .font(LugnFont.caption.monospaced())
                        .foregroundStyle(LugnColor.inkMuted)
                } label: {
                    Text("Enhet")
                }
                Button(role: .destructive) {
                    model.unpair()
                } label: {
                    Text("Glöm ihopparningen")
                }
            }

            Button {
                showsScanner = true
            } label: {
                Label { Text("Skanna QR-kod") } icon: { Image(systemName: "qrcode.viewfinder") }
            }
            PasteButton(payloadType: String.self) { strings in
                guard let text = strings.first else { return }
                Task { @MainActor in model.handle(scannedText: text, origin: .link) }
            }
            .labelStyle(.titleAndIcon)
            .buttonBorderShape(.capsule)

            TextField(text: $model.serverURLText, prompt: Text(verbatim: ServerAddress.placeholder)) {
                Text("Adress")
            }
            .keyboardType(.URL)
            .textContentType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityIdentifier("server-url")
            TextField(text: $code, prompt: Text(verbatim: "XXXX-XXXX")) {
                Text("Kod")
            }
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .font(LugnFont.body.monospaced())
            .submitLabel(.next)
            .onSubmit { model.offerManual(code: code) }
            .accessibilityIdentifier("pairing-code")
            Button {
                model.offerManual(code: code)
            } label: {
                Text("Fortsätt")
            }
            .disabled(code.isEmpty || model.serverURLText.isEmpty)
            .accessibilityIdentifier("pair-button")

            if case let .failed(failure) = model.pairingState, model.pendingOffer == nil {
                PairingFailureText(failure: failure)
            }
        } footer: {
            Text("Koden skapas i Lugns kontrollpanel under Telefoner.")
        }
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        // Presented from the screen, not the Form row: sheets on rows are unreliable.
        .sheet(isPresented: $showsScanner) {
            QRScannerSheet()
        }
    }
}

/// Inställningar › Utveckling: the example room, the cache, launch time.
private struct DeveloperScreen: View {
    @Environment(AppModel.self) private var model
    @State private var cleared = false

    var body: some View {
        Form {
            Picker(selection: Binding(get: { model.scenario }, set: { model.select($0) })) {
                ForEach(MockScenario.allCases) { scenario in
                    ScenarioName(scenario: scenario).tag(scenario)
                }
            } label: {
                Text("Exempelläge")
            }
            Button {
                model.clearCache()
                cleared = true
            } label: {
                LabeledContent {
                    if cleared { Image(systemName: "checkmark") }
                } label: {
                    Text("Rensa sparat läge")
                }
            }
            .foregroundStyle(LugnColor.ink)
            if let last = LaunchMetrics.last {
                LabeledContent {
                    Text("\(last.sceneToContentMilliseconds) ms").monospacedDigit()
                } label: {
                    last.fromCache ? Text("Start från sparat läge") : Text("Start från nätet")
                }
            }
        }
        .navigationTitle(Text("Utveckling"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ScenarioName: View {
    let scenario: MockScenario

    var body: some View {
        switch scenario {
        case .evening: Text("Kväll, en person")
        case .away: Text("Borta, tomt rum")
        case .busy: Text("Två personer, Fokus")
        case .slowLamps: Text("Långsamma lampor")
        case .offline: Text("Offline")
        }
    }
}

/// Inställningar › Om › Typsnitt: the bundled Familjen Grotesk's SIL OFL 1.1 text,
/// which must ship with the app.
struct FontLicenceScreen: View {
    private let licence: String = Bundle.main.url(forResource: "OFL", withExtension: "txt")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(verbatim: "Familjen Grotesk")
                    .lugnStyle(.voiceSheet)
                    .foregroundStyle(LugnColor.ink)
                Text("Appens typsnitt är Familjen Grotesk av Familjen STHLM, under SIL Open Font License 1.1.")
                    .lugnStyle(.label)
                    .foregroundStyle(LugnColor.ink2)
                Text(verbatim: licence)
                    .font(.system(.footnote))
                    .foregroundStyle(LugnColor.ink2)
                    .textSelection(.enabled)
            }
            .padding(LugnMetric.gutter)
        }
        // Inside the settings sheet: the page alone, no sky.
        .lugnBackground(.plain)
        .navigationTitle(Text("Typsnitt"))
        .navigationBarTitleDisplayMode(.inline)
    }
}
