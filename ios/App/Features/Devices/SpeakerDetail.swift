import LugnDesign
import LugnKit
import SwiftUI

/// The player: the cover, what is playing, the transport, the volume with
/// Tona and who sets it, and below it Spotify (next up, playlists, recent)
/// when the player has Spotify, then the sources and the volume settings.
/// While Spotify plays, its track, cover, position, shuffle and repeat lead;
/// other sources show what the player reports. With more than one player,
/// the switch at the top picks which. Reported values stay separate from
/// requests: the bar follows the finger, the readout follows the room.
struct MusicPlayer: View {
    @Environment(RoomStore.self) private var store
    let initial: MusicTargetID
    @State private var selected: MusicTargetID?

    var body: some View {
        let targets = store.snapshot?.music.targets ?? []
        if let target = targets.first(where: { $0.id == (selected ?? initial) }) ?? targets.first {
            DetailPage {
                if targets.count > 1 {
                    Picker(selection: Binding(get: { target.id }, set: { selected = $0 })) {
                        ForEach(targets) { option in
                            Text(verbatim: Copy.playerName(option)).tag(option.id)
                        }
                    } label: {
                        Text("Spelare")
                    }
                    .pickerStyle(.segmented)
                }
                PlayerBody(target: target)
                    .id(target.id)
            }
        }
    }
}

