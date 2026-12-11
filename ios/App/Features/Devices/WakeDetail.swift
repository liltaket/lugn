import LugnDesign
import LugnKit
import SwiftUI

/// Väckning (`wake`): the next wake under a sunrise, the week as seven
/// chips, the sunrise itself, music, and the rarely changed rules behind
/// Mer.
///
/// Edits work like Fönsterljus: the page changes at once (the next wake is
/// worked out again on the phone, `WakeView.with`), the whole settings go
/// out with the generation they were read with (`settings.wake`), faders
/// save once they rest, and a refused write falls back to what the server
/// has. Hoppa över and Ångra (`settings.wakeSkip`, `settings.wakeUnskip`)
/// show at once the same way. All three go through the bedtime route the
/// Hubs use, so the Hubs and the panel follow.
struct WakeDetail: View {
    @Environment(RoomStore.self) private var store
    let wake: WakeView

    /// Edits not yet answered by the server.
    @State private var draft: WakeSettings?
    /// The draft that went out last.
    @State private var sent: WakeSettings?
    @State private var saveTask: Task<Void, Never>?
    /// A skip or its undo, shown until the server answers.
    @State private var skipEdit: SkipEdit?
    @State private var editingDay: DayEdit?
    @State private var showsMore = false

    enum SkipEdit: Equatable {
        case skip(String)
        case unskip(String)
    }

    struct DayEdit: Identifiable {
        let index: Int
        var id: Int { index }
    }

    private var write: SettingWrite? { store.settingWrite(.wake) }
    private var skipWrite: SettingWrite? { store.settingWrite(.wakeSkip) }
    private var saving: Bool { write?.isSaving == true }
    private var canEdit: Bool { store.canChangeSettings }

    /// The settings the controls show.
    private var settings: WakeSettings {
        if let draft { return draft }
        if saving, case let .wake(settings, _)? = write?.change { return settings }
        return wake.settings
    }

    /// The server's wake with the edits in flight laid over it.
    private var shown: WakeView {
        let now = Date()
        var view = settings == wake.settings ? wake : wake.with(settings, now: now)
        switch skipEdit {
        case let .skip(date)?: view = view.skipping(date, now: now)
        case let .unskip(date)?: view = view.unskipping(date, now: now)
        case nil: break
        }
        return view
    }

    var body: some View {
        let view = shown
        DetailPage {
            WakeHero(
                view: view,
                busy: skipEdit != nil || saving,
                canEdit: canEdit,
                skip: { if let date = view.next?.date { act(.skip(date)) } },
                undo: { if let date = view.next?.date { act(.unskip(date)) } }
            )
            weekSection(view)
            sunriseSection(view)
            musicSection(view)
            moreSection
        }
        .sheet(item: $editingDay) { day in
            WakeDayEditor(
                index: day.index,
                time: settings.time(on: day.index),
                suggestion: suggestedTime(for: day.index)
            ) { time, weekdays in
                edit { settings in
                    if weekdays, let time {
                        for index in 0..<5 { settings.set(day: index, to: time) }
                    } else {
                        settings.set(day: day.index, to: time)
                    }
                }
            }
        }
        .onChange(of: write?.phase) { _, phase in finished(phase) }
        .onChange(of: skipWrite?.phase) { _, phase in skipFinished(phase) }
        .safeAreaInset(edge: .bottom) {
            WakeWriteNote()
                .padding(.horizontal, Space.gutter)
                .padding(.bottom, Space.x1)
        }
        .animation(LugnMotion.ease, value: view)
    }

    // MARK: Week

