import LugnDesign
import LugnKit
import SwiftUI

/// Rutiner: the schedule by day (the wake and the server's coming runs),
/// Godnatt or God morgon as one tap, and the pages where routines are
/// changed. The server has no command to create a routine, so there is no
/// "Ny rutin" here.
struct RoutinesTab: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openDevice) private var openDevice

    var body: some View {
        if let room = store.snapshot {
            let items = RoutineAgenda.items(room)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ShellSectionTitle(Text("Schema"))
                        .frame(height: 44)
                        .padding(.top, 4)
                    if items.isEmpty {
                        (room.routines == nil ? Text("Servern har inga rutiner.") : Text("Inget planerat just nu."))
                            .lugnStyle(LugnTextStyle.ui(15, line: 20, tracking: 0, relativeTo: .subheadline))
                            .foregroundStyle(LugnColor.ink2)
                            .padding(.vertical, 12)
                    }
                    ForEach(Array(RoutinesTab.days(items).enumerated()), id: \.element.day) { _, group in
                        Text(verbatim: group.day)
                            .lugnStyle(LugnTextStyle.ui(15, line: 20, tracking: 0, weight: .medium, relativeTo: .subheadline))
                            .foregroundStyle(LugnColor.ink2)
                            .padding(.top, 16)
                            .padding(.bottom, 6)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(Array(group.items.enumerated()), id: \.element.id) { index, item in
                            Occurrence(item: item, wake: item.id == "wake" ? room.wake : nil, first: index == 0)
                        }
                    }
                    if let bedtime = room.routines?.bedtime {
                        BedtimeRow(room: room, bedtime: bedtime)
                            .padding(.top, 18)
                    }
                    VStack(spacing: 0) {
                        let rows = RoutinesTab.routes(room)
                        ForEach(Array(rows.enumerated()), id: \.element.route) { index, row in
                            RouteRow(symbol: row.symbol, title: row.title, detail: row.detail, first: index == 0) { openDevice(row.route) }
                        }
                    }
                    .padding(.top, 14)
                }
                .padding(.horizontal, ShellMetrics.gutter)
                .padding(.bottom, 14)
            }
            .scrollIndicators(.hidden)
        }
    }

    struct Day {
        var day: String
        var items: [RoutineAgenda.Item]
    }

    /// Runs grouped by the day they fall on, skipped ones last.
    static func days(_ items: [RoutineAgenda.Item], now: Date = Date()) -> [Day] {
        var days: [Day] = []
        for item in items.filter({ !$0.skipped }) {
            let day = RoutineAgenda.day(item.at, now: now)
            if let index = days.firstIndex(where: { $0.day == day }) {
                days[index].items.append(item)
            } else {
                days.append(Day(day: day, items: [item]))
            }
        }
        let skipped = items.filter(\.skipped)
        if !skipped.isEmpty { days.append(Day(day: String(localized: "Hoppas över"), items: skipped)) }
        return days
    }

    struct Route {
        var route: DeviceRoute
        var symbol: String
        var title: Text
        var detail: Text?
    }

    /// Where routines are changed, from what the server offers.
    static func routes(_ room: StateView) -> [Route] {
        var rows: [Route] = []
        if room.wake != nil {
            rows.append(Route(route: .wake, symbol: "alarm", title: Text("Väckning"), detail: Text("Veckoschema, ljus och musik")))
        }
        if room.routines?.bedtime != nil {
            rows.append(Route(route: .routine(.bedtimeNight), symbol: "moon", title: Text("Godnatt"), detail: Text("Kvällens nedtoning och morgonen")))
        }
        if let routines = room.routines {
            for routine in OtherRoutines.list(routines) {
                rows.append(Route(route: .routine(routine.id), symbol: "clock.arrow.circlepath", title: Text(verbatim: routine.name), detail: routine.running ? Text("Pågår") : nil))
            }
        }
        if room.settings?.window != nil {
            rows.append(Route(route: .windowLighting, symbol: "window.casement", title: Text("Fönsterljus"), detail: Text("Schema och slinga")))
        }
        for item in room.switches ?? [] {
            rows.append(Route(route: .switchDevice(item.id), symbol: "powerplug", title: Text(verbatim: item.name), detail: Text("Uttag och timer")))
        }
        return rows
    }
}