private struct PlayerBody: View {
    @Environment(RoomStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var dynamicType
    let target: MusicTargetView

    private var available: Bool { target.availability == .available && !store.connection.isOffline }

    var body: some View {
        let spotify = store.snapshot?.spotify
        let spot = spotify?.target(target.id)
        let playing = Intended.isPlaying(target, store: store)
        let track = Track(target, spotify: spot)
        let accent = track.tint(scheme)
        VStack(spacing: Space.x3) {
            cover(track, playing: playing, accent: accent)
            heading(track)
            if let live = track.spotify {
                SpotifyProgressBar(target: target.id, spot: live, accent: accent, enabled: available)
                    .padding(.horizontal, 4)
            }
            transport(playing: playing, accent: accent, track: track)
            volume(accent: accent)
            if let spot, SpotifyPlayback.offersPlace(spot) {
                SpotifyPlaceSwitch(target: target, spot: spot, accent: accent, enabled: available)
            }
        }
        .frame(maxWidth: .infinity)
        .background(alignment: .top) { glow(accent, playing: playing) }
        if let failure = musicFailure {
            Label { failure } icon: { Image(systemName: "exclamationmark.circle").lugnIcon(Icon.small) }
                .lugnStyle(.status)
                .foregroundStyle(LugnColor.bad)
                .frame(maxWidth: .infinity)
                .transition(.opacity)
        }
        if let reason = Copy.playbackReason(target.playback) {
            Label { reason } icon: { Image(systemName: "moon.zzz").lugnIcon(Icon.small) }
                .lugnStyle(.status)
                .foregroundStyle(LugnColor.ink2)
        }
        if let spotify, let spot {
            if let status = Copy.spotifyStatus(spotify.status) {
                Label { status } icon: { Image(systemName: "exclamationmark.circle").lugnIcon(Icon.small) }
                    .lugnStyle(.status)
                    .foregroundStyle(LugnColor.ink2)
            }
            SpotifyLibrary(target: target, spotify: spotify, spot: spot, accent: accent, enabled: available)
        }
        sources
        DeviceSettingsSection(device: .speaker(target.id))
    }

    /// Why the newest track, list, place, shuffle or repeat change failed,
    /// while it lingers. The other controls show their own.
    private var musicFailure: Text? {
        let id = target.id
        let slots: [CommandSlot] = [.preset(id), .track(id), .seek(id), .queue(id), .shuffle(id), .repeatMode(id), .place(id)]
        let failed = slots.compactMap { store.pending($0) }
            .filter { if case let .failed(failure) = $0.phase { failure != .superseded } else { false } }
            .max { $0.issuedAt < $1.issuedAt }
        guard let failed, case let .failed(failure) = failed.phase else { return nil }
        return Copy.failure(failure)
    }

    // MARK: Cover and words

    private func cover(_ track: Track, playing: Bool, accent: RGB) -> some View {
        let size: CGFloat = dynamicType.isAccessibilitySize ? 200 : 272
        return TrackCover(track: track, size: size, dimmed: !playing)
            .shadow(color: accent.color(opacity: playing ? 0.35 : 0.12), radius: 28, y: 12)
            .scaleEffect(playing ? 1 : 0.94)
            .animation(LugnMotion.blad, value: playing)
            .padding(.top, Space.x1)
            .accessibilityHidden(true)
    }

    /// The cover's colour, softly behind it.
    private func glow(_ accent: RGB, playing: Bool) -> some View {
        RadialGradient(
            colors: [accent.color(opacity: scheme == .dark ? 0.30 : 0.20), .clear],
            center: .center,
            startRadius: 0,
            endRadius: 260
        )
        .frame(width: 560, height: 520)
        .offset(y: -90)
        .opacity(playing ? 1 : 0.5)
        .animation(LugnMotion.blad, value: playing)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func heading(_ track: Track) -> some View {
        VStack(spacing: 4) {
            track.title
                .lugnStyle(.titleVoice)
                .foregroundStyle(target.availability == .unavailable ? LugnColor.bad : LugnColor.ink)
                .lineLimit(2)
            if let line = track.line {
                Text(verbatim: line).lugnStyle(.text).foregroundStyle(LugnColor.ink2).lineLimit(1)
            }
            if let from = track.from {
                Label { Text(verbatim: from) } icon: { Image(systemName: "music.note.list").lugnIcon(Icon.small) }
                    .labelStyle(.titleAndIcon)
                    .lugnStyle(.unit)
                    .foregroundStyle(LugnColor.ink3)
                    .lineLimit(1)
                    .padding(.top, 2)
            } else {
                if let album = target.observed.album, target.availability != .unavailable {
                    Text(verbatim: album).lugnStyle(.value).foregroundStyle(LugnColor.ink3).lineLimit(1)
                }
                Text(verbatim: Copy.playerName(target))
                    .lugnStyle(.unit)
                    .foregroundStyle(LugnColor.ink3)
                    .padding(.top, 2)
            }
        }
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .combine)
    }

    // MARK: Transport

    /// Play/pause between previous and next when the player plays tracks,
    /// with shuffle and repeat at the ends while Spotify plays.
    private func transport(playing: Bool, accent: RGB, track: Track) -> some View {
        let tracks = track.spotify != nil || (target.observed.title != nil && target.availability != .unavailable)
        return HStack(spacing: 0) {
            if let live = track.spotify {
                shuffleButton(live, accent: accent).frame(maxWidth: .infinity)
            }
            if tracks { skipButton(.previous).frame(maxWidth: .infinity) }
            playButton(playing: playing)
                .frame(maxWidth: .infinity)
            if tracks { skipButton(.next).frame(maxWidth: .infinity) }
            if let live = track.spotify {
                repeatButton(live, accent: accent).frame(maxWidth: .infinity)
            }
        }
    }

    private func playButton(playing: Bool) -> some View {
        Button {
            store.send(.setPlayback(target.id, playing: !playing))
        } label: {
            Image(systemName: playing ? "pause.fill" : "play.fill")
                .font(.system(size: 30, weight: .semibold))
                .contentTransition(.symbolEffect(.replace))
                .foregroundStyle(LugnColor.page)
                .frame(width: 76, height: 76)
                .background(LugnColor.ink, in: .circle)
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!available)
        .opacity(available ? 1 : 0.45)
        .overlay(alignment: .topTrailing) { PhaseGlyph(command: store.pending(.playback(target.id))).offset(x: 4, y: -4) }
        .haptic(.transport, trigger: playing)
        .accessibilityLabel(playing ? Text("Pausa") : Text("Spela"))
    }

    private func skipButton(_ step: TrackStep) -> some View {
        let pending = store.pending(.track(target.id))
        return Button {
            store.send(.skipTrack(target.id, step))
        } label: {
            Image(systemName: step == .next ? "forward.fill" : "backward.fill")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(LugnColor.ink)
                .frame(width: 56, height: 56)
                .contentShape(.circle)
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!available)
        .opacity(available ? 1 : 0.45)
        .haptic(.transport, trigger: pending?.id)
        .accessibilityLabel(step == .next ? Text("Nästa") : Text("Föregående"))
    }

    private func shuffleButton(_ live: SpotifyTarget, accent: RGB) -> some View {
        let on = Intended.shuffle(live, target: target.id, store: store)
        return ModeButton(symbol: "shuffle", on: on, accent: accent) {
            store.send(.setShuffle(target.id, !on))
        }
        .disabled(!available)
        .accessibilityLabel(Text("Blanda"))
        .accessibilityValue(on ? Text("På") : Text("Av"))
    }

    private func repeatButton(_ live: SpotifyTarget, accent: RGB) -> some View {
        let mode = Intended.repeatMode(live, target: target.id, store: store)
        return ModeButton(symbol: mode == .track ? "repeat.1" : "repeat", on: mode != .off, accent: accent) {
            store.send(.setRepeat(target.id, mode.next))
        }
        .disabled(!available)
        .accessibilityLabel(Text("Upprepa"))
        .accessibilityValue(Copy.repeatMode(mode))
    }

    // MARK: Volume

    private func volume(accent: RGB) -> some View {
        let level = Intended.volume(target, store: store)
        return VStack(alignment: .leading, spacing: Space.x1) {
            FillBar(
                value: (level ?? 0) * 100,
                colour: accent,
                spec: .volume,
                enabled: available && level != nil,
                valueText: level.map { Text("\(LugnFormat.volume($0)) %") } ?? Text(verbatim: "–"),
                label: Text("Volym"),
                spokenValue: { Text("\(Int($0)) procent") },
                onChange: { value, _ in store.send(.setVolume(target.id, level: (value / 5).rounded() * 5 / 100)) }
            ) {
                Image(systemName: "speaker.wave.2.fill").lugnIcon(Icon.small)
                    .foregroundStyle(LugnColor.ink2)
                    .frame(width: 44, height: 44)
                Text("Volym").lugnStyle(.name).foregroundStyle(LugnColor.ink)
            }
            // The line beside the chips, or above them at the largest sizes.
            let layout = dynamicType.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.x1))
                : AnyLayout(HStackLayout(spacing: Space.x1))
            layout {
                if let line = authorityLine {
                    line
                        .lugnStyle(.status)
                        .foregroundStyle(LugnColor.ink2)
                        .contentTransition(.numericText())
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
                HStack(spacing: Space.x1) {
                    fadeChip
                    authorityChip(accent: accent)
                }
            }
            .padding(.horizontal, 4)
        }
    }

