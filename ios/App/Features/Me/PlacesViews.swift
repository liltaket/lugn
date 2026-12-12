import LugnDesign
import LugnSelf
import MapKit
import SwiftUI

// MARK: Colours per place

/// Named places get a colour by how much time you spend there; unnamed
/// places stay grey until named.
struct PlaceTints {
    private var tints: [UUID: Color] = [:]

    @MainActor init(_ book: PlaceBook) {
        let ranked = book.history.time(in: book.lastDays(30), now: book.now).map(\.place).filter { $0.name != nil }
        for (index, place) in ranked.enumerated() {
            tints[place.id] = MeColor.placeTints[index % MeColor.placeTints.count]
        }
    }

    subscript(_ id: UUID?) -> Color {
        id.flatMap { tints[$0] } ?? MeColor.unnamedPlace
    }
}

// MARK: Day ribbon

/// The day from 00 to 24 as one strip, each stay in its place's colour.
/// The part after now is an empty track.
struct DayRibbon: View {
    let visits: [Visit]
    let day: DateInterval
    let now: Date
    let tints: PlaceTints

    var body: some View {
        Canvas { context, size in
            let span = day.duration
            let radius = size.height / 2
            context.fill(Path(roundedRect: CGRect(origin: .zero, size: size), cornerRadius: radius), with: .color(LugnColor.inkWash))
            for visit in visits {
                guard let arrival = visit.arrival else { continue }
                let start = max(arrival, day.start)
                let end = min(visit.departure ?? now, now, day.end)
                guard end > start else { continue }
                let x0 = CGFloat(start.timeIntervalSince(day.start) / span) * size.width
                let x1 = CGFloat(end.timeIntervalSince(day.start) / span) * size.width
                let rect = CGRect(x: x0, y: 0, width: max(x1 - x0, 2), height: size.height)
                context.fill(Path(roundedRect: rect, cornerRadius: min(radius, rect.width / 2)), with: .color(tints[visit.placeID]))
            }
            if day.contains(now) {
                let x = CGFloat(now.timeIntervalSince(day.start) / span) * size.width
                context.fill(Path(CGRect(x: x - 0.75, y: -3, width: 1.5, height: size.height + 6)), with: .color(LugnColor.ink))
            }
        }
        .accessibilityHidden(true)
    }
}

/// "00 06 12 18 24" under a ribbon.
struct RibbonScale: View {
    var body: some View {
        HStack {
            ForEach(["00", "06", "12", "18", "24"], id: \.self) { label in
                Text(verbatim: label).accessibilityHidden(true)
                if label != "24" { Spacer() }
            }
        }
        .lugnStyle(.caption)
        .foregroundStyle(LugnColor.ink3)
        .accessibilityElement(children: .ignore)
        .accessibilityHidden(true)
    }
}

// MARK: Overview card

struct PlacesCard: View {
    @Environment(PlaceBook.self) private var book
    @Environment(SelfStore.self) private var store
    @Environment(\.visitMonitor) private var monitor

    var body: some View {
        if let monitor, !monitor.isOn || monitor.access == .notAsked {
            PermissionCard(
                symbol: "mappin.and.ellipse",
                tint: MeColor.places,
                title: Text("Platser", tableName: "Me"),
                message: Text("Kommer ihåg var du stannar. Sparas bara på telefonen.", tableName: "Me"),
                action: Text("Kom ihåg platser", tableName: "Me")
            ) { monitor.turnOn() }
        } else if let monitor, monitor.access == .denied || monitor.access == .unavailable {
            PermissionCard(
                symbol: "location.slash",
                tint: MeColor.places,
                title: Text("Platser", tableName: "Me"),
                message: Text("Lugn får inte använda platstjänster.", tableName: "Me"),
                action: Text("Öppna Inställningar", tableName: "Me")
            ) { openAppSettings() }
        } else {
            NavigationLink(value: MeRoute.places) { content }
                .buttonStyle(.plain)
        }
    }

