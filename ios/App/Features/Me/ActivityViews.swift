import LugnDesign
import LugnSelf
import SwiftUI

// MARK: Overview cards

/// Today's steps and the week behind them.
struct StepsCard: View {
    @Environment(SelfStore.self) private var store

    private var week: [DayActivity] {
        let start = store.calendar.date(byAdding: .day, value: -6, to: store.calendar.startOfDay(for: store.now)) ?? store.now
        return store.snapshot.days.filter { $0.day >= start }
    }

    var body: some View {
        MeCard {
            MeCardHeader(title: Text("Steg", tableName: "Me"), symbol: "figure.walk", tint: MeColor.activity)
            if let today = store.today, let steps = today.steps, steps > 0 {
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: MeFormat.integer(steps))
                        .lugnStyle(.titleVoice)
                        .foregroundStyle(LugnColor.ink)
                    if let distance = today.distance {
                        Text(verbatim: MeFormat.kilometres(distance)).lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                    }
                }
                WeekBars(days: week, today: store.calendar.startOfDay(for: store.now))
                    .frame(height: 34)
            } else {
                Text(verbatim: "–").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink3)
                MeNote(text: Text("Inga steg i dag", tableName: "Me"))
            }
        }
    }
}

/// Seven small bars, today in full colour. Plain shapes: decoration for
/// the number above it, not a chart VoiceOver should walk through.
struct WeekBars: View {
    let days: [DayActivity]
    let today: Date

    var body: some View {
        let top = max(days.compactMap(\.steps).max() ?? 0, 1)
        GeometryReader { proxy in
            HStack(alignment: .bottom, spacing: 0) {
                ForEach(days) { day in
                    Capsule()
                        .fill(day.day == today ? MeColor.activity : LugnColor.ink3.opacity(0.45))
                        .frame(width: 9, height: max(9, proxy.size.height * (day.steps ?? 0) / top))
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
        .accessibilityHidden(true)
    }
}

/// Resting heart rate and HRV, most recent day.
struct HeartCard: View {
    @Environment(SelfStore.self) private var store

    var body: some View {
        MeCard {
            MeCardHeader(title: Text("Puls", tableName: "Me"), symbol: "heart.fill", tint: MeColor.heart)
            if let heart = store.latestHeart {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(verbatim: heart.resting.map(MeFormat.integer) ?? "–")
                            .lugnStyle(.titleVoice)
                            .foregroundStyle(LugnColor.ink)
                        Text(verbatim: "bpm").lugnStyle(.label).foregroundStyle(LugnColor.ink2)
                    }
                    Text("vilopuls", tableName: "Me").lugnStyle(.value).foregroundStyle(LugnColor.ink2)
                }
                if let hrv = heart.variability {
                    MeStat(value: "\(MeFormat.integer(hrv)) ms", label: Text("HRV", tableName: "Me"), tint: MeColor.heart)
                }
            } else {
                Text(verbatim: "–").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink3)
                MeNote(text: Text("Kräver Apple Watch", tableName: "Me"))
            }
        }
    }
}

// MARK: Activity detail

struct ActivityDetail: View {
    @Environment(SelfStore.self) private var store
    @State private var range = Range.week

    enum Range: Hashable { case week, month }

    private var days: [DayActivity] {
        let count = range == .week ? 7 : 30
        let start = store.calendar.date(byAdding: .day, value: -(count - 1), to: store.calendar.startOfDay(for: store.now)) ?? store.now
        return store.snapshot.days.filter { $0.day >= start }
    }

