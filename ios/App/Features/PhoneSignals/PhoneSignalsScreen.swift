import LugnDesign
import LugnSignals
import SwiftUI

/// The single row in Inställningar that leads to Telefonsignaler.
struct PhoneSignalsSettingsRow: View {
    @State private var model = PhoneSignalsModel.shared

    var body: some View {
        NavigationLink {
            PhoneSignalsScreen()
        } label: {
            LabeledContent {
                summary
            } label: {
                Label { Text("Telefonsignaler") } icon: { LugnIconBadge(systemName: "dot.radiowaves.up.forward", hue: LugnColor.Hue.mint) }
            }
        }
        .accessibilityIdentifier("phone-signals-row")
        .onAppear { model.start() }
    }

    @ViewBuilder private var summary: some View {
        if let status = model.status {
            if !status.preferences.enabled {
                Text("Av")
            } else if status.paired == nil {
                Text("Inte ihopparad")
            } else {
                Text("\(SignalID.implemented.filter(status.isCollected).count) på")
            }
        }
    }
}

/// Inställningar › Telefonsignaler. Plain system styling; the design pass
/// restyles it. Logic lives in LugnSignals.
struct PhoneSignalsScreen: View {
    @State private var model = PhoneSignalsModel.shared
    @State private var showsHomeSetup = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        Form {
            if let status = model.status {
                master(status)
                if status.locationDowngraded {
                    downgradeBanner
                }
                signals(status)
                home(status)
                transparency(status)
                deferred
            } else {
                ProgressView()
            }
        }
        .navigationTitle(Text("Telefonsignaler"))
        .onAppear { model.start(); model.refresh() }
        .sheet(isPresented: $showsHomeSetup) {
            HomeSetupFlow(model: model)
        }
    }

    private func master(_ status: HubStatus) -> some View {
        Section {
            Toggle(isOn: Binding(get: { status.preferences.enabled }, set: { model.setEnabled($0) })) {
                Text("Skicka telefonsignaler")
            }
            .accessibilityIdentifier("signals-master")
            if let paired = status.paired {
                LabeledContent { Text(verbatim: paired.host) } label: { Text("Till") }
            } else {
                Text("Para ihop med Lugn under Server för att skicka något.")
                    .foregroundStyle(.secondary)
            }
        } footer: {
            Text("Ledtrådar till din egen Lugn-server, inget mer. Rummets närvarosensor avgör alltid om någon är där; telefonen bestämmer aldrig det.")
        }
    }

    private var downgradeBanner: some View {
        Section {
            Text("iOS har ändrat platsbehörigheten för Lugn. Hemma/borta fungerar inte i bakgrunden förrän du väljer \"Alltid\" igen.")
            Button { openSettings() } label: { Text("Öppna Inställningar") }
        }
    }

    private func signals(_ status: HubStatus) -> some View {
        Section {
            ForEach(SignalID.implemented, id: \.self) { signal in
                Toggle(isOn: Binding(get: { status.preferences.isOn(signal) }, set: { model.setSignal(signal, on: $0) })) {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            SignalCopy.title(signal)
                            SignalCopy.status(signal, in: status)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } icon: {
                        Image(systemName: SignalCopy.symbol(signal))
                    }
                }
                .disabled(!status.preferences.enabled)
                .accessibilityIdentifier("signal-\(signal.rawValue)")
            }
        } header: {
            Text("Signaler")
        } footer: {
            Text("En signal skickas bara om den är på här och Lugn-servern tar emot den.")
        }
    }

    private func home(_ status: HubStatus) -> some View {
        Section {
            if let home = status.preferences.home {
                LabeledContent { Text("\(Int(home.radius)) m") } label: { Text("Hemcirkel") }
                Button { showsHomeSetup = true } label: { Text("Flytta hemmet") }
                    .accessibilityIdentifier("home-move")
                Button(role: .destructive) { model.setHome(nil) } label: { Text("Ta bort hemmet") }
            } else {
                Button { showsHomeSetup = true } label: { Text("Placera hemmet") }
                    .accessibilityIdentifier("home-place")
            }
            if let location = status.environment?.location {
                LabeledContent { SignalCopy.permission(location) } label: { Text("Platsbehörighet") }
                if location == .denied || location == .whenInUse {
                    Button { openSettings() } label: { Text("Öppna Inställningar") }
                }
            }
            if !status.geofenceDiagnostics.isEmpty {
                LabeledContent {
                    Text(verbatim: status.geofenceDiagnostics.joined(separator: ", "))
                        .font(.caption.monospaced())
                } label: { Text("iOS rapporterar") }
            }
        } header: {
            Text("Hemmet")
        } footer: {
            Text("Hemmets position sparas bara i telefonen. Servern får bara veta \"kom hem\" eller \"gick\".")
        }
    }

    private func transparency(_ status: HubStatus) -> some View {
        Section {
            NavigationLink {
                TransparencyScreen()
            } label: {
                Text("Visa vad som skickas")
            }
            .accessibilityIdentifier("show-sent")
            if let wake = status.lastWake {
                LabeledContent {
                    Text("\(SignalCopy.wake(wake.reason)), \(wake.at, format: .dateTime.hour().minute())")
                } label: { Text("Senaste väckning") }
            }
            LabeledContent {
                if let ack = status.queue.lastAckAt {
                    Text("\(status.queue.depth) väntar · mottaget \(ack, format: .dateTime.hour().minute())")
                } else {
                    Text("\(status.queue.depth) väntar")
                }
            } label: { Text("Kö") }
            if let flush = status.lastFlush, flush.outcome.stop != .empty {
                SignalCopy.flush(flush.outcome)
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
        }
    }

    private var deferred: some View {
        Section {
            ForEach(SignalID.deferred, id: \.self) { signal in
                LabeledContent {
                    Text("Senare").foregroundStyle(.secondary)
                } label: {
                    Label { SignalCopy.title(signal) } icon: { Image(systemName: SignalCopy.symbol(signal)) }
                }
            }
        } header: {
            Text("Kommer senare")
        }
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
    }
}