    private func weekSection(_ view: WakeView) -> some View {
        let settings = view.settings
        let nextDay = view.upcoming.flatMap { $0.source == .scheduled ? WakeCalendar.noon($0.date).map(WakeCalendar.weekday) : nil }
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                SectionTitle(Text("Veckan"))
                Toggle(isOn: Binding(get: { settings.schedule.enabled }, set: { on in edit { $0.schedule.enabled = on } })) {
                    Text("Väck enligt veckan")
                }
                .labelsHidden()
                .disabled(!canEdit || !settings.hasDays)
            }
            HStack(spacing: 6) {
                ForEach(0..<7, id: \.self) { index in
                    WakeDayChip(
                        index: index,
                        time: settings.time(on: index),
                        enabled: settings.schedule.enabled,
                        isNext: index == nextDay
                    ) { editingDay = DayEdit(index: index) }
                    .disabled(!canEdit)
                }
            }
            let others = view.skipDates.filter { $0 != view.next?.date }
            ForEach(others, id: \.self) { date in
                HStack(spacing: 8) {
                    Image(systemName: "forward.end").lugnIcon(Icon.small).foregroundStyle(LugnColor.ink2)
                    Text("Hoppar över \(Text(verbatim: WakeText.dayName(date)))")
                        .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
                    Spacer()
                    Button { act(.unskip(date)) } label: { Text("Ångra").lugnStyle(.value) }
                        .tint(LugnColor.ember)
                        .disabled(!canEdit || skipEdit != nil)
                }
            }
            if !settings.hasDays {
                Text("Tryck på en dag för att välja en tid.")
                    .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
            }
        }
    }

    /// The time a day starts from: its own, a neighbour's, or 07:00.
    private func suggestedTime(for index: Int) -> String {
        settings.time(on: index)
            ?? (1..<7).lazy.compactMap { self.settings.time(on: (index + 7 - $0) % 7) }.first
            ?? "07:00"
    }

    // MARK: Sunrise

    private func sunriseSection(_ view: WakeView) -> some View {
        let settings = view.settings
        let light = settings.light
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Soluppgång"))
            SunriseStrip(settings: settings, occurrence: view.upcoming)
                .padding(.bottom, 4)
            PlainGroup {
                SettingMenuRow(
                    symbol: "sunrise",
                    name: Text("Morgonen"),
                    value: WakeText.mode(settings.mode),
                    options: WakeSettings.Mode.allCases.map { ($0, String(localized: WakeText.modeResource($0))) },
                    selected: settings.mode
                ) { mode in edit { $0.mode = mode } }
                if settings.mode == .auto {
                    SettingMenuRow(
                        symbol: "timer",
                        name: Text("Längd"),
                        value: WakeText.minutes(light.sunriseMinutes, zero: Text("Direkt")),
                        options: WakeChoices.sunrise(including: light.sunriseMinutes).map { ($0, WakeText.minutesLabel($0, zero: "Direkt")) },
                        selected: light.sunriseMinutes
                    ) { minutes in edit { $0.light.sunriseMinutes = minutes } }
                    SettingMenuRow(
                        symbol: "clock.arrow.circlepath",
                        name: Text("Fullt ljus"),
                        value: WakeText.timing(light.timing),
                        options: WakeSettings.Timing.allCases.map { ($0, String(localized: WakeText.timingResource($0))) },
                        selected: light.timing
                    ) { timing in edit { $0.light.timing = timing } }
                    SettingRow(symbol: "sun.max", name: Text("Ljusstyrka"), nameInControl: true) {
                        HStack(spacing: 10) {
                            Slider(
                                value: Binding(
                                    get: { Double(light.brightness) },
                                    set: { value in edit(settles: true) { $0.light.brightness = Int(value.rounded()) } }
                                ),
                                in: 1...100
                            ) { Text("Ljusstyrka") }
                            .tint(LugnColor.ember)
                            .frame(maxWidth: 150)
                            Text(verbatim: "\(light.brightness) %")
                                .lugnStyle(.value).monospacedDigit().foregroundStyle(LugnColor.ink2)
                                .frame(minWidth: 44, alignment: .trailing)
                        }
                    }
                    .accessibilityValue(Text(verbatim: "\(light.brightness) %"))
                    SettingMenuRow(
                        symbol: "thermometer.sun",
                        name: Text("Färgton"),
                        value: Text(verbatim: "\(light.colorTemperature) K"),
                        options: WakeChoices.kelvin(including: light.colorTemperature).map { ($0, WakeText.kelvinLabel($0)) },
                        selected: light.colorTemperature
                    ) { kelvin in edit { $0.light.colorTemperature = kelvin } }
                }
            }
            .disabled(!canEdit)
        }
    }

    // MARK: Music

    private func musicSection(_ view: WakeView) -> some View {
        let music = view.settings.music
        return VStack(alignment: .leading, spacing: 10) {
            SectionTitle(Text("Musik"))
            PlainGroup {
                SettingToggleRow(symbol: "music.note", name: Text("Spela musik"), isOn: music.enabled) { on in
                    edit { $0.music.enabled = on }
                }
                .disabled(!view.musicAvailable && !music.enabled)
                if music.enabled {
                    SettingMenuRow(
                        symbol: "play.circle",
                        name: Text("Startar"),
                        value: WakeText.musicStart(music),
                        options: WakeChoices.musicStarts(including: music).map { ($0, String(localized: WakeText.musicStartResource($0))) },
                        selected: WakeChoices.musicStart(music)
                    ) { choice in
                        edit {
                            $0.music.at = choice < 0 ? .sunrise : .wake
                            $0.music.offsetMinutes = max(0, choice)
                        }
                    }
                    SettingMenuRow(
                        symbol: "speaker.wave.2",
                        name: Text("Volym"),
                        value: WakeText.volume(music.volume),
                        options: WakeChoices.volumes(including: music.volume).map { ($0, String(localized: WakeText.volumeResource($0))) },
                        selected: WakeChoices.volumeKey(music.volume)
                    ) { key in edit { $0.music.volume = key == 0 ? nil : Double(key) / 100 } }
                }
            }
            .disabled(!canEdit)
            (view.musicAvailable ? Text("Spelar från den källa högtalaren har valt. Paus och tyst tid gäller fortfarande.") : Text("Lugn har ingen högtalare att väcka med."))
                .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: More

    private var moreSection: some View {
        let settings = self.settings
        return VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(LugnMotion.ease) { showsMore.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Text("Mer").lugnStyle(.value)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .rotationEffect(.degrees(showsMore ? 180 : 0))
                }
                .foregroundStyle(LugnColor.ink2)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsMore ? Text("visas") : Text("dolt"))
            if showsMore {
                PlainGroup {
                    SettingToggleRow(symbol: "person", name: Text("Bara när någon är i rummet"), isOn: settings.rules.requireOccupied) { on in
                        edit { $0.rules.requireOccupied = on }
                    }
                    SettingMenuRow(
                        symbol: "arrow.clockwise",
                        name: Text("Starta ändå om Lugn var nere"),
                        value: WakeText.minutes(settings.rules.graceMinutes, zero: Text("Nej")),
                        options: WakeChoices.grace(including: settings.rules.graceMinutes).map { ($0, WakeText.minutesLabel($0, zero: "Nej")) },
                        selected: settings.rules.graceMinutes
                    ) { minutes in edit { $0.rules.graceMinutes = minutes } }
                    SettingMenuRow(
                        symbol: "moon",
                        name: Text("Godnatt släcker på"),
                        value: WakeText.minutes(settings.night.fadeMinutes, zero: Text("Direkt")),
                        options: WakeChoices.nightFade(including: settings.night.fadeMinutes).map { ($0, WakeText.minutesLabel($0, zero: "Direkt")) },
                        selected: settings.night.fadeMinutes
                    ) { minutes in edit { $0.night.fadeMinutes = minutes } }
                }
                .disabled(!canEdit)
                Text("Borta-läge stoppar alltid väckningen. Ett osäkert närvaroläge under soluppgången gör det inte.")
                    .lugnStyle(.status).foregroundStyle(LugnColor.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.opacity)
            }
        }
    }

    // MARK: Saving

    /// Applies `change` to the shown settings. A fader (`settles`) saves
    /// once it rests; the rest save now.
    private func edit(settles: Bool = false, _ change: (inout WakeSettings) -> Void) {
        guard canEdit else { return }
        var next = settings
        change(&next)
        if !next.hasDays { next.schedule.enabled = false }
        guard next != settings else { return }
        draft = next
        saveTask?.cancel()
        saveTask = Task {
            if settles {
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled else { return }
            }
            flush()
        }
    }

    /// Sends the draft, one write at a time and never beside a skip: the
    /// generation changes with each.
    private func flush() {
        guard let draft, !saving, skipWrite?.isSaving != true else { return }
        let current = store.snapshot?.wake ?? wake
        guard draft != current.settings else {
            self.draft = nil
            return
        }
        sent = draft
        store.change(.wake(settings: draft, expectedGeneration: current.generation))
    }

    private func finished(_ phase: SettingWrite.Phase?) {
        switch phase {
        case .saved?:
            if draft == sent { draft = nil } else { flush() }
        case .conflict?, .failed?, .notAllowed?:
            // Back to what the server has; the note says why.
            draft = nil
        default:
            break
        }
    }

    private func act(_ edit: SkipEdit) {
        guard canEdit, skipEdit == nil, !saving else { return }
        let generation = (store.snapshot?.wake ?? wake).generation
        skipEdit = edit
        switch edit {
        case let .skip(date): store.change(.wakeSkip(date: date, expectedGeneration: generation))
        case let .unskip(date): store.change(.wakeUnskip(date: date, expectedGeneration: generation))
        }
    }

    private func skipFinished(_ phase: SettingWrite.Phase?) {
        switch phase {
        case .saving?, nil: return
        default:
            // Saved: the answer's wake is in the room. Refused: back as it was.
            skipEdit = nil
            if draft != nil { flush() }
        }
    }
}

