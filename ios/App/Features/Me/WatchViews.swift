import LugnDesign
import LugnSelf
import SwiftUI

// Klockan: everything else Health has, mostly from an Apple Watch. The card
// on Jag shows three of the latest values; the detail lists every metric
// with data, grouped; a metric opens its 30 days.

/// The Klockan card on Jag.
struct WatchCard: View {
    @Environment(SelfStore.self) private var store

    /// Shown on the card, in this order, when Health has them.
    private static let highlights: [HealthMetric] = [.respiratoryRate, .wristTemperature, .daylight, .exerciseMinutes, .cardioFitness, .bloodOxygen]

    var body: some View {
        let shown = Self.highlights.filter { !store.series($0).isEmpty }.prefix(3)
        MeCard {
            MeCardHeader(title: Text("Klockan", tableName: "Me"), symbol: "applewatch", tint: MeColor.watch)
            if shown.isEmpty {
                MeNote(text: Text("Andning, temperatur, dagsljus och mer, dag för dag.", tableName: "Me"))
            } else {
                HStack(alignment: .top, spacing: Space.x2) {
                    ForEach(Array(shown), id: \.self) { metric in
                        let latest = MetricText.latest(metric, store.series(metric))
                        MeStat(value: "\(latest.value) \(latest.unit)".trimmingCharacters(in: .whitespaces), label: Text(MetricText.name(metric)))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }
}

/// Every metric with data, grouped.
struct WatchDetail: View {
    @Environment(SelfStore.self) private var store

    var body: some View {
        let metrics = store.metricsWithData
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if metrics.isEmpty {
                    MeCard {
                        Text("Inget från klockan", tableName: "Me").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                        MeNote(text: Text("Det här mäts av Apple Watch och skrivs till Hälsa.", tableName: "Me"))
                    }
                }
                ForEach(HealthMetric.Group.allCases, id: \.self) { group in
                    let inGroup = metrics.filter { $0.group == group }
                    if !inGroup.isEmpty {
                        MeCard {
                            MeCardHeader(title: Text(MetricText.group(group)), symbol: MetricText.symbol(group), tint: MeColor.watch, opens: false)
                            VStack(spacing: 0) {
                                ForEach(inGroup, id: \.self) { metric in
                                    NavigationLink(value: MeRoute.metric(metric)) { row(metric) }
                                        .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .day)))
        .navigationTitle(Text("Klockan", tableName: "Me"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.appear(.full) }
    }

    private func row(_ metric: HealthMetric) -> some View {
        let latest = MetricText.latest(metric, store.series(metric))
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(MetricText.name(metric)).lugnStyle(.rowTitle).foregroundStyle(LugnColor.ink)
            Spacer(minLength: Space.x1)
            Text(verbatim: latest.value).lugnStyle(.value).foregroundStyle(LugnColor.ink)
            if !latest.unit.isEmpty {
                Text(verbatim: latest.unit).lugnStyle(.label).foregroundStyle(LugnColor.ink2)
            }
            Image(systemName: "chevron.right")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(LugnColor.ink3)
                .accessibilityHidden(true)
        }
        .padding(.vertical, 10)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// One metric's last 30 days.
struct MetricDetail: View {
    @Environment(SelfStore.self) private var store
    let metric: HealthMetric

    var body: some View {
        let series = store.series(metric)
        let points = MetricText.points(metric, series)
        let latest = MetricText.latest(metric, series)
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                MeCard {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(verbatim: latest.value).lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
                        Text(verbatim: latest.unit).lugnStyle(.label).foregroundStyle(LugnColor.ink2)
                        Spacer()
                        if let last = series.last {
                            Text(verbatim: MeFormat.shortDay(last.day)).lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                        }
                    }
                    if metric.isEvent {
                        ForEach(series.reversed(), id: \.day) { day in
                            HStack {
                                Text(verbatim: MeFormat.shortDay(day.day)).lugnStyle(.rowTitle).foregroundStyle(LugnColor.ink)
                                Spacer()
                                Text(verbatim: MetricText.value(metric, day.value).value).lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                            }
                        }
                    } else if points.count > 1 {
                        // Temperature is already drawn against its mean.
                        if metric != .wristTemperature {
                            let mean = points.map(\.value).reduce(0, +) / Double(points.count)
                            Text("snitt \(MetricText.value(metric, mean).value)", tableName: "Me").lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                        }
                        TrendChart(values: points, marks: weekMarks, colour: MeColor.watch, minimumPad: MetricText.minimumPad(metric), gutter: 46) { MetricText.axis(metric, $0) }
                            .frame(height: 170)
                            .accessibilityLabel(Text(MetricText.name(metric)))
                            .accessibilityValue(Text(verbatim: "\(latest.value) \(latest.unit)"))
                    }
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .day)))
        .navigationTitle(Text(MetricText.name(metric)))
        .navigationBarTitleDisplayMode(.inline)
    }

    private var weekMarks: [Date] {
        let today = store.calendar.startOfDay(for: store.now)
        return [28, 21, 14, 7].compactMap { store.calendar.date(byAdding: .day, value: -$0, to: today) }
    }
}

// MARK: Words and numbers

enum MetricText {
    static func name(_ metric: HealthMetric) -> LocalizedStringResource {
        switch metric {
        case .walkingHeartRate: LocalizedStringResource("Gångpuls", table: "Me")
        case .heartRateRecovery: LocalizedStringResource("Pulsåterhämtning", table: "Me")
        case .cardioFitness: LocalizedStringResource("Kondition", table: "Me")
        case .bloodOxygen: LocalizedStringResource("Syremättnad", table: "Me")
        case .respiratoryRate: LocalizedStringResource("Andning", table: "Me")
        case .wristTemperature: LocalizedStringResource("Temperatur", table: "Me")
        case .breathingDisturbances: LocalizedStringResource("Andningsstörningar", table: "Me")
        case .afibBurden: LocalizedStringResource("Förmaksflimmer", table: "Me")
        case .exerciseMinutes: LocalizedStringResource("Träning", table: "Me")
        case .standHours: LocalizedStringResource("Ståtimmar", table: "Me")
        case .standMinutes: LocalizedStringResource("Stått", table: "Me")
        case .moveMinutes: LocalizedStringResource("Rörelseminuter", table: "Me")
        case .daylight: LocalizedStringResource("Dagsljus", table: "Me")
        case .flightsClimbed: LocalizedStringResource("Trappor", table: "Me")
        case .restingEnergy: LocalizedStringResource("Viloenergi", table: "Me")
        case .effort: LocalizedStringResource("Ansträngning", table: "Me")
        case .mindfulMinutes: LocalizedStringResource("Mindfulness", table: "Me")
        case .walkingSpeed: LocalizedStringResource("Gånghastighet", table: "Me")
        case .stepLength: LocalizedStringResource("Steglängd", table: "Me")
        case .walkingAsymmetry: LocalizedStringResource("Ojämn gång", table: "Me")
        case .doubleSupport: LocalizedStringResource("Dubbelstöd", table: "Me")
        case .walkingSteadiness: LocalizedStringResource("Gångstabilitet", table: "Me")
        case .stairAscent: LocalizedStringResource("Trappor upp", table: "Me")
        case .stairDescent: LocalizedStringResource("Trappor ned", table: "Me")
        case .sixMinuteWalk: LocalizedStringResource("Sex minuters gång", table: "Me")
        case .runningSpeed: LocalizedStringResource("Löptempo", table: "Me")
        case .runningPower: LocalizedStringResource("Löpeffekt", table: "Me")
        case .runningStride: LocalizedStringResource("Löpsteg", table: "Me")
        case .verticalOscillation: LocalizedStringResource("Studs", table: "Me")
        case .groundContact: LocalizedStringResource("Markkontakt", table: "Me")
        case .cyclingDistance: LocalizedStringResource("Cykling", table: "Me")
        case .swimmingDistance: LocalizedStringResource("Simning", table: "Me")
        case .environmentalSound: LocalizedStringResource("Omgivning", table: "Me")
        case .headphoneSound: LocalizedStringResource("Hörlurar", table: "Me")
        case .loudEnvironment: LocalizedStringResource("Höga ljud", table: "Me")
        case .loudHeadphones: LocalizedStringResource("Höga ljud i hörlurar", table: "Me")
        case .highHeartRate: LocalizedStringResource("Hög puls", table: "Me")
        case .lowHeartRate: LocalizedStringResource("Låg puls", table: "Me")
        case .irregularRhythm: LocalizedStringResource("Oregelbunden rytm", table: "Me")
        case .breathingNotification: LocalizedStringResource("Andningsuppehåll", table: "Me")
        case .lowCardioFitness: LocalizedStringResource("Låg kondition", table: "Me")
        case .stateOfMind: LocalizedStringResource("Sinnesstämning", table: "Me")
        case .bodyMass: LocalizedStringResource("Vikt", table: "Me")
        }
    }

    static func group(_ group: HealthMetric.Group) -> LocalizedStringResource {
        switch group {
        case .heart: LocalizedStringResource("Hjärta och andning", table: "Me")
        case .day: LocalizedStringResource("Dagen", table: "Me")
        case .movement: LocalizedStringResource("Gång och löpning", table: "Me")
        case .sound: LocalizedStringResource("Ljud", table: "Me")
        case .alerts: LocalizedStringResource("Notiser", table: "Me")
        case .mind: LocalizedStringResource("Sinne och kropp", table: "Me")
        }
    }

    static func symbol(_ group: HealthMetric.Group) -> String {
        switch group {
        case .heart: "lungs.fill"
        case .day: "sun.max.fill"
        case .movement: "figure.walk"
        case .sound: "ear.fill"
        case .alerts: "bell.fill"
        case .mind: "brain.head.profile"
        }
    }

    /// The values a chart draws. Wrist temperature is shown, as in Health,
    /// against its own mean, not as an absolute.
    static func points(_ metric: HealthMetric, _ series: [MetricDay]) -> [(day: Date, value: Double)] {
        let points = series.map { (day: $0.day, value: $0.value) }
        guard metric == .wristTemperature, !points.isEmpty else { return points }
        let mean = points.map(\.value).reduce(0, +) / Double(points.count)
        return points.map { (day: $0.day, value: $0.value - mean) }
    }

    /// The newest value with its unit, or a dash.
    static func latest(_ metric: HealthMetric, _ series: [MetricDay]) -> (value: String, unit: String) {
        guard let last = points(metric, series).last else { return ("–", "") }
        return value(metric, last.value)
    }

    /// Smallest padding above and below a chart's line, in display units.
    static func minimumPad(_ metric: HealthMetric) -> Double {
        switch metric {
        case .wristTemperature, .stairAscent, .stairDescent, .runningStride, .stepLength, .stateOfMind: 0.05
        case .walkingSpeed, .runningSpeed, .respiratoryRate, .effort, .breathingDisturbances, .verticalOscillation: 0.3
        default: 1
        }
    }

    static func value(_ metric: HealthMetric, _ v: Double) -> (value: String, unit: String) {
        func n(_ x: Double, _ digits: Int) -> String {
            x.formatted(.number.precision(.fractionLength(digits)).locale(MeFormat.locale))
        }
        let count = String(localized: "st", table: "Me")
        return switch metric {
        case .walkingHeartRate, .heartRateRecovery: (n(v, 0), "bpm")
        case .cardioFitness: (n(v, 1), "ml/kg/min")
        case .bloodOxygen, .afibBurden, .walkingAsymmetry, .walkingSteadiness: (n(v, 0), "%")
        case .doubleSupport: (n(v, 1), "%")
        case .respiratoryRate: (n(v, 1), "/min")
        case .wristTemperature: ((v >= 0.005 ? "+" : "") + n(v, 2), "°C")
        case .breathingDisturbances: (n(v, 1), "/h")
        case .exerciseMinutes, .standMinutes, .moveMinutes, .daylight, .mindfulMinutes: (n(v, 0), "min")
        case .standHours: (n(v, 0), "h")
        case .flightsClimbed: (n(v, 0), String(localized: "våningar", table: "Me"))
        case .restingEnergy: (n(v, 0), "kcal")
        case .effort: (n(v, 1), "MET")
        case .walkingSpeed, .runningSpeed: (n(v * 3.6, 1), "km/h")
        case .stepLength: (n(v * 100, 0), "cm")
        case .stairAscent, .stairDescent: (n(v, 2), "m/s")
        case .sixMinuteWalk, .swimmingDistance: (n(v, 0), "m")
        case .runningPower: (n(v, 0), "W")
        case .runningStride: (n(v, 2), "m")
        case .verticalOscillation: (n(v, 1), "cm")
        case .groundContact: (n(v, 0), "ms")
        case .cyclingDistance: (n(v / 1000, 1), "km")
        case .environmentalSound, .headphoneSound: (n(v, 0), "dB")
        case .loudEnvironment, .loudHeadphones, .highHeartRate, .lowHeartRate, .irregularRhythm,
             .breathingNotification, .lowCardioFitness: (n(v, 0), count)
        case .stateOfMind: (mood(v), "")
        case .bodyMass: (n(v, 1), "kg")
        }
    }

    /// A value-axis label: the number alone.
    static func axis(_ metric: HealthMetric, _ v: Double) -> String {
        metric == .stateOfMind ? v.formatted(.number.precision(.fractionLength(1)).locale(MeFormat.locale)) : value(metric, v).value
    }

    /// Health's own scale for a logged mood, from its valence (-1 to 1).
    static func mood(_ valence: Double) -> String {
        switch valence {
        case ..<(-0.6): String(localized: "Mycket obehagligt", table: "Me")
        case ..<(-0.2): String(localized: "Obehagligt", table: "Me")
        case ...0.2: String(localized: "Neutralt", table: "Me")
        case ...0.6: String(localized: "Behagligt", table: "Me")
        default: String(localized: "Mycket behagligt", table: "Me")
        }
    }
}
