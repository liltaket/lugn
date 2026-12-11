import LugnDesign
import LugnSelf
import SwiftUI

// MARK: Band

/// The night as one strip: four lanes (awake on top, deep at the bottom),
/// each stage a block. Drawn once; nothing animates.
struct SleepBand: View {
    let period: SleepPeriod

    var body: some View {
        Canvas { context, size in
            guard let first = period.segments.first?.start, let last = period.segments.last?.end else { return }
            let span = last.timeIntervalSince(first)
            guard span > 0 else { return }
            let lanes = period.hasStages ? 4.0 : 2.0
            let gap: CGFloat = 3
            let laneHeight = (size.height - gap * (lanes - 1)) / lanes
            for segment in period.segments {
                let x0 = CGFloat(segment.start.timeIntervalSince(first) / span) * size.width
                let x1 = CGFloat(segment.end.timeIntervalSince(first) / span) * size.width
                let lane = Self.lane(segment.stage, staged: period.hasStages)
                let rect = CGRect(x: x0, y: CGFloat(lane) * (laneHeight + gap), width: max(x1 - x0, 1.5), height: laneHeight)
                context.fill(Path(roundedRect: rect, cornerRadius: min(3, laneHeight / 2)), with: .color(MeColor.stage(segment.stage)))
            }
        }
        .accessibilityElement()
        .accessibilityLabel(Text("Sömnstadier under natten", tableName: "Me"))
    }

    static func lane(_ stage: SleepStage, staged: Bool) -> Int {
        guard staged else { return stage == .awake ? 0 : 1 }
        switch stage {
        case .awake: return 0
        case .rem: return 1
        case .core, .unspecified: return 2
        case .deep: return 3
        }
    }
}

// MARK: Night band

/// The night as a strip of sky under the hypnogram: dusk where sleep began,
/// the deep of the night, dawn where it ended. Like Väckning's sunrise.
struct NightBand: View {
    let start: Date
    let end: Date
    let inBed: TimeInterval

    static let colours: [RGB] = [
        SkyPhase.dusk.stops.horizon.mix(SkyPhase.dusk.stops.mid, 0.45),
        SkyPhase.night.stops.mid,
        SkyPhase.night.stops.zenith,
        SkyPhase.night.stops.mid,
        SkyPhase.dawn.stops.horizon.mix(RGB(0xE0775A), 0.3),
    ]

    var body: some View {
        VStack(spacing: 6) {
            SkyBand(colours: Self.colours, stars: 0.8, height: 48) {
                HStack {
                    Label { Text(verbatim: MeFormat.time(start)) } icon: { Image(systemName: "moon.fill") }
                    Spacer(minLength: Space.x1)
                    Label { Text(verbatim: MeFormat.time(end)) } icon: { Image(systemName: "sunrise.fill") }
                }
                .lugnStyle(.valueStrong)
                .monospacedDigit()
                .foregroundStyle(.white)
                .labelStyle(NightBandLabelStyle())
                .padding(.horizontal, Space.x2)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Space.x1) {
                    Text("Somnade", tableName: "Me")
                    Spacer(minLength: 0)
                    Text("\(MeFormat.duration(inBed)) i sängen", tableName: "Me")
                    Spacer(minLength: 0)
                    Text("Vaknade", tableName: "Me")
                }
                Text("\(MeFormat.duration(inBed)) i sängen", tableName: "Me")
            }
            .lugnStyle(.caption)
            .foregroundStyle(LugnColor.ink3)
            .padding(.horizontal, Space.x2)
            .lineLimit(1)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Natten", tableName: "Me"))
        .accessibilityValue(Text("Somnade \(MeFormat.time(start)), vaknade \(MeFormat.time(end)), \(MeFormat.duration(inBed)) i sängen", tableName: "Me"))
    }
}

/// The icon a little smaller than the time, close beside it.
private struct NightBandLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.icon.imageScale(.small).opacity(0.85)
            configuration.title
        }
    }
}

// MARK: Overview card

