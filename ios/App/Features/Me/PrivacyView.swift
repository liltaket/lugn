import LugnDesign
import LugnSelf
import SwiftUI

/// What stays on the phone, plainly, and the buttons that delete it.
struct MePrivacyView: View {
    @Environment(SelfStore.self) private var store
    @Environment(PlaceBook.self) private var book
    @Environment(\.visitMonitor) private var monitor
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var confirmsPlaces = false
    @State private var confirmsSummaries = false
    @State private var sync = HealthSync.shared

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row("heart.fill", MeColor.heart, Text("Hälsa", tableName: "Me"), Text("Läses, skrivs aldrig", tableName: "Me"))
                    row("mappin.and.ellipse", MeColor.places, Text("Platser", tableName: "Me"), Text("60 dagar", tableName: "Me"))
                    row("server.rack", MeColor.activity, Text("Lugn-servern", tableName: "Me"), sync.isOn ? Text("Hälsa per dag", tableName: "Me") : Text("Får inget", tableName: "Me"))
                } header: {
                    Label { Text("Bara hos dig", tableName: "Me") } icon: { Image(systemName: "lock.fill") }
                }

                Section {
                    Toggle(isOn: $sync.isOn) {
                        Label { Text("Skicka hälsa till Lugn", tableName: "Me") } icon: { Image(systemName: "arrow.up.heart") }
                    }
                    .onChange(of: sync.isOn) { _, on in if on { sync.resetHistory() } }
                } footer: {
                    syncFooter
                }

                Section {
                    if let monitor {
                        Toggle(isOn: Binding(get: { monitor.isOn }, set: { $0 ? monitor.turnOn() : monitor.turnOff() })) {
                            Label { Text("Kom ihåg platser", tableName: "Me") } icon: { Image(systemName: "location") }
                        }
                    }
                    Button { openAppSettings() } label: {
                        link("gearshape", Text("Plats och Rörelse", tableName: "Me"))
                    }
                    Button {
                        if let url = URL(string: "x-apple-health://") { openURL(url) }
                    } label: {
                        link("heart.text.square", Text("Hälsa", tableName: "Me"))
                    }
                } header: {
                    Text("Åtkomst", tableName: "Me")
                }

                Section {
                    Button(role: .destructive) { confirmsPlaces = true } label: {
                        Label { Text("Radera platshistorik", tableName: "Me") } icon: { Image(systemName: "trash") }
                    }
                    .disabled(book.history.visits.isEmpty && book.history.places.isEmpty)
                    Button(role: .destructive) { confirmsSummaries = true } label: {
                        Label { Text("Radera sparade sammanfattningar", tableName: "Me") } icon: { Image(systemName: "trash") }
                    }
                    .disabled(store.snapshot.fetchedAt == nil)
                }
            }
            .listRowBackground(LugnColor.raised)
            .scrollContentBackground(.hidden)
            .background(LugnColor.page)
            .navigationTitle(Text("Integritet", tableName: "Me"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button { dismiss() } label: { Text("Klar", tableName: "Me") }
                }
            }
            .confirmationDialog(Text("Radera platshistorik?", tableName: "Me"), isPresented: $confirmsPlaces, titleVisibility: .visible) {
                Button(role: .destructive) { book.removeAll() } label: { Text("Radera", tableName: "Me") }
            } message: {
                Text("Alla besök och namn på platser tas bort från telefonen.", tableName: "Me")
            }
            .confirmationDialog(Text("Radera sammanfattningar?", tableName: "Me"), isPresented: $confirmsSummaries, titleVisibility: .visible) {
                Button(role: .destructive) { store.clearCache() } label: { Text("Radera", tableName: "Me") }
            } message: {
                Text("Jag läser från Hälsa igen nästa gång.", tableName: "Me")
            }
        }
    }

    /// What is sent and how far it has come. Platser are never sent.
    @ViewBuilder private var syncFooter: some View {
        if sync.isOn {
            VStack(alignment: .leading, spacing: 4) {
                Text("Sömn, aktivitet, puls och klockans värden, en sammanfattning per dag, till din parkopplade Lugn-server. Platser skickas aldrig.", tableName: "Me")
                switch sync.status {
                case .notPaired: Text("Telefonen är inte parkopplad.", tableName: "Me")
                case .needsPairing: Text("Para ihop telefonen igen för att skicka.", tableName: "Me")
                case .failed: Text("Servern svarade inte. Försöker igen nästa gång.", tableName: "Me")
                case .sending: Text("Skickar …", tableName: "Me")
                case .waiting:
                    if let last = sync.lastSent {
                        Text("Senast skickat \(MeFormat.shortDay(last)) \(MeFormat.time(last)).", tableName: "Me")
                    }
                }
                if sync.historyDone {
                    Text("All historik är skickad.", tableName: "Me")
                } else if let before = sync.historyBefore {
                    Text("Historik skickad tillbaka till \(MeFormat.dayMonthYear(before)).", tableName: "Me")
                }
            }
        } else {
            Text("Sömn, aktivitet, puls och klockans värden stannar på telefonen.", tableName: "Me")
        }
    }

    /// What it is, and in two words what happens to it.
    private func row(_ symbol: String, _ tint: Color, _ title: Text, _ value: Text) -> some View {
        LabeledContent {
            value
        } label: {
            Label { title } icon: { Image(systemName: symbol).foregroundStyle(tint) }
        }
        .accessibilityElement(children: .combine)
    }

    /// A row that leaves the app.
    private func link(_ symbol: String, _ title: Text) -> some View {
        LabeledContent {
            Image(systemName: "arrow.up.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        } label: {
            Label { title } icon: { Image(systemName: symbol) }
        }
        .foregroundStyle(LugnColor.ink)
    }
}