/// One run: the time, large, the name and what it does; a tap opens it.
/// The wake can be skipped once from here.
private struct Occurrence: View {
    @Environment(\.openDevice) private var openDevice
    let item: RoutineAgenda.Item
    let wake: WakeView?
    let first: Bool

    var body: some View {
        HStack(spacing: 10) {
            Button { openDevice(item.route) } label: {
                HStack(spacing: 9) {
                    Text(verbatim: item.time)
                        .lugnStyle(LugnTextStyle.ui(21, line: 25, tracking: -0.5, relativeTo: .title3, digits: true))
                        .foregroundStyle(item.skipped ? LugnColor.ink2 : LugnColor.ink)
                        .frame(minWidth: 62, alignment: .leading)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: item.name)
                            .lugnStyle(LugnTextStyle.ui(17, line: 21, tracking: -0.3, weight: .medium, relativeTo: .body))
                            .foregroundStyle(LugnColor.ink)
                        Occurrence.detail(item, wake: wake)
                            .lugnStyle(LugnTextStyle.ui(13, line: 17, tracking: 0, relativeTo: .caption))
                            .foregroundStyle(LugnColor.ink2)
                    }
                    .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            .buttonStyle(PressDownButtonStyle(scale: 0.985))
            if let wake {
                WakeSkipToggle(wake: wake)
            } else {
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .semibold)).foregroundStyle(LugnColor.ink2)
            }
        }
        .frame(minHeight: 74)
        .overlay(alignment: .top) {
            if !first { Rectangle().fill(LugnColor.line).frame(height: 1) }
        }
    }

    static func detail(_ item: RoutineAgenda.Item, wake: WakeView?) -> Text {
        if item.running { return Text("Pågår") }
        if item.skipped { return Text("Nästa gång hoppas över") }
        switch item.kind {
        case .wake:
            guard let next = wake?.next else { return Text("Väckning") }
            let start = next.mode == .auto ? Text("Gradvis ljus från \(LugnFormat.clock(next.startAt))") : Text("God morgon-knappen")
            return next.music ? Text("\(start) och musik") : start
        case .morning: return Text("Planerad av Godnatt")
        case .routine(.goodNight): return Text("Godnatt")
        case .routine(.goodMorning): return Text("God morgon")
        case .routine: return Text("Rutin")
        }
    }
}

/// Godnatt (it asks about the morning first) or God morgon while offered;
/// while Godnatt runs, its page.
private struct BedtimeRow: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openDevice) private var openDevice
    let room: StateView
    let bedtime: BedtimeView
    @State private var asks = false

    var body: some View {
        let generation = room.routines?.generation
        let running = Bedtime.isRunning(room)
        let morning = bedtime.ready != nil && bedtime.morningAvailable
        Button {
            if morning {
                Bedtime.send(.morning, generation: generation, store: store)
            } else if running {
                openDevice(.routine(.bedtimeNight))
            } else {
                asks = true
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: morning ? "sunrise.fill" : running ? "moon.zzz.fill" : "moon.fill")
                    .font(.system(size: 18))
                (morning ? Text("God morgon") : running ? Text("Godnatt pågår") : Text("Godnatt"))
                    .lugnStyle(LugnTextStyle.ui(16, line: 20, tracking: 0, weight: .semibold, relativeTo: .callout))
                PhaseGlyph(command: store.pending(.bedtime))
            }
            .foregroundStyle(LugnColor.page)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(LugnColor.ink, in: .rect(cornerRadius: 15, style: .continuous))
        }
        .buttonStyle(PressDownButtonStyle())
        .disabled(generation == nil || !(bedtime.nightAvailable || running || morning) || store.connection.isOffline)
        .bedtimeDialog(isPresented: $asks, bedtime: bedtime, generation: generation)
        .sensoryFeedback(.impact(weight: .medium), trigger: store.pending(.bedtime)?.id)
    }
}