    private var content: some View {
        let today = book.day()
        let tints = PlaceTints(book)
        let times = book.history.time(in: today, now: book.now)
        return MeCard {
            MeCardHeader(title: Text("Platser", tableName: "Me"), symbol: "mappin.and.ellipse", tint: MeColor.places)
            if let current = book.history.current, let arrival = current.arrival {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    MeCopy.placeName(book.history.place(current.placeID))
                        .lugnStyle(.titleVoice)
                        .foregroundStyle(LugnColor.ink)
                    Text("sedan \(MeFormat.time(arrival))", tableName: "Me")
                        .lugnStyle(.value)
                        .foregroundStyle(LugnColor.ink2)
                }
            }
            if times.isEmpty {
                MeNote(text: Text("Inga besök i dag. Ett besök märks när du stannat en stund någonstans.", tableName: "Me"))
            } else {
                VStack(spacing: 6) {
                    DayRibbon(visits: book.history.visits(in: today, now: book.now), day: today, now: book.now, tints: tints)
                        .frame(height: 14)
                    RibbonScale()
                }
                HStack(spacing: 0) {
                    ForEach(times.prefix(3), id: \.place.id) { entry in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 5) {
                                Circle().fill(tints[entry.place.id]).frame(width: 7, height: 7).accessibilityHidden(true)
                                MeCopy.placeName(entry.place).lugnStyle(.caption).foregroundStyle(LugnColor.ink3).lineLimit(1)
                            }
                            Text(verbatim: MeFormat.duration(entry.seconds)).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            if let monitor, monitor.access == .whileUsing {
                Divider().overlay(LugnColor.line)
                HStack {
                    MeNote(text: Text("Bara medan appen är öppen", tableName: "Me"))
                    Spacer()
                    Button { monitor.askForAlways() } label: { Text("Tillåt alltid", tableName: "Me") }
                        .buttonStyle(.glass)
                        .controlSize(.small)
                }
            }
        }
    }
}

// MARK: Detail

struct PlacesDetail: View {
    @Environment(PlaceBook.self) private var book
    @Environment(\.visitMonitor) private var monitor
    @State private var renaming: Place?
    @State private var draft = ""

