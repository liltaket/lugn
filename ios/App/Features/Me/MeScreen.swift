import LugnDesign
import LugnSelf
import SwiftUI

enum MeRoute: Hashable {
    case sleep, activity, heart, places, watch
    case metric(HealthMetric)
}

/// Jag, from Enheter (a sheet): last night, today's activity, heart and places.
/// Reads Health when it appears (cached for 30 minutes); asks for each
/// permission from its own card, never at launch.
struct MeScreen: View {
    private let runtime = SelfRuntime.bootstrap()
    @Environment(AppModel.self) private var model

    var body: some View {
        NavigationStack {
            MeOverview()
                .navigationDestination(for: MeRoute.self) { route in
                    switch route {
                    case .sleep: SleepDetail()
                    case .activity: ActivityDetail()
                    case .heart: HeartDetail()
                    case .places: PlacesDetail()
                    case .watch: WatchDetail()
                    case .metric(let metric): MetricDetail(metric: metric)
                    }
                }
        }
        .environment(runtime.store)
        .environment(runtime.places)
        .environment(\.visitMonitor, runtime.visits)
        // A new read is sent to the paired server (when sending is on).
        .onChange(of: runtime.store.snapshot.fetchedAt) { model.sendHealth() }
    }
}

private struct MeOverview: View {
    @Environment(SelfStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.skyPhase) private var skyPhase
    @Environment(\.openSheet) private var openSheet

    private var weekHasSteps: Bool {
        let start = store.calendar.date(byAdding: .day, value: -6, to: store.calendar.startOfDay(for: store.now)) ?? store.now
        return store.snapshot.days.contains { $0.day >= start && ($0.steps ?? 0) > 0 }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                health
                motion
                PlacesCard()
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .scrollIndicators(.hidden)
        .fadesUnderBar()
        // Jag is about you, not the room: the sky alone, as the time of day.
        .lugnBackground(.sky(SkyState(phase: skyPhase)))
        .navigationTitle(Text("Jag", tableName: "Me"))
        .toolbar {
            if store.isDemo {
                ToolbarItem(placement: .topBarLeading) {
                    ExampleBadge()
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { openSheet(.privacy) } label: {
                    Label { Text("Integritet", tableName: "Me") } icon: { Image(systemName: "hand.raised") }
                }
                .tint(LugnColor.ink)
                Button(role: .close) { dismiss() }
                    .tint(LugnColor.ink)
            }
        }
        .refreshable { await store.reload() }
        .task { await store.appear() }
    }

    @ViewBuilder private var health: some View {
        switch store.health {
        case .notAsked:
            PermissionCard(
                symbol: "heart.text.square.fill",
                tint: MeColor.heart,
                title: Text("Sömn, steg och puls", tableName: "Me"),
                message: Text("Läses från Hälsa. Sparas på telefonen och på din Lugn-server.", tableName: "Me"),
                action: Text("Hämta från Hälsa", tableName: "Me")
            ) { Task { await store.requestHealth() } }
            if store.motion == .allowed, weekHasSteps { stepsOnly }
        case .unavailable:
            MeCard {
                MeNote(text: Text("Hälsa finns inte på den här enheten.", tableName: "Me"))
            }
            if store.motion == .allowed { stepsOnly }
        case .asked where store.healthLooksEmpty:
            HealthEmptyCard()
        case .asked:
            NavigationLink(value: MeRoute.sleep) { SleepCard() }
                .buttonStyle(.plain)
            HStack(alignment: .top, spacing: 12) {
                NavigationLink(value: MeRoute.activity) { StepsCard() }
                    .buttonStyle(.plain)
                NavigationLink(value: MeRoute.heart) { HeartCard() }
                    .buttonStyle(.plain)
            }
            .fixedSize(horizontal: false, vertical: true)
            NavigationLink(value: MeRoute.watch) { WatchCard() }
                .buttonStyle(.plain)
        }
    }

    private var stepsOnly: some View {
        NavigationLink(value: MeRoute.activity) { StepsCard() }
            .buttonStyle(.plain)
    }

    /// The pedometer, offered only when Health has no steps to show.
    @ViewBuilder private var motion: some View {
        if store.motion == .notAsked, store.health != .notAsked, !weekHasSteps {
            PermissionCard(
                symbol: "figure.walk.motion",
                tint: MeColor.activity,
                title: Text("Steg från telefonen", tableName: "Me"),
                message: Text("Hälsa har inga steg. Telefonens rörelsesensor kan räkna dem.", tableName: "Me"),
                action: Text("Tillåt Rörelse", tableName: "Me")
            ) { Task { await store.requestMotion() } }
        }
    }
}

/// Health answered with nothing at all. HealthKit does not say whether that
/// is a denial or no data, so the card says both.
private struct HealthEmptyCard: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        PermissionCard(
            symbol: "heart.text.square",
            tint: MeColor.heart,
            title: Text("Inget från Hälsa än", tableName: "Me"),
            message: Text("Antingen får Lugn inte läsa, eller så finns inga data. Ändra i Hälsa under Profil › Appar › Lugn.", tableName: "Me"),
            action: Text("Öppna Hälsa", tableName: "Me")
        ) {
            if let url = URL(string: "x-apple-health://") { openURL(url) }
        }
    }
}