    /// Lugn's target while it sets the volume, or the fade.
    private var authorityLine: Text? {
        if MusicSources.isFading(target), let fade = target.fade {
            return Text("Tonar till \(LugnFormat.volume(fade.targetVolume)) %")
        }
        guard let authority = target.volume, authority.controller == .lugn else { return nil }
        guard authority.policyActive else { return Text("Automatiken vilar") }
        guard let goal = authority.effectiveTarget ?? authority.target else { return nil }
        return Text("Mål \(LugnFormat.volume(goal)) %")
    }

    /// Tona: glide the volume down over a while; while a fade runs, stop it.
    @ViewBuilder private var fadeChip: some View {
        let fading = MusicSources.isFading(target)
        let level = Intended.volume(target, store: store) ?? 0
        if fading {
            Button { store.send(.cancelFade(target.id)) } label: {
                ChipLabel(symbol: "xmark", label: Text("Avbryt"))
            }
            .buttonStyle(PressScaleButtonStyle())
            .disabled(!available)
            .accessibilityLabel(Text("Avbryt toningen"))
        } else {
            Menu {
                Button { store.send(.fadeVolume(target.id, level: 0, seconds: 30)) } label: { Text("Tona ut på 30 sekunder") }
                Button { store.send(.fadeVolume(target.id, level: 0, seconds: 120)) } label: { Text("Tona ut på 2 minuter") }
                Button { store.send(.fadeVolume(target.id, level: (level * 20).rounded() / 40, seconds: 60)) } label: { Text("Till hälften på 1 minut") }
            } label: {
                ChipLabel(symbol: "speaker.wave.1", label: Text("Tona"))
            }
            .disabled(!available || level <= 0)
            .opacity(available && level > 0 ? 1 : 0.45)
            .accessibilityLabel(Text("Tona volymen"))
        }
    }