// MARK: Hero

/// The next wake over a sunrise: the day, the time in Newsreader, when the
/// light and music start, and Hoppa över, or Ångra once skipped.
struct WakeHero: View {
    let view: WakeView
    var busy = false
    var canEdit = true
    let skip: () -> Void
    let undo: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicType

    private var next: WakeOccurrence? { view.next }
    private var skipped: Bool { next?.skipped == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            dayLine
                .lugnStyle(.value)
                .foregroundStyle(.white.opacity(0.78))
            Text(verbatim: next?.time ?? String(localized: "Av"))
                .lugnStyle(.voiceTime)
                .foregroundStyle(.white.opacity(skipped ? 0.42 : 1))
                .strikethrough(skipped, color: .white.opacity(0.5))
                // Its ideal width: a proposed width cut the last digit off
                // without an ellipsis (tight tracking on Newsreader).
                .fixedSize()
                .padding(.top, 2)
            detail
                .lugnStyle(.label)
                .foregroundStyle(.white.opacity(0.82))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: Space.x3)
            actions
        }
        .padding(Space.x3)
        .frame(maxWidth: .infinity, minHeight: dynamicType.isAccessibilitySize ? 360 : 300, alignment: .topLeading)
        .background { SunriseSky(kelvin: view.settings.light.colorTemperature, state: skyState) }
        .clipShape(RoundedRectangle(cornerRadius: Radius.hero, style: .continuous))
        .environment(\.colorScheme, .dark)
        .accessibilityElement(children: .contain)
    }

    private var skyState: SunriseSky.State {
        guard let next else { return .night }
        return next.skipped ? .skipped : .dawn
    }

    private var dayLine: Text {
        guard let next else { return Text("Väckning") }
        let day = WakeText.relativeDay(next.date)
        return next.skipped ? Text("Hoppar över \(day)") : day
    }

    private var detail: Text {
        guard let next else {
            return view.settings.hasDays ? Text("Veckan är avstängd.") : Text("Välj dagar nedan, eller Godnatt på sänghubben.")
        }
        if next.skipped {
            guard let after = view.afterSkip else { return Text("Ingen väckning efter den.") }
            return Text("Sedan \(WakeText.relativeDay(after.date)) \(Text(verbatim: after.time))")
        }
        var parts: [Text] = []
        if next.mode == .button {
            parts.append(Text("God morgon-knappen visas"))
        } else if next.startAt < next.wakeAt {
            parts.append(Text("Ljuset börjar \(Text(verbatim: WakeText.clock(next.startAt)))"))
        } else {
            parts.append(Text("Ljuset börjar då"))
        }
        if next.music, let at = WakeText.musicAt(next, settings: view.settings) {
            parts.append(Text("musik \(Text(verbatim: WakeText.clock(at)))"))
        }
        if next.source == .once { parts.append(Text("från Godnatt")) }
        return parts.dropFirst().reduce(parts[0]) { Text("\($0) · \($1)") }
    }

    @ViewBuilder
    private var actions: some View {
        if let next {
            Button(action: next.skipped ? undo : skip) {
                Label {
                    next.skipped ? Text("Ångra") : Text("Hoppa över")
                } icon: {
                    Image(systemName: next.skipped ? "arrow.uturn.backward" : "forward.end")
                        .lugnIcon(Icon.small, weight: .semibold)
                }
                .lugnStyle(.name)
                .foregroundStyle(next.skipped ? LugnColor.emberInk : .white)
                .padding(.horizontal, Space.x3)
                .frame(minHeight: 48)
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .glassEffect(next.skipped ? .regular.tint(LugnColor.ember).interactive() : .regular.interactive(), in: .capsule)
            .disabled(busy || !canEdit)
            .opacity(busy ? 0.6 : 1)
            .accessibilityHint(next.skipped ? Text("Väckningen blir av ändå") : Text("Bara nästa väckning, veckan är kvar"))
        }
    }
}