    private var average: Double? {
        // Today is not over yet, so it stays out of the average.
        let counted = days.filter { !store.calendar.isDate($0.day, inSameDayAs: store.now) }.compactMap(\.steps).filter { $0 > 0 }
        guard !counted.isEmpty else { return nil }
        return counted.reduce(0, +) / Double(counted.count)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Picker(selection: $range) {
                    Text("Vecka", tableName: "Me").tag(Range.week)
                    Text("Månad", tableName: "Me").tag(Range.month)
                } label: {
                    Text("Period", tableName: "Me")
                }
                .pickerStyle(.segmented)

                stepsChart
                todayCard
                if !store.snapshot.workouts.isEmpty { workoutsCard }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .day)))
        .navigationTitle(Text("Aktivitet", tableName: "Me"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.appear(.full) }
    }

    private var stepsChart: some View {
        MeCard {
            HStack(alignment: .firstTextBaseline) {
                MeCardHeader(title: Text("Steg per dag", tableName: "Me"), symbol: "figure.walk", tint: MeColor.activity, opens: false)
                if let average {
                    Text("snitt \(MeFormat.integer(average))", tableName: "Me")
                        .lugnStyle(.value)
                        .foregroundStyle(LugnColor.ink2)
                        .fixedSize()
                }
            }
            if days.contains(where: { ($0.steps ?? 0) > 0 }) {
                let top = max(days.compactMap(\.steps).max() ?? 0, average ?? 0)
                BarChart(
                    bars: days.enumerated().map { index, day in
                        BarChart.Bar(
                            id: index,
                            parts: [(day.steps ?? 0, MeColor.activity)],
                            label: label(day.day, index: index),
                            dimmed: !store.calendar.isDate(day.day, inSameDayAs: store.now)
                        )
                    },
                    ticks: Plot.ticks(0, top),
                    ratio: range == .week ? 0.5 : 0.7,
                    rule: average,
                    tickLabel: { $0 >= 1000 ? "\(MeFormat.thousands($0))" : MeFormat.integer($0) }
                )
                .frame(height: 200)
                .accessibilityLabel(Text("Steg per dag", tableName: "Me"))
                .accessibilityValue(Text(verbatim: average.map { "snitt \(MeFormat.integer($0))" } ?? ""))
            } else {
                MeNote(text: Text("Inga steg registrerade. Steg kommer från Hälsa, eller från telefonens rörelsesensor om du tillåter Rörelse.", tableName: "Me"))
            }
            if days.contains(where: { $0.source == .motion }) {
                MeNote(text: Text("Steg från telefonens rörelsesensor.", tableName: "Me"))
            }
        }
    }

    /// Weekdays for a week; a date every seventh day for a month.
    private func label(_ day: Date, index: Int) -> String? {
        if range == .week { return MeFormat.weekdayNarrow(day) }
        return (days.count - 1 - index) % 7 == 3 ? MeFormat.dayMonth(day) : nil
    }

    private var todayCard: some View {
        let today = store.today
        return MeCard {
            MeCardHeader(title: Text("I dag", tableName: "Me"), symbol: "sun.max.fill", tint: MeColor.activity, opens: false)
            HStack(spacing: 0) {
                MeStat(value: today?.steps.map(MeFormat.integer) ?? "–", label: Text("steg", tableName: "Me"))
                    .frame(maxWidth: .infinity, alignment: .leading)
                MeStat(value: today?.distance.map(MeFormat.kilometres) ?? "–", label: Text("sträcka", tableName: "Me"))
                    .frame(maxWidth: .infinity, alignment: .leading)
                MeStat(value: today?.activeEnergy.map { "\(MeFormat.integer($0)) kcal" } ?? "–", label: Text("aktiv energi", tableName: "Me"))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var workoutsCard: some View {
        MeCard {
            MeCardHeader(title: Text("Träningspass", tableName: "Me"), symbol: "figure.run", tint: MeColor.activity, opens: false)
            ForEach(store.snapshot.workouts.prefix(8)) { workout in
                HStack(spacing: 12) {
                    Image(systemName: MeCopy.workoutSymbol(workout.kind))
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(MeColor.activity)
                        .frame(width: 30, height: 30)
                        .background(MeColor.activity.opacity(0.14), in: .circle)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(MeCopy.workout(workout.kind)).lugnStyle(.label).foregroundStyle(LugnColor.ink)
                        Text(verbatim: MeFormat.shortDay(workout.start)).lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 0) {
                        Text(verbatim: MeFormat.duration(workout.duration)).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                        if let distance = workout.distance {
                            Text(verbatim: MeFormat.kilometres(distance)).lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                        } else if let energy = workout.energy {
                            Text(verbatim: "\(MeFormat.integer(energy)) kcal").lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

// MARK: Heart detail

struct HeartDetail: View {
    @Environment(SelfStore.self) private var store

    private var resting: [(Date, Double)] { store.snapshot.heart.compactMap { d in d.resting.map { (d.day, $0) } } }
    private var variability: [(Date, Double)] { store.snapshot.heart.compactMap { d in d.variability.map { (d.day, $0) } } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if resting.isEmpty && variability.isEmpty && store.snapshot.heartToday.isEmpty {
                    MeCard {
                        Text("Ingen puls", tableName: "Me").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                        MeNote(text: Text("Puls, vilopuls och HRV mäts av Apple Watch eller en pulsmätare som skriver till Hälsa.", tableName: "Me"))
                    }
                }
                if !store.snapshot.heartToday.isEmpty { todayCard }
                if !resting.isEmpty {
                    trendCard(title: Text("Vilopuls", tableName: "Me"), unit: "bpm", values: resting)
                }
                if !variability.isEmpty {
                    trendCard(title: Text("HRV", tableName: "Me"), unit: "ms", values: variability)
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .day)))
        .navigationTitle(Text("Puls", tableName: "Me"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.appear(.full) }
    }

    private var weekMarks: [Date] {
        let today = store.calendar.startOfDay(for: store.now)
        return [28, 21, 14, 7].compactMap { store.calendar.date(byAdding: .day, value: -$0, to: today) }
    }

    private var todayCard: some View {
        let hours = store.snapshot.heartToday
        let low = hours.map(\.low).min() ?? 0
        let high = hours.map(\.high).max() ?? 0
        return MeCard {
            MeCardHeader(title: Text("I dag", tableName: "Me"), symbol: "heart.fill", tint: MeColor.heart, opens: false)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: "\(MeFormat.integer(low))–\(MeFormat.integer(high))").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
                Text(verbatim: "bpm").lugnStyle(.label).foregroundStyle(LugnColor.ink2)
            }
            RangeChart(
                spans: hours.map { RangeChart.Span(hour: $0.hour.timeIntervalSince(store.calendar.startOfDay(for: store.now)) / 3600, low: $0.low, high: $0.high) },
                colour: MeColor.heart
            )
            .frame(height: 170)
            .accessibilityLabel(Text("Puls per timme i dag", tableName: "Me"))
            .accessibilityValue(Text(verbatim: "\(MeFormat.integer(low))–\(MeFormat.integer(high)) bpm"))
        }
    }

    private func trendCard(title: Text, unit: String, values: [(Date, Double)]) -> some View {
        let latest = values.last?.1
        let mean = values.map(\.1).reduce(0, +) / Double(max(values.count, 1))
        return MeCard {
            MeCardHeader(title: title, symbol: "waveform.path.ecg", tint: MeColor.heart, opens: false)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: latest.map(MeFormat.integer) ?? "–").lugnStyle(.titleVoice).foregroundStyle(LugnColor.ink)
                Text(verbatim: unit).lugnStyle(.label).foregroundStyle(LugnColor.ink2)
                Spacer()
                Text("snitt \(MeFormat.integer(mean))", tableName: "Me").lugnStyle(.value).foregroundStyle(LugnColor.ink2)
            }
            // Weekly marks counted back from today, none at the right edge.
            TrendChart(values: values.map { (day: $0.0, value: $0.1) }, marks: weekMarks, colour: MeColor.heart)
                .accessibilityLabel(title)
                .accessibilityValue(Text(verbatim: "\(latest.map(MeFormat.integer) ?? "–") \(unit)"))
            .frame(height: 150)
        }
    }
}