    /// Who sets the volume: Lugn (Auto) or you (Manuell). Tap to switch.
    @ViewBuilder
    private func authorityChip(accent: RGB) -> some View {
        if target.volume != nil {
            let mode = Intended.volumeMode(target, store: store) ?? .auto
            let auto = mode != .manual
            Button { store.send(.setVolumeMode(target.id, auto ? .manual : .auto)) } label: {
                ChipLabel(symbol: auto ? "wand.and.sparkles" : "hand.raised", label: auto ? Text("Auto") : Text("Manuell"), tint: auto ? accent : nil)
            }
            .buttonStyle(PressScaleButtonStyle())
            .disabled(!available)
            .overlay(alignment: .topTrailing) { PhaseGlyph(command: store.pending(.volumeMode(target.id))).offset(x: 4, y: -8) }
            .accessibilityLabel(Text("Volymläge"))
            .accessibilityValue(auto ? Text("Auto") : Text("Manuell"))
            .accessibilityHint(Text("Växlar mellan Auto och Manuell"))
        }
    }

    // MARK: Sources

    @ViewBuilder private var sources: some View {
        let choices = MusicSources.choices(target)
        if !choices.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionTitle(Text("Källa"))
                TileGrid(columns: dynamicType.isAccessibilitySize ? 1 : 2, spacing: Space.x1) {
                    ForEach(choices) { choice in sourceTile(choice) }
                }
                .haptic(.choice, trigger: store.pending(.preset(target.id))?.id)
            }
        }
    }

    private func sourceTile(_ choice: MusicSources.Choice) -> some View {
        let current = MusicSources.isCurrent(choice, target)
        let pending = store.pending(.preset(target.id))
        let asked: Bool = switch (choice, pending?.command) {
        case let (.preset(preset), .playPreset(_, requested)?): preset == requested
        case let (.source(name), .selectSource(_, requested)?): name == requested
        default: false
        }
        let waiting = asked && pending?.phase.isTerminal == false
        return Button {
            switch choice {
            case let .preset(preset): store.send(.playPreset(target.id, preset))
            case let .source(name): store.send(.selectSource(target.id, name))
            }
        } label: {
            DeviceTile(name: PlayerBody.name(choice), value: current ? Text("Spelar") : (waiting ? Text("Byter…") : Text(verbatim: " "))) {
                GlyphDisc(symbol: PlayerBody.symbol(choice), tint: current ? RoomLook.active(store, scheme: scheme) : nil)
            }
        }
        .buttonStyle(PressScaleButtonStyle())
        .disabled(!available)
        .accessibilityAddTraits(current ? .isSelected : [])
    }

    static func name(_ choice: MusicSources.Choice) -> Text {
        switch choice {
        case let .preset(preset): Copy.preset(preset)
        case let .source(name): Text(verbatim: name)
        }
    }

    static func symbol(_ choice: MusicSources.Choice) -> String {
        switch choice {
        case .preset(.spotifyDJ): return "sparkles"
        case .preset(.optical): return "cable.connector"
        case .preset(.unknown): return "music.note"
        case let .source(name):
            let key = name.lowercased()
            if key.contains("optical") || key.contains("line") || key.contains("hdmi") { return "cable.connector" }
            if key.contains("bluetooth") { return "dot.radiowaves.left.and.right" }
            if key.contains("airplay") { return "airplayaudio" }
            if key.contains("radio") { return "radio" }
            return "music.note"
        }
    }
}

/// Shuffle or repeat: a round glyph, washed in the cover's colour when on.
private struct ModeButton: View {
    let symbol: String
    let on: Bool
    let accent: RGB
    let action: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .lugnIcon(Icon.regular, weight: .semibold)
                .contentTransition(.symbolEffect(.replace))
                .foregroundStyle(on ? accent.color : LugnColor.ink3)
                .frame(width: 44, height: 44)
                .background(on ? accent.color(opacity: scheme == .dark ? 0.20 : 0.16) : .clear, in: .circle)
                .contentShape(.circle)
        }
        .buttonStyle(PressScaleButtonStyle())
        .opacity(enabled ? 1 : 0.45)
        .haptic(.choice, trigger: on)
    }
}

/// A chip under the volume: a glyph and a word, in `tint` when it is on.
private struct ChipLabel: View {
    let symbol: String
    let label: Text
    var tint: RGB?

    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Label { label } icon: { Image(systemName: symbol).lugnIcon(Icon.small) }
            .labelStyle(.titleAndIcon)
            .lugnStyle(.value)
            .foregroundStyle(tint?.color ?? LugnColor.ink)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .padding(.vertical, 4)
            .lugnChip(chosen: tint != nil, tint: tint ?? RGB(0x808080))
            .opacity(enabled ? 1 : 0.45)
            .contentShape(.capsule)
    }
}