/// A dark sky warming towards a low sun. `dawn` for a coming wake, `skipped`
/// greyed down, `night` without one.
struct SunriseSky: View {
    enum State: Equatable { case dawn, skipped, night }

    let kelvin: Int
    let state: State

    var body: some View {
        let sun = KelvinRamp.color(Double(kelvin))
        ZStack {
            LinearGradient(
                stops: state == .night
                    ? [
                        .init(color: RGB(0x0B0F22).color, location: 0),
                        .init(color: RGB(0x161B38).color, location: 0.7),
                        .init(color: RGB(0x221F3F).color, location: 1),
                    ]
                    : [
                        .init(color: RGB(0x10142E).color, location: 0),
                        .init(color: RGB(0x2C2556).color, location: 0.38),
                        .init(color: RGB(0x8A3E62).color, location: 0.68),
                        .init(color: RGB(0xE0775A).color, location: 0.88),
                        .init(color: sun.mix(RGB(0xF5B66A), 0.5).color, location: 1),
                    ],
                startPoint: .top,
                endPoint: .bottom
            )
            if state != .night {
                GeometryReader { geometry in
                    let size = geometry.size.width * 0.9
                    Circle()
                        .fill(RadialGradient(
                            colors: [sun.mix(RGB(0xFFF4E0), 0.45).color, sun.color.opacity(0.65), sun.color.opacity(0)],
                            center: .center,
                            startRadius: 0,
                            endRadius: size / 2
                        ))
                        .frame(width: size, height: size)
                        .position(x: geometry.size.width * 0.78, y: geometry.size.height + size * 0.12)
                        .blendMode(.screen)
                }
            }
            // A few stars where the sky is still dark.
            Canvas { context, size in
                for (x, y, r) in Self.stars {
                    let rect = CGRect(x: x * size.width, y: y * size.height * 0.45, width: r, height: r)
                    context.fill(Path(ellipseIn: rect), with: .color(.white.opacity(state == .night ? 0.55 : 0.3)))
                }
            }
        }
        .saturation(state == .skipped ? 0.25 : 1)
        .brightness(state == .skipped ? -0.08 : 0)
        .accessibilityHidden(true)
    }

