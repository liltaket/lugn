import LugnDesign
import LugnKit
import SwiftUI

/// "Para ihop med <host>?" Nothing is sent until the user confirms here.
struct PairingConfirmSheet: View {
    @Environment(AppModel.self) private var model
    let offer: PairingOffer

    @State private var ownerName = ""
    @State private var deviceName = ""
    /// Once the user edits the device name, the owner field stops rewriting it.
    @State private var deviceNameEdited = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: Space.x3) {
                    header
                    PlainGroup {
                        field("person", Text("Ditt namn")) {
                            TextField(text: $ownerName, prompt: Text("Förnamn")) { Text("Ditt namn") }
                                .textContentType(.givenName)
                                .submitLabel(.done)
                                .onChange(of: ownerName) { _, owner in
                                    if !deviceNameEdited { deviceName = DeviceName.owned(by: owner, model: UIDevice.current.model) }
                                }
                        }
                        field("iphone", Text("Telefonen")) {
                            TextField(text: deviceNameBinding, prompt: Text("Telefonens namn")) { Text("Telefonens namn") }
                                .submitLabel(.done)
                                .accessibilityIdentifier("device-name")
                        }
                        InfoRow("number", Text("Kod"), value: Text(verbatim: offer.code.uppercased()).monospaced())
                    }
                    if case let .failed(failure) = model.pairingState {
                        PairingFailureText(failure: failure)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, Space.gutter)
                .padding(.top, Space.x1)
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollBounceBehavior(.basedOnSize)
            // Above the keyboard too: the button is never covered.
            .safeAreaInset(edge: .bottom) { confirm }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(role: .close) { model.cancelPairing() }
                        .tint(LugnColor.ink)
                }
            }
        }
        .presentationDetents([.large])
        .onAppear {
            ownerName = model.rememberedOwnerName
            deviceName = model.suggestedDeviceName(owner: ownerName)
        }
        .interactiveDismissDisabled(model.pairingState == .pairing)
    }

    /// Where the phone is about to pair: the host is the thing to check, so
    /// it is the largest line. What to be careful about is a mark, not a
    /// paragraph.
    private var header: some View {
        VStack(spacing: Space.x1) {
            Image(systemName: "link")
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(LugnColor.emberInk)
                .frame(width: 60, height: 60)
                .background(LugnColor.ember, in: .circle)
                .accessibilityHidden(true)
            Text("Para ihop?")
                .lugnStyle(.value)
                .foregroundStyle(LugnColor.ink2)
                .padding(.top, 4)
            Text(verbatim: offer.host)
                .lugnStyle(.title)
                .foregroundStyle(LugnColor.ink)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .minimumScaleFactor(0.7)
                .textSelection(.enabled)
                .accessibilityLabel(Text(verbatim: offer.server.absoluteString))
                .accessibilityAddTraits(.isHeader)
            HStack(spacing: Space.x1) {
                if offer.isUnencrypted {
                    mark("lock.open", Text("Okrypterat, bara i hemnätet"))
                }
                if model.pairedHost != nil {
                    mark("arrow.triangle.2.circlepath", Text("Ersätter den förra"))
                }
            }
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
    }

    private func mark(_ symbol: String, _ text: Text) -> some View {
        Label { text } icon: { Image(systemName: symbol) }
            .lugnStyle(.unit)
            .foregroundStyle(LugnColor.warn)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(LugnColor.warnWash, in: .capsule)
    }

    private func field<Field: View>(_ symbol: String, _ name: Text, @ViewBuilder field: () -> Field) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).lugnIcon(Icon.small)
                .foregroundStyle(LugnColor.ink2)
                .frame(width: 24)
                .accessibilityHidden(true)
            name.lugnStyle(.text).foregroundStyle(LugnColor.ink)
                .accessibilityHidden(true)
            field()
                .multilineTextAlignment(.trailing)
                .foregroundStyle(LugnColor.ink2)
        }
        .padding(.horizontal, Space.x2)
        .frame(minHeight: 52)
    }

    private var confirm: some View {
        Button {
            Task { await model.confirm(offer, deviceName: deviceName, ownerName: ownerName) }
        } label: {
            HStack(spacing: Space.x1) {
                if model.pairingState == .pairing { ProgressView().tint(LugnColor.emberInk) }
                Text("Para ihop")
            }
            .lugnStyle(.name)
            .foregroundStyle(LugnColor.emberInk)
            .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.glassProminent)
        .disabled(model.pairingState == .pairing || DeviceName.normalized(deviceName) == nil)
        .accessibilityIdentifier("confirm-pairing")
        .padding(.horizontal, Space.gutter)
        .padding(.bottom, Space.x1)
    }

    private var deviceNameBinding: Binding<String> {
        Binding(get: { deviceName }, set: { deviceName = $0; deviceNameEdited = true })
    }
}

struct PairingFailureText: View {
    let failure: AppModel.PairingFailure

    var body: some View {
        Group {
            switch failure {
            case let .address(problem): Copy.addressProblem(problem)
            case .code: Text("Koden ska vara åtta tecken, till exempel 7K3Q-M9TD.")
            case .name: Text("Ge telefonen ett namn, högst 64 tecken.")
            case let .transport(error): Copy.transportProblem(error)
            case .keychain: Text("Kunde inte spara nyckeln i nyckelringen.")
            }
        }
        .lugnStyle(.status)
        .foregroundStyle(LugnColor.bad)
    }
}
