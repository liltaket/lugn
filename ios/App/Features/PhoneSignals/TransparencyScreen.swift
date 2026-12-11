import LugnKit
import LugnSignals
import SwiftUI

/// "Visa vad som skickas": the last events with their outcome, every
/// non-send with its reason, and the wake that caused it.
struct TransparencyScreen: View {
    @State private var model = PhoneSignalsModel.shared
    @State private var confirmsDelete = false
    @State private var confirmsClearQueue = false

    var body: some View {
        List {
            Section {
                Text("Det här är det senaste Lugn-appen har skickat till din server, och det som inte skickades och varför. Inget skickas till någon annan.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            if let status = model.status {
                if status.activity.isEmpty {
                    Text("Inget loggat ännu.").foregroundStyle(.secondary)
                } else {
                    Section {
                        ForEach(status.activity) { entry in
                            NavigationLink {
                                EntryDetail(entry: entry)
                            } label: {
                                EntryRow(entry: entry)
                            }
                        }
                    } header: {
                        Text("\(status.activity.count) senaste")
                    }
                }
                Section {
                    Button { model.sendNow() } label: { Text("Skicka nu") }
                        .accessibilityIdentifier("send-now")
                    Button(role: .destructive) { confirmsClearQueue = true } label: { Text("Rensa kön") }
                        .disabled(status.queue.depth == 0)
                    Button(role: .destructive) { confirmsDelete = true } label: { Text("Radera lokal logg") }
                        .accessibilityIdentifier("delete-log")
                } footer: {
                    Text("Loggen finns bara i telefonen. Att radera den påverkar inte kön.")
                }
            }
        }
        .navigationTitle(Text("Vad som skickas"))
        .confirmationDialog(Text("Radera lokal logg?"), isPresented: $confirmsDelete, titleVisibility: .visible) {
            Button(role: .destructive) { model.clearLog() } label: { Text("Radera") }
        }
        .confirmationDialog(Text("Händelser som inte har skickats tas bort."), isPresented: $confirmsClearQueue, titleVisibility: .visible) {
            Button(role: .destructive) { model.clearQueue() } label: { Text("Rensa kön") }
        }
    }
}

private struct EntryRow: View {
    let entry: ActivityEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                SignalCopy.summary(entry)
                    .font(.body)
                Spacer()
                Text(entry.observation?.observedAt ?? entry.loggedAt, format: .dateTime.hour().minute().second())
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            SignalCopy.entryStatus(entry.status)
                .font(.caption)
                .foregroundStyle(SignalCopy.tone(entry.status))
            Text("Väckning: \(SignalCopy.wake(entry.wake))")
                .font(.caption2)
                .foregroundStyle(.tertiary)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct EntryDetail: View {
    let entry: ActivityEntry

    var body: some View {
        Form {
            Section {
                LabeledContent { SignalCopy.entryStatus(entry.status) } label: { Text("Status") }
                LabeledContent { SignalCopy.wake(entry.wake) } label: { Text("Väckning") }
                if let observed = entry.observation?.observedAt {
                    LabeledContent { Text(observed, format: .dateTime.day().month().hour().minute().second()) } label: { Text("Observerat") }
                }
                LabeledContent { Text(entry.updatedAt, format: .dateTime.day().month().hour().minute().second()) } label: { Text("Senast ändrad") }
                if entry.attempts > 0 {
                    LabeledContent { Text(verbatim: "\(entry.attempts)") } label: { Text("Försök") }
                }
                if case let .retrying(_, error) = entry.status {
                    LabeledContent { Text(verbatim: error).font(.caption.monospaced()) } label: { Text("Fel") }
                }
                if entry.note == .initialDetermination {
                    Text("Första läget efter att hemmet placerades.")
                }
            }
            if entry.wasQueued, let json = wireJSON {
                Section {
                    Text(verbatim: json)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                    Button { UIPasteboard.general.string = json } label: { Text("Kopiera JSON") }
                } header: {
                    Text("Exakt det som skickas")
                } footer: {
                    if let session = entry.sessionId { Text(verbatim: "sessionId \(session)") }
                }
            } else {
                Section {
                    Text("Det här lämnade aldrig telefonen.")
                }
            }
            if let report = entry.heartbeat {
                Section {
                    LabeledContent { Text(verbatim: "\(report.environment.appVersion) (\(report.environment.build))") } label: { Text("Appversion") }
                    LabeledContent { Text(verbatim: report.environment.os) } label: { Text("iOS") }
                    LabeledContent { SignalCopy.permission(report.environment.location) } label: { Text("Platsbehörighet") }
                    if let precise = report.environment.preciseLocation {
                        LabeledContent { precise ? Text("Exakt") : Text("Ungefärlig") } label: { Text("Platsprecision") }
                    }
                    LabeledContent { Text(verbatim: report.environment.backgroundRefresh) } label: { Text("Bakgrundsuppdatering") }
                    LabeledContent { report.environment.lowPowerMode ? Text("På") : Text("Av") } label: { Text("Energisparläge") }
                    LabeledContent {
                        if let expiry = report.environment.profileExpiresAt {
                            Text(expiry, format: .dateTime.day().month().hour().minute())
                        } else {
                            Text("Okänt (simulator eller ingen profil)")
                        }
                    } label: { Text("Appen slutar fungera") }
                    LabeledContent { Text(verbatim: "\(report.queueDepth)") } label: { Text("Kö vid väckningen") }
                    if !report.geofenceDiagnostics.isEmpty {
                        LabeledContent { Text(verbatim: report.geofenceDiagnostics.joined(separator: ", ")) } label: { Text("iOS rapporterar") }
                    }
                } header: {
                    Text("Hjärtslag, bara i telefonen")
                } footer: {
                    Text("Servern tar i dag bara emot appens läge. Resten stannar här tills Lugns API har plats för det.")
                }
            }
        }
        .navigationTitle(SignalCopy.title(entry.signal))
    }

    private var wireJSON: String? {
        guard let observation = entry.observation else { return nil }
        let encoder = JSONEncoder.lugn()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(observation)).flatMap { String(data: $0, encoding: .utf8) }
    }
}