    private static let stars: [(Double, Double, Double)] = [
        (0.62, 0.10, 1.6), (0.83, 0.22, 1.2), (0.71, 0.36, 1.0), (0.92, 0.05, 1.4),
        (0.48, 0.18, 1.0), (0.55, 0.42, 1.2), (0.88, 0.48, 1.0),
    ]
}

// MARK: Week

/// One weekday: its short name and time, lit when it wakes.
struct WakeDayChip: View {
    let index: Int
    let time: String?
    let enabled: Bool
    let isNext: Bool
    let open: () -> Void

    @Environment(\.isEnabled) private var isEnabled

    private var lit: Bool { time != nil && enabled }

    var body: some View {
        Button(action: open) {
            VStack(spacing: 6) {
                Text(WakeText.shortDay(index))
                    .lugnStyle(.caption)
                    .foregroundStyle(lit ? LugnColor.ink : LugnColor.ink2)
                Text(verbatim: time ?? "–")
                    .font(.system(size: 13, weight: .semibold).monospacedDigit())
                    .foregroundStyle(lit ? LugnColor.ink : LugnColor.ink3)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .strikethrough(time != nil && !enabled, color: LugnColor.ink3)
            }
            .frame(maxWidth: .infinity, minHeight: 68)
            .background {
                RoundedRectangle(cornerRadius: Radius.small, style: .continuous)
                    .fill(lit
                        ? AnyShapeStyle(LinearGradient(colors: [LugnColor.ember.opacity(0.34), LugnColor.ember.opacity(0.14)], startPoint: .bottom, endPoint: .top))
                        : AnyShapeStyle(LugnColor.raised))
            }
            .overlay {
                // The next morning is marked like every chosen chip.
                if isNext {
                    RoundedRectangle(cornerRadius: Radius.small, style: .continuous).strokeBorder(LugnColor.ember, lineWidth: 1.5)
                } else {
                    RoundedRectangle(cornerRadius: Radius.small, style: .continuous).strokeBorder(.surfaceEdge, lineWidth: 1)
                }
            }
            .contentShape(.rect)
            .opacity(isEnabled ? 1 : 0.5)
        }
        .buttonStyle(PressScaleButtonStyle())
        .accessibilityLabel(Text(WakeText.longDay(index)))
        .accessibilityValue(time.map { Text(verbatim: $0) } ?? Text("Ingen väckning"))
        .accessibilityHint(Text("Ändra tiden"))
    }
}