    var body: some View {
        let tints = PlaceTints(book)
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                map(tints)
                if let home = book.likelyHome { homeSuggestion(home) }
                todayCard(tints)
                weekCard(tints)
                MeNote(text: Text("Besök sparas i 60 dagar, bara på telefonen.", tableName: "Me"))
                    .padding(.horizontal, 4)
            }
            .padding(.horizontal, Space.gutter)
            .padding(.bottom, Space.x4)
        }
        .fadesUnderBar()
        .lugnBackground(.sky(SkyState(phase: .day)))
        .navigationTitle(Text("Platser", tableName: "Me"))
        .navigationBarTitleDisplayMode(.inline)
        .alert(Text("Namnge plats", tableName: "Me"), isPresented: renamingShown) {
            TextField(text: $draft) { Text("Namn", tableName: "Me") }
            Button { save() } label: { Text("Spara", tableName: "Me") }
            Button(role: .cancel) { renaming = nil } label: { Text("Avbryt", tableName: "Me") }
        }
    }

    private var renamingShown: Binding<Bool> {
        Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })
    }

    private func rename(_ place: Place) {
        draft = place.name ?? ""
        renaming = place
    }

    private func save() {
        if let renaming { book.rename(renaming.id, to: draft) }
        renaming = nil
    }

    private var mappedPlaces: [Place] {
        let used = Set(book.history.visits.compactMap(\.placeID))
        return book.history.places.filter { used.contains($0.id) }
    }

    @ViewBuilder private func map(_ tints: PlaceTints) -> some View {
        if !mappedPlaces.isEmpty {
            Map(initialPosition: .automatic) {
                ForEach(mappedPlaces) { place in
                    Annotation(coordinate: CLLocationCoordinate2D(latitude: place.center.latitude, longitude: place.center.longitude)) {
                        PlaceMarker(place: place)
                            .foregroundStyle(.white)
                            .frame(width: 30, height: 30)
                            .background(tints[place.id], in: .circle)
                            .overlay { Circle().strokeBorder(.white.opacity(0.8), lineWidth: 2) }
                    } label: {
                        MeCopy.placeName(place)
                    }
                }
            }
            .mapStyle(.standard(emphasis: .muted, pointsOfInterest: .excludingAll))
            .frame(height: 300)
            .clipShape(.rect(cornerRadius: Radius.tile, style: .continuous))
            .accessibilityLabel(Text("Karta över dina platser", tableName: "Me"))
        }
    }

    private func homeSuggestion(_ place: Place) -> some View {
        MeCard {
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: "house.fill")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(MeColor.places)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Är det här hemma?", tableName: "Me").lugnStyle(.name).foregroundStyle(LugnColor.ink)
                    MeNote(text: Text("Du sover oftast här.", tableName: "Me"))
                }
            }
            HStack {
                Button { book.rename(place.id, to: String(localized: "Hem", table: "Me")) } label: {
                    Text("Kalla den Hem", tableName: "Me")
                        .fontWeight(.semibold)
                        .foregroundStyle(MeColor.places)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.glass)
                Button { rename(place) } label: {
                    Text("Annat namn", tableName: "Me").frame(maxWidth: .infinity)
                }
                .buttonStyle(.glass)
            }
            .controlSize(.large)
        }
    }

    private func todayCard(_ tints: PlaceTints) -> some View {
        let today = book.day()
        let visits = book.history.visits(in: today, now: book.now)
        return MeCard {
            MeCardHeader(title: Text("I dag", tableName: "Me"), symbol: "clock", tint: MeColor.places, opens: false)
            VStack(spacing: 6) {
                DayRibbon(visits: visits, day: today, now: book.now, tints: tints)
                    .frame(height: 14)
                RibbonScale()
            }
            if visits.isEmpty {
                MeNote(text: Text("Inga besök i dag.", tableName: "Me"))
            }
            ForEach(visits) { visit in
                visitRow(visit, tints: tints, day: today)
            }
        }
    }

    private func visitRow(_ visit: Visit, tints: PlaceTints, day: DateInterval) -> some View {
        let place = book.history.place(visit.placeID)
        let arrival: String = if let a = visit.arrival {
            a < day.start ? String(localized: "i går \(MeFormat.time(a))", table: "Me") : MeFormat.time(a)
        } else {
            "–"
        }
        return Button {
            if let place { rename(place) }
        } label: {
            HStack(spacing: 10) {
                Capsule().fill(tints[visit.placeID]).frame(width: 4, height: 30).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    MeCopy.placeName(place).lugnStyle(.label).foregroundStyle(LugnColor.ink)
                    if let departure = visit.departure {
                        Text(verbatim: "\(arrival) – \(MeFormat.time(departure))").lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                    } else {
                        Text("sedan \(arrival)", tableName: "Me").lugnStyle(.caption).foregroundStyle(LugnColor.ink3)
                    }
                }
                Spacer()
                Text(verbatim: MeFormat.duration(visit.overlap(with: day, now: book.now)))
                    .lugnStyle(.valueStrong)
                    .foregroundStyle(LugnColor.ink)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint(Text("Byt namn på platsen", tableName: "Me"))
    }

    private func weekCard(_ tints: PlaceTints) -> some View {
        let week = book.history.time(in: book.lastDays(7), now: book.now)
        return MeCard {
            MeCardHeader(title: Text("Sju dagar", tableName: "Me"), symbol: "calendar", tint: MeColor.places, opens: false)
            if week.isEmpty {
                MeNote(text: Text("Inga besök än. iOS märker ett besök när du stannat en stund någonstans.", tableName: "Me"))
            }
            ForEach(week, id: \.place.id) { entry in
                Button { rename(entry.place) } label: {
                    HStack(spacing: 10) {
                        Circle().fill(tints[entry.place.id]).frame(width: 9, height: 9).accessibilityHidden(true)
                        MeCopy.placeName(entry.place)
                            .lugnStyle(.label)
                            .foregroundStyle(entry.place.name == nil ? LugnColor.ink2 : LugnColor.ink)
                        Spacer()
                        Text(verbatim: MeFormat.duration(entry.seconds)).lugnStyle(.valueStrong).foregroundStyle(LugnColor.ink)
                        Image(systemName: "pencil")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(LugnColor.ink3)
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: Space.hit)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint(Text("Byt namn på platsen", tableName: "Me"))
            }
        }
    }
}

/// A named place shows its initial; an unnamed one a pin.
private struct PlaceMarker: View {
    let place: Place

    var body: some View {
        if let initial = place.name?.first {
            Text(verbatim: String(initial).uppercased())
                .font(.system(size: 14, weight: .bold, design: .rounded))
        } else {
            Image(systemName: "mappin").font(.system(size: 13, weight: .bold))
        }
    }
}