struct SleepCard: View {
    @Environment(SelfStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicType

    var body: some View {
        MeCard(sky: .night, glow: [SkyPhase.dawn.stops.horizon]) {
            HStack {
                MeCardHeader(title: Text("Sömn", tableName: "Me"), symbol: "bed.double.fill", tint: MeColor.sleep)
            }
            .overlay(alignment: .trailing) {
                // Named when it is not this morning's night.
                if let night = store.lastNight, night.day != store.calendar.startOfDay(for: store.now) {
                    Text(verbatim: MeFormat.shortDay(night.day))
                        .lugnStyle(.caption)
                        .foregroundStyle(LugnColor.ink3)
                        .padding(.trailing, 22)
                }
            }
            if let night = store.lastNight, night.main.asleep > 0 {
                asleep(night.main)
            } else if let night = store.lastNight, night.main.timeInBed > 0 {
                inBedOnly(night.main)
            } else {
                Text("Ingen sömn i natt", tableName: "Me")
                    .lugnStyle(.name)
                    .foregroundStyle(LugnColor.ink)
                MeNote(text: Text("Sömn kommer från Apple Watch, sömnschemat eller en sömnapp i Hälsa.", tableName: "Me"))
            }
        }
    }

    @ViewBuilder private func asleep(_ period: SleepPeriod) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            DurationText(seconds: period.asleep)
            if let span = period.asleepSpan {
                Text(verbatim: "\(MeFormat.time(span.start)) – \(MeFormat.time(span.end))")
                    .lugnStyle(.value)
                    .foregroundStyle(LugnColor.ink2)
            }
        }
        SleepBand(period: period)
            .frame(height: 52)
            .padding(.vertical, 4)
        if period.hasStages {
            // Three columns do not fit accessibility sizes: one stage per line.
            let stages = dynamicType.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.x1)) : AnyLayout(HStackLayout(spacing: 0))
            stages {
                MeStat(value: MeFormat.duration(period.totals.deep), label: Text(MeCopy.stage(.deep)), tint: MeColor.deep)
                    .frame(maxWidth: .infinity, alignment: .leading)
                MeStat(value: MeFormat.duration(period.totals.rem), label: Text(MeCopy.stage(.rem)), tint: MeColor.rem)
                    .frame(maxWidth: .infinity, alignment: .leading)
                MeStat(value: MeFormat.duration(period.totals.awake), label: Text(MeCopy.stage(.awake)), tint: MeColor.awake)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else {
            MeStat(value: MeFormat.duration(period.timeInBed), label: Text("I sängen", tableName: "Me"))
        }
    }

    @ViewBuilder private func inBedOnly(_ period: SleepPeriod) -> some View {
        DurationText(seconds: period.timeInBed)
        Text("i sängen", tableName: "Me").lugnStyle(.value).foregroundStyle(LugnColor.ink2)
        MeNote(text: Text("Ingen sömn registrerad, bara tid i sängen. Sömn kräver Apple Watch eller en sömnapp.", tableName: "Me"))
    }
}

// MARK: Detail

struct SleepDetail: View {
    @Environment(SelfStore.self) private var store
    @State private var selectedDay: Date?

    private var nights: [SleepNight] { store.snapshot.nights }