/// One day's time on a wheel, or no wake that day.
struct WakeDayEditor: View {
    let index: Int
    let time: String?
    let suggestion: String
    /// The new time (`nil`: no wake), and whether it goes to every weekday.
    let save: (String?, Bool) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var on: Bool
    @State private var date: Date

    init(index: Int, time: String?, suggestion: String, save: @escaping (String?, Bool) -> Void) {
        self.index = index
        self.time = time
        self.suggestion = suggestion
        self.save = save
        _on = State(initialValue: time != nil)
        _date = State(initialValue: ClockTime.date(time ?? suggestion) ?? Date())
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: Space.x2) {
                PlainGroup {
                    SettingToggleRow(symbol: "alarm", name: Text("Väck den här dagen"), isOn: on) { value in
                        withAnimation(LugnMotion.ease) { on = value }
                    }
                }
                DatePicker(selection: $date, displayedComponents: .hourAndMinute) { Text("Tid") }
                    .datePickerStyle(.wheel)
                    .labelsHidden()
                    .environment(\.locale, Locale(identifier: "sv_SE"))
                    .disabled(!on)
                    .opacity(on ? 1 : 0.35)
                    .frame(maxWidth: .infinity)
                if index < 5 && on {
                    Button {
                        save(ClockTime.text(date), true)
                        dismiss()
                    } label: {
                        Text("Samma tid alla vardagar").lugnStyle(.value)
                    }
                    .tint(LugnColor.ember)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.x1)
            .navigationTitle(Text(WakeText.longDay(index)))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .cancel) { dismiss() }
                        .tint(LugnColor.ink)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .confirm) {
                        save(on ? ClockTime.text(date) : nil, false)
                        dismiss()
                    }
                    .tint(LugnColor.ember)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: Sunrise strip

/// The sunrise as it will play: dark to the chosen white over its length,
/// with when it starts and when it is full.
struct SunriseStrip: View {
    let settings: WakeSettings
    let occurrence: WakeOccurrence?

    var body: some View {
        let light = settings.light
        let sun = KelvinRamp.color(Double(light.colorTemperature))
        let level = 0.25 + 0.75 * Double(light.brightness) / 100
        // The night's sky into the dawn, ending in the chosen white: as bright
        // as the light will be.
        let night = SkyPhase.night.stops.mid
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                SkyBand(colours: [
                    night,
                    SkyPhase.dawn.stops.horizon,
                    night.mix(sun.mix(RGB(0xE0775A), 0.35), level),
                    night.mix(sun, level),
                ], stars: 0.7)
                .opacity(settings.mode == .auto ? 1 : 0.3)
                HStack {
                    Text(verbatim: summary)
                        .lugnStyle(.value)
                        .monospacedDigit()
                        .foregroundStyle(.white)
                        .shadow(color: .black.opacity(0.35), radius: 3)
                    Spacer()
                    Image(systemName: "sun.max.fill")
                        .foregroundStyle(sun.mix(RGB(0xFFFFFF), 0.3).color)
                        .shadow(color: sun.color, radius: 8)
                }
                .padding(.horizontal, Space.x2)
            }
            .frame(height: 56)
            if let occurrence, settings.mode == .auto {
                HStack {
                    Text(verbatim: WakeText.clock(occurrence.startAt))
                    Spacer()
                    Text(verbatim: WakeText.clock(occurrence.startAt.addingTimeInterval(Double(light.sunriseMinutes) * 60)))
                }
                .lugnStyle(.status)
                .monospacedDigit()
                .foregroundStyle(LugnColor.ink2)
                .padding(.horizontal, Space.x2)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Soluppgång"))
        .accessibilityValue(Text(verbatim: summary))
    }

