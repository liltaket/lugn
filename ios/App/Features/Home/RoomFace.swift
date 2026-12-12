import LugnDesign
import LugnKit
import SwiftUI

/// A manual override can leave a lamp on even in Helt släckt, or the
/// whole room dark in Dynamisk. Reapply the scene in those cases.
struct RoomPower: Equatable {
    let target: SceneView
    let command: RoomCommand

    static func resolve(_ lighting: LightingView, at now: Date) -> Self? {
        let reachable = lighting.lights.filter { $0.availability != .unavailable }
        let lit = reachable.contains(where: \.isObservedOn)
        guard lit || (!reachable.isEmpty && reachable.allSatisfy({ $0.observed.power == false })) else { return nil }
        let scene = lit ? lighting.scenes.first(where: \.allOff) : HomeScenes.lightOn(lighting.scenes, at: now)
        guard let scene, scene.allOff == lit else { return nil }
        return Self(target: scene, command: scene.id == lighting.currentSceneId ? .reapplyScene : .activateScene(scene.id))
    }
}

struct RoomFace: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.openDevice) private var openDevice
    @State private var asks = false
    @State private var feedback = false
    let room: StateView
    let mood: RibbonMood
    let running: Bool
    let beat: RoomBeat

    private var power: RoomPower? { RoomPower.resolve(room.lighting, at: Date()) }
    private var enabled: Bool {
        store.connection == .live && store.scopes?.contains(.commandsWrite) != false &&
            store.pending(.scene)?.phase.isTerminal != false && store.pending(.bedtime)?.phase.isTerminal != false
    }

    private var bedtime: BedtimeView? {
        guard let night = room.routines?.bedtime, room.routines?.generation != nil,
              night.nightAvailable || Bedtime.isRunning(room) || (night.ready != nil && night.morningAvailable) else { return nil }
        return night
    }

    private var holdLabel: Text {
        if bedtime?.ready != nil && bedtime?.morningAvailable == true { return Text("God morgon") }
        return Text("Godnatt")
    }

    private func tap() {
        guard enabled, let power else { return }
        feedback.toggle()
        store.send(power.command)
    }

    private func hold() {
        guard enabled, let bedtime else { return }
        beat.stop()
        feedback.toggle()
        if Bedtime.isRunning(room) || (bedtime.ready != nil && bedtime.morningAvailable) {
            openDevice(.routine(.bedtimeNight))
        } else {
            asks = true
        }
    }

    var body: some View {
        let label = power.map { $0.target.allOff ? Text("Släck") : Text("Tänd") } ?? Text("Okänt läge")
        let face = VStack(spacing: -5) {
            RibbonView(mood: mood, running: running, hit: beat.hit)
            HStack(spacing: 5) {
                Image(systemName: "power")
                label
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(enabled && power != nil ? LugnColor.ink : LugnColor.ink2)
            .padding(.bottom, 8)
            if bedtime != nil {
                Text("Håll för \(holdLabel)")
                    .font(.caption)
                    .foregroundStyle(LugnColor.ink2)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .padding(.bottom, 6)
            }
        }
        .contentShape(.rect)
        .gesture(LongPressGesture(minimumDuration: 0.45).exclusively(before: TapGesture()).onEnded { value in
            switch value {
            case .first: hold()
            case .second: tap()
            }
        })
        .sensoryFeedback(.impact(weight: .light), trigger: feedback)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(label)
        .accessibilityValue(Text(verbatim: power?.target.name ?? ""))
        .accessibilityIdentifier("room-face")
        .accessibilityAction { tap() }
        .disabled(!enabled || (power == nil && bedtime == nil))

        if let bedtime {
            face.accessibilityAction(named: holdLabel) { hold() }
                .accessibilityHint(Text("Håll in för \(holdLabel)"))
                .sheet(isPresented: $asks) {
                    NightChoice(bedtime: bedtime, generation: room.routines?.generation)
                        .presentationDetents([.medium, .large])
                        .presentationDragIndicator(.visible)
                }
        } else {
            face
        }
    }
}

/// Only the final choice starts the fade. Dismissing a draft, including a
/// changed time, never touches the weekly schedule or the one-off plan.
private struct NightChoice: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let bedtime: BedtimeView
    let generation: String?
    @State private var wake: Date
    @State private var music: Bool

    init(bedtime: BedtimeView, generation: String?) {
        self.bedtime = bedtime
        self.generation = generation
        _wake = State(initialValue: Bedtime.date(from: bedtime.plan?.time ?? "07:00"))
        _music = State(initialValue: bedtime.musicAvailable && bedtime.plan?.music == true)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Godnatt").font(.title.bold())
                Text("Ljuset tonas ned tills det är släckt. Hur vill du vakna?")
                    .foregroundStyle(LugnColor.ink2)
                DatePicker(selection: $wake, displayedComponents: .hourAndMinute) { Text("Väckning") }
                    .environment(\.locale, Locale(identifier: "sv_SE"))
                if bedtime.musicAvailable {
                    Toggle(isOn: $music) { Text("Musik på morgonen") }
                }
                ActionButton(title: Text("Väck mig med ljus"), symbol: "sunrise.fill", prominent: true) { start(.auto) }
                ActionButton(title: Text("Visa God morgon-knappen"), symbol: "hand.tap") { start(.button) }
                Button { start(.noMorning) } label: {
                    Text("Hoppa över morgonens väckning")
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .foregroundStyle(LugnColor.lilac)
            }
            .padding(24)
        }
        .disabled(store.connection != .live || generation == nil || !bedtime.nightAvailable ||
                  store.scopes?.contains(.commandsWrite) == false || store.pending(.bedtime)?.phase.isTerminal == false)
        .presentationBackground(LugnColor.page)
    }

    private func start(_ mode: BedtimeRequest.Mode) {
        Bedtime.send(.start, mode: mode, wakeTime: Bedtime.time(from: wake),
                     music: mode != .noMorning && music, generation: generation, store: store)
        dismiss()
    }
}