    private var selected: SleepNight? {
        if let selectedDay, let night = nights.first(where: { $0.day == selectedDay }) { return night }
        return nights.last
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if nights.isEmpty {
                    MeCard {
                        Text("Inga nätter än", tableName: "Me").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                        MeNote(text: Text("Sömn kommer från Apple Watch, sömnschemat eller en sömnapp i Hälsa. Kolla också att Lugn får läsa Sömn i Hälsa.", tableName: "Me"))
                    }
                } else {
                    nightsChart
                    if let night = selected {
                        nightCard(night)
                        stagesCard(night.main)
                        if !night.naps.isEmpty { napsCard(night.naps) }
                    }
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .night)))
        .navigationTitle(Text("Sömn", tableName: "Me"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.appear(.full) }
    }

    private var nightsChart: some View {
        MeCard {
            MeCardHeader(title: Text("Två veckor", tableName: "Me"), symbol: "bed.double.fill", tint: MeColor.sleep, opens: false)
            BarChart(
                bars: nights.enumerated().map { index, night in
                    BarChart.Bar(
                        id: index,
                        parts: Self.stackOrder.map { (night.main.totals[$0] / 3600, MeColor.stage($0)) },
                        // Every other night is dated, counted back from the latest.
                        label: (nights.count - 1 - index) % 2 == 0 ? "\(store.calendar.component(.day, from: night.day))" : nil,
                        dimmed: night.day != selected?.day
                    )
                },
                ticks: [0, 4, 8],
                tickLabel: { "\(Int($0)) h" },
                onSelect: { selectedDay = nights[$0].day }
            )
            .frame(height: 168)
            .accessibilityLabel(Text("Sömn per natt, två veckor", tableName: "Me"))
            .accessibilityValue(Text(verbatim: selected.map { "\(MeFormat.shortDay($0.day)), \(MeFormat.duration($0.main.asleep))" } ?? ""))
            .accessibilityAdjustableAction { direction in
                guard let current = nights.firstIndex(where: { $0.day == selected?.day }) else { return }
                let next = direction == .increment ? current + 1 : current - 1
                if nights.indices.contains(next) { selectedDay = nights[next].day }
            }
        }
    }

    /// Deep at the bottom of each bar, awake not drawn.
    static let stackOrder: [SleepStage] = [.deep, .core, .unspecified, .rem]

    private func nightCard(_ night: SleepNight) -> some View {
        let period = night.main
        return MeCard {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: MeFormat.shortDay(night.day))
                    .lugnStyle(.rowTitle)
                    .foregroundStyle(LugnColor.ink2)
                Spacer()
                if let name = period.sourceName {
                    Text("Från \(name)", tableName: "Me").lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                }
            }
            DurationText(seconds: period.asleep > 0 ? period.asleep : period.timeInBed)
            hypnogram(period)
            if let span = period.asleepSpan {
                NightBand(start: span.start, end: span.end, inBed: period.timeInBed)
            } else {
                MeStat(value: MeFormat.duration(period.timeInBed), label: Text("I sängen", tableName: "Me"))
            }
        }
    }

    private func hypnogram(_ period: SleepPeriod) -> some View {
        // Lanes run awake (top) to deep (bottom); the colour legend below names them.
        let blocks = period.segments.map { segment in
            LaneChart.Block(start: segment.start, end: segment.end, lane: SleepBand.lane(segment.stage, staged: period.hasStages), colour: MeColor.stage(segment.stage))
        }
        return LaneChart(blocks: blocks, lanes: period.hasStages ? 4 : 2, marks: Self.evenHours(period, calendar: store.calendar))
            .frame(height: period.hasStages ? 150 : 90)
            .accessibilityLabel(Text("Sömnstadier under natten", tableName: "Me"))
    }

    /// Every second hour inside the night.
    static func evenHours(_ period: SleepPeriod, calendar: Calendar) -> [Date] {
        guard let first = period.segments.first?.start, let last = period.segments.last?.end,
              var hour = calendar.dateInterval(of: .hour, for: first)?.start else { return [] }
        var marks: [Date] = []
        while hour <= last {
            if hour >= first, calendar.component(.hour, from: hour) % 2 == 1 { marks.append(hour) }
            hour = hour.addingTimeInterval(3600)
        }
        return marks
    }

    private func stagesCard(_ period: SleepPeriod) -> some View {
        let stages: [SleepStage] = period.hasStages
            ? [.deep, .core, .rem, .awake] + (period.totals.unspecified > 0 ? [.unspecified] : [])
            : [.unspecified, .awake]
        let total = max(period.totals.asleep + period.totals.awake, 1)
        return MeCard {
            ForEach(stages, id: \.self) { stage in
                HStack {
                    Circle().fill(MeColor.stage(stage)).frame(width: 9, height: 9).accessibilityHidden(true)
                    Text(MeCopy.stage(stage)).lugnStyle(.label).foregroundStyle(LugnColor.ink)
                    Spacer()
                    Text(verbatim: MeFormat.duration(period.totals[stage])).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                    Text(verbatim: "\(Int((period.totals[stage] / total * 100).rounded())) %")
                        .lugnStyle(.value)
                        .foregroundStyle(LugnColor.ink3)
                        .frame(width: 48, alignment: .trailing)
                }
                .accessibilityElement(children: .combine)
            }
            if !period.hasStages {
                MeNote(text: Text("Sömnstadier kräver Apple Watch.", tableName: "Me"))
            }
        }
    }

    private func napsCard(_ naps: [SleepPeriod]) -> some View {
        MeCard {
            MeCardHeader(title: Text("Tupplurar", tableName: "Me"), symbol: "powersleep", tint: MeColor.sleep, opens: false)
            ForEach(naps, id: \.start) { nap in
                HStack {
                    Text(verbatim: MeFormat.time(nap.start)).lugnStyle(.label).foregroundStyle(LugnColor.ink)
                    Spacer()
                    Text(verbatim: MeFormat.duration(nap.asleep)).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                }
            }
        }
    }
}