    private var summary: String {
        let light = settings.light
        guard settings.mode == .auto else { return String(localized: "Bara God morgon-knappen") }
        let length = light.sunriseMinutes == 0 ? String(localized: "Direkt") : "\(light.sunriseMinutes) min"
        return "\(length) · \(light.brightness) % · \(light.colorTemperature) K"
    }
}

// MARK: Write note

/// Sparar…, Sparat, or why not, floating over the page's bottom edge.
struct WakeWriteNote: View {
    @Environment(RoomStore.self) private var store

    var body: some View {
        if let note {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: note.symbol).lugnIcon(Icon.small).foregroundStyle(note.colour)
                note.text.lugnStyle(.status).foregroundStyle(LugnColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, Space.x2)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background { RoundedRectangle(cornerRadius: Radius.row, style: .continuous).fill(.regularMaterial) }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
            .transition(.opacity)
        }
    }

    private var note: (text: Text, symbol: String, colour: Color)? {
        if !store.canChangeSettings { return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2) }
        let writes = [store.settingWrite(.wake), store.settingWrite(.wakeSkip)].compactMap { $0 }
        guard let write = writes.max(by: { $0.since < $1.since }) else { return nil }
        switch write.phase {
        case .saving: return (Text("Sparar…"), "arrow.triangle.2.circlepath", LugnColor.ink2)
        case .saved: return (Text("Sparat, Hubbarna följer med"), "checkmark.circle.fill", LugnColor.good)
        case .conflict: return (Text("Någon annan ändrade samtidigt. Här är det som gäller nu, gör om din ändring."), "arrow.clockwise", LugnColor.warn)
        case .notAllowed: return (Text("Para ihop igen med en ny kod för att ändra."), "lock", LugnColor.ink2)
        case let .failed(reason): return (Self.failure(reason), "exclamationmark.triangle", LugnColor.bad)
        }
    }

    static func failure(_ reason: String?) -> Text {
        switch reason {
        case "bedtime_music_unavailable": Text("Lugn har ingen högtalare att väcka med.")
        case "bedtime_lights_unavailable": Text("Lugn har inga lampor att väcka med just nu.")
        case "bedtime_target_unknown": Text("En lampa finns inte längre.")
        case "wake_nothing_to_skip": Text("Det finns ingen väckning att hoppa över.")
        case "routines_unavailable": Text("Lugn har ingen väckning.")
        case "invalid_setting_input": Text("Lugn tog inte emot värdet.")
        case "rate_limited": Text("För många ändringar. Vänta lite.")
        default: Text("Kunde inte spara.")
        }
    }
}

// MARK: Words and choices

enum WakeText {
    /// "06:20": the same shape as the schedule's times, in the server's zone.
    static func clock(_ date: Date) -> String {
        let parts = WakeCalendar.calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    static func shortDay(_ index: Int) -> LocalizedStringResource {
        switch index {
        case 0: "Mån"
        case 1: "Tis"
        case 2: "Ons"
        case 3: "Tors"
        case 4: "Fre"
        case 5: "Lör"
        default: "Sön"
        }
    }

    static func longDay(_ index: Int) -> LocalizedStringResource {
        switch index {
        case 0: "Måndag"
        case 1: "Tisdag"
        case 2: "Onsdag"
        case 3: "Torsdag"
        case 4: "Fredag"
        case 5: "Lördag"
        default: "Söndag"
        }
    }

    /// "onsdag 10 december".
    static func dayName(_ date: String, withDate: Bool = true) -> String {
        guard let noon = WakeCalendar.noon(date) else { return date }
        let style = Date.FormatStyle(date: .omitted, time: .omitted, locale: LugnFormat.locale, timeZone: WakeCalendar.timeZone).weekday(.wide)
        return noon.formatted(withDate ? style.day().month(.wide) : style)
    }

    /// "i dag", "i morgon", "torsdag" within the week, else "onsdag 16 december".
    static func relativeDay(_ date: String, now: Date = Date()) -> Text {
        if let noon = WakeCalendar.noon(date), noon.timeIntervalSince(now) < 6 * 86_400 {
            if date == WakeCalendar.dateString(now) { return Text("i dag") }
            if let tomorrow = WakeCalendar.calendar.date(byAdding: .day, value: 1, to: now), date == WakeCalendar.dateString(tomorrow) {
                return Text("i morgon")
            }
            return Text(verbatim: dayName(date, withDate: false))
        }
        return Text(verbatim: dayName(date))
    }

    /// When music starts for `occurrence`.
    static func musicAt(_ occurrence: WakeOccurrence, settings: WakeSettings) -> Date? {
        switch settings.music.at {
        case .sunrise: occurrence.startAt
        case .wake: occurrence.wakeAt.addingTimeInterval(Double(settings.music.offsetMinutes) * 60)
        }
    }

    static func mode(_ mode: WakeSettings.Mode) -> Text { Text(modeResource(mode)) }

    static func modeResource(_ mode: WakeSettings.Mode) -> LocalizedStringResource {
        switch mode {
        case .auto: "Soluppgång"
        case .button: "Bara God morgon-knappen"
        }
    }

    static func timing(_ timing: WakeSettings.Timing) -> Text { Text(timingResource(timing)) }

    static func timingResource(_ timing: WakeSettings.Timing) -> LocalizedStringResource {
        switch timing {
        case .reach: "Vid väcktiden"
        case .start: "Efter väcktiden"
        }
    }

    static func minutes(_ minutes: Int, zero: Text) -> Text {
        minutes == 0 ? zero : Text(verbatim: "\(minutes) min")
    }

    static func minutesLabel(_ minutes: Int, zero: LocalizedStringResource) -> String {
        minutes == 0 ? String(localized: zero) : "\(minutes) min"
    }

    static func kelvinLabel(_ kelvin: Int) -> String {
        "\(kelvin) K · \(String(localized: kelvinName(kelvin)))"
    }

    static func kelvinName(_ kelvin: Int) -> LocalizedStringResource {
        switch kelvin {
        case ..<2450: "stearinljus"
        case ..<2850: "varmvit"
        case ..<3500: "mjukvit"
        case ..<4500: "neutral"
        case ..<5750: "dagsljus"
        default: "kallvit"
        }
    }

    static func musicStart(_ music: WakeSettings.Music) -> Text {
        Text(musicStartResource(WakeChoices.musicStart(music)))
    }

    /// -1: with the light; otherwise minutes after the wake time.
    static func musicStartResource(_ choice: Int) -> LocalizedStringResource {
        switch choice {
        case ..<0: "Med ljuset"
        case 0: "Vid väcktiden"
        default: "\(choice) min efter"
        }
    }

    static func volume(_ volume: Double?) -> Text { Text(volumeResource(WakeChoices.volumeKey(volume))) }

    /// 0: keep the player's volume; otherwise a percentage.
    static func volumeResource(_ key: Int) -> LocalizedStringResource {
        key == 0 ? "Som den är" : "\(key) %"
    }
}

enum WakeChoices {
    static func sunrise(including value: Int) -> [Int] { merged([0, 10, 15, 20, 25, 30, 40, 45, 60], value) }
    static func grace(including value: Int) -> [Int] { merged([0, 5, 10, 15, 20, 30], value) }
    static func nightFade(including value: Int) -> [Int] { merged([0, 5, 10, 15, 20, 30, 45, 60], value) }
    static func kelvin(including value: Int) -> [Int] { merged([2200, 2700, 3000, 4000, 5000, 6500], value) }

    /// -1 with the light, else minutes after the wake time.
    static func musicStart(_ music: WakeSettings.Music) -> Int { music.at == .sunrise ? -1 : music.offsetMinutes }
    static func musicStarts(including music: WakeSettings.Music) -> [Int] { merged([-1, 0, 5, 10, 15, 20, 30], musicStart(music)) }

    /// 0 keeps the player's volume; otherwise whole percent.
    static func volumeKey(_ volume: Double?) -> Int { volume.map { max(2, Int(($0 * 100).rounded())) } ?? 0 }
    static func volumes(including volume: Double?) -> [Int] { merged([0, 10, 15, 20, 25, 30, 40, 50], volumeKey(volume)) }

    private static func merged(_ list: [Int], _ value: Int) -> [Int] {
        list.contains(value) ? list : (list + [value]).sorted()
    }
}
