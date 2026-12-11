import LugnDesign
import LugnKit
import SwiftUI

/// Domain → Swedish copy and tone. Every literal here is a String Catalog key.
/// Server-provided text (scene names, `why` entries, suggestion titles) is
/// data and shown verbatim.
enum Copy {
    // MARK: Presence

    static func occupancyTitle(_ presence: PresenceView) -> Text {
        switch presence.state {
        case .occupied:
            if let count = presence.personCount, count > 1 { return Text("\(count) personer här") }
            return Text("Någon är här")
        case .confirmedEmpty: return Text("Tomt")
        case .unknown: return Text("Okänt läge")
        }
    }

    /// "Sedan 18:48" from the active room session.
    static func occupancyDetail(_ room: StateView) -> Text? {
        guard room.presence.state == .occupied, room.session.state == .active, let started = room.session.startedAt else {
            if room.presence.state == .unknown { return Text("Sensorn vet inte just nu.") }
            return nil
        }
        return Text("Sedan \(LugnFormat.time(started))")
    }

    static func home(_ status: HomeStatus) -> Text {
        switch status {
        case .home: Text("Hemma")
        case .away: Text("Borta")
        case .unknown: Text("Hemstatus okänd")
        }
    }

    static func homeTone(_ status: HomeStatus) -> LugnTone {
        switch status {
        case .home: .good
        case .away: .neutral
        case .unknown: .warn
        }
    }

    static func personCount(_ count: Int?) -> Text {
        guard let count else { return Text("Antal okänt") }
        return Text("\(count) personer")
    }

    // MARK: Connection

    static func connection(_ state: ConnectionState, source: SnapshotSource) -> Text {
        switch state {
        case .connecting:
            if case .cache = source { return Text("Sparat läge") }
            return Text("Ansluter…")
        case .live: return Text("Live")
        case let .stale(lastContact): return Text("Fördröjd sedan \(LugnFormat.dayAndTime(lastContact))")
        case let .offline(since): return Text("Offline sedan \(LugnFormat.dayAndTime(since))")
        }
    }

    static func connectionTone(_ state: ConnectionState) -> LugnTone {
        switch state {
        case .connecting: .neutral
        case .live: .good
        case .stale: .warn
        case .offline: .bad
        }
    }

    /// Why the app cannot reach Lugn, when it is knowable.
    static func transportProblem(_ error: TransportError) -> Text {
        switch error {
        case .unreachable(.tailscaleDisconnected): Text("Tailscale verkar inte vara anslutet.")
        case .unreachable(.localNetwork): Text("Når inte hemnätet. Är wifi på, och får Lugn använda lokalt nätverk (Inställningar › Integritet)?")
        case .unreachable(.offline): Text("Telefonen har ingen nätverksanslutning.")
        case .unreachable(.timedOut): Text("Lugn svarar inte.")
        case .unreachable(.insecureConnection): Text("Anslutningen nekades: den är inte säker.")
        case .unreachable: Text("Når inte Lugn.")
        case .unauthorized: Text("Ihopparningen gäller inte längre. Para ihop igen.")
        case .forbidden: Text("Den här telefonen saknar behörighet.")
        case .rejected(_, "invalid_pairing_code"): Text("Koden stämmer inte eller har gått ut.")
        case .rejected(_, "host_not_allowed"): Text("Servern känner inte igen adressen. Kontrollera allowedHosts.")
        case .rejected(_, "device_limit_reached"): Text("Lugn har redan max antal telefoner.")
        case .rejected: Text("Lugn sa nej.")
        case .rateLimited: Text("För många försök. Vänta en stund.")
        case .server: Text("Fel hos Lugn.")
        case .invalidResponse: Text("Förstår inte svaret från Lugn.")
        case .notConfigured: Text("Ingen server ihopparad.")
        case .insecureAddress: Text("Okrypterat (http://) går bara i hemnätet. Använd https:// för andra adresser.")
        case .invalidInput: Text("Koden eller namnet ser inte rätt ut.")
        }
    }

    static func addressProblem(_ problem: ServerAddress.Problem) -> Text {
        switch problem {
        case .empty: Text("Ange serverns adress.")
        case .malformed: Text("Adressen går inte att läsa.")
        case .unsupportedScheme: Text("Adressen ska börja med http:// eller https://.")
        case .insecureHTTP: Text("Okrypterat (http://) går bara i hemnätet: .local-namn, lokala IP-adresser eller namn utan punkt. Använd https:// för andra adresser.")
        case .unexpectedComponents: Text("Bara adress och port, ingen sökväg.")
        }
    }

    /// Why a pairing link or scanned code was refused.
    static func linkProblem(_ problem: PairingLink.Problem) -> Text {
        switch problem {
        case .notAPairingLink, .malformedQuery: Text("Det här är ingen länk för att para ihop med Lugn.")
        case .code: Text("Koden i länken ser inte rätt ut.")
        case let .server(address): addressProblem(address)
        }
    }

    // MARK: Commands

    /// What a pending command is doing, phrased for its domain.
    static func phase(_ command: PendingCommand) -> Text {
        switch command.phase {
        case .sending: return Text("Skickar…")
        case .waiting:
            switch command.slot {
            case .scene, .lightPower, .lightBrightness, .lightColour: return Text("Väntar på lamporna")
            case .playback, .volume, .preset, .volumeMode, .fade, .track, .seek, .queue, .shuffle, .repeatMode, .place: return Text("Väntar på spelaren")
            case .bedtime, .routine, .suggestion: return Text("Väntar på Lugn")
            case .switchPower: return Text("Väntar på uttaget")
            case .personCount: return Text("Väntar på sensorn")
            }
        case .slow: return Text("Tar längre tid än vanligt")
        case .confirmed: return Text("Klart")
        case let .failed(failure): return self.failure(failure)
        }
    }

    static func failure(_ failure: CommandFailure) -> Text {
        switch failure {
        case let .rejected(reason) where reason == "light_unavailable": Text("Lampan svarar inte")
        case let .rejected(reason) where reason == "player_unavailable": Text("Spelaren svarar inte")
        case let .rejected(reason) where reason == "switch_unavailable": Text("Uttaget svarar inte")
        case let .rejected(reason) where reason == "rate_limited": Text("För många tryck. Vänta lite.")
        case let .rejected(reason) where reason == "spotify_device_unavailable": Text("Spotify når inte dit")
        case let .rejected(reason) where reason == "spotify_nothing_playing": Text("Inget spelas")
        case .rejected: Text("Lugn sa nej")
        case .transport: Text("Nådde inte Lugn")
        case let .serverFailed(reason) where reason == "spotify_unavailable": Text("Spotify svarar inte")
        case let .serverFailed(reason) where reason == "spotify_command_failed": Text("Spotify sa nej")
        case .serverFailed: Text("Gick inte")
        case .timedOut: Text("Inget svar")
        case .superseded: Text("Ersatt")
        }
    }

    static func phaseTone(_ phase: CommandPhase) -> LugnTone {
        switch phase {
        case .sending, .waiting: .neutral
        case .slow: .warn
        case .confirmed: .good
        case .failed(.superseded): .neutral
        case .failed: .bad
        }
    }

    static func haptic(_ phase: CommandPhase?) -> LugnHaptic? {
        switch phase {
        case .confirmed: .confirmed
        case .failed(.superseded): nil
        case .failed: .failed
        default: nil
        }
    }

    // MARK: Scene tiles (VoiceOver only; the tile itself shows no words)

    static func tilePhase(_ phase: TilePhase, allOff: Bool) -> Text {
        switch phase {
        case .idle: Text("av")
        case .sending: Text("skickar")
        case .waiting: Text("väntar på lamporna")
        case .slow: Text("svarar långsamt")
        case .confirmed: allOff ? Text("släckt") : Text("aktiv")
        case .failed: Text("gick inte, tryck igen")
        case .stale: Text("senast kända, inte bekräftad")
        }
    }

    static var offlineAnnouncement: String { String(localized: "Når inte Lugn.") }

    // MARK: Lighting

    static func lightingStatus(_ lighting: LightingView) -> Text {
        if !lighting.isConverged { return Text("Lamporna ställer om sig") }
        if lighting.hasUnavailableLights { return Text("Alla lampor svarar inte") }
        return Text("Lamporna följer")
    }

    static func lightingTone(_ lighting: LightingView) -> LugnTone {
        lighting.isConverged && !lighting.hasUnavailableLights ? .neutral : .warn
    }

    /// Lugn derives light names from ids ("Desk"); known ids get Swedish labels.
    static func lightName(_ light: LightView) -> String { lightName(light.id, fallback: light.name) }

    static func lightName(_ id: LightID, fallback: String) -> String {
        switch id.rawValue {
        case "lighting.ceiling": String(localized: "Taklampa")
        case "lighting.desk": String(localized: "Skrivbordslampa")
        case "lighting.bed": String(localized: "Sänglampa")
        case "lighting.floor": String(localized: "Golvlampa")
        case "lighting.wled_cct": String(localized: "Ljuslist")
        case "lighting.cleverio_bar": String(localized: "Cleverio-list")
        case "lighting.monitor_backlight": String(localized: "Skärmljus")
        case "lighting.monitor_front", "lighting.yeelight_monitor_front": String(localized: "Skärmljus fram")
        case "lighting.monitor_back", "lighting.yeelight_monitor_back": String(localized: "Skärmljus bak")
        case "lighting.window": String(localized: "Fönsterlampa")
        default: fallback
        }
    }

    /// Chip names in the hold sheet: "Säng", "Skrivbord", "Tak".
    static func shortLightName(_ light: LightView) -> String { shortLightName(light.id, fallback: light.name) }

    static func shortLightName(_ id: LightID, fallback: String) -> String {
        switch id.rawValue {
        case "lighting.ceiling": String(localized: "Tak")
        case "lighting.desk": String(localized: "Skrivbord")
        case "lighting.bed": String(localized: "Säng")
        case "lighting.floor": String(localized: "Golv")
        case "lighting.wled_cct": String(localized: "Ljuslist")
        case "lighting.cleverio_bar": String(localized: "Cleverio")
        case "lighting.monitor_backlight": String(localized: "Skärm")
        case "lighting.monitor_front", "lighting.yeelight_monitor_front": String(localized: "Skärm fram")
        case "lighting.monitor_back", "lighting.yeelight_monitor_back": String(localized: "Skärm bak")
        case "lighting.window": String(localized: "Fönster")
        default: fallback
        }
    }

    /// The colour fader's eight hues, bottom to top.
    static func hueName(_ band: Int) -> String {
        switch band {
        case 0: String(localized: "Rosa")
        case 1: String(localized: "Lila")
        case 2: String(localized: "Blått")
        case 3: String(localized: "Himmel")
        case 4: String(localized: "Grönt")
        case 5: String(localized: "Gult")
        case 6: String(localized: "Orange")
        default: String(localized: "Rött")
        }
    }

    static func kelvinName(_ kelvin: Double) -> String {
        switch KelvinRamp.name(kelvin) {
        case .glod: String(localized: "glöd")
        case .varmt: String(localized: "varmt")
        case .neutralt: String(localized: "neutralt")
        case .svalt: String(localized: "svalt")
        case .dagsljus: String(localized: "dagsljus")
        }
    }

    static func lightState(_ light: LightView) -> Text {
        switch light.availability {
        case .unavailable: return Text("Svarar inte")
        case .available, .degraded:
            switch light.observed.power {
            case true?:
                if let brightness = light.observed.brightness { return Text("\(brightness) %") }
                return Text("På")
            case false?: return Text("Av")
            case nil: return Text("Okänt")
            }
        }
    }

    static func lightOwnership(_ light: LightView) -> Text? {
        if light.externalControl { return Text("Effekt") }
        if !light.overridden.isEmpty { return Text("Ändrad för hand") }
        if light.matchesIntent == false { return Text("På väg") }
        return nil
    }

    static func sceneSymbol(_ icon: SceneIcon?) -> String? {
        switch icon {
        case .power?: "power"
        case .moon?: "moon"
        case .sun?: "sun.max"
        case .deskLamp?: "lamp.desk"
        case .film?: "play.rectangle"
        case .discoBall?: "sparkles"
        case .unknown?, nil: nil
        }
    }

    // MARK: Music

    static func playerName(_ target: MusicTargetView) -> String {
        switch target.id.rawValue {
        case "music.room": String(localized: "Högtalarna")
        default: target.id.rawValue.replacingOccurrences(of: "music.", with: "").capitalized
        }
    }

    static func playback(_ playback: Playback) -> Text {
        switch playback {
        case .playing: Text("Spelar")
        case .paused: Text("Pausad")
        case .idle: Text("Tyst")
        case .off: Text("Avstängd")
        case .unknown: Text("Okänt")
        }
    }

    static func preset(_ preset: MusicPreset) -> Text {
        switch preset {
        case .spotifyDJ: Text("Spotify DJ")
        case .optical: Text("Optical")
        case .unknown: Text("Okänd källa")
        }
    }

    /// Server playback policy (`MusicPlaybackActivityReason`).
    static func playbackReason(_ policy: PlaybackPolicy?) -> Text? {
        guard let policy else { return nil }
        if policy.quietHours { return Text("Startar inte automatiskt 23–06.") }
        if policy.manualPause { return Text("Pausad av dig. Startar inte av sig själv.") }
        switch policy.activityReason {
        case "home_away": return Text("Du är borta. Automatiken vilar.")
        case "presence_unknown": return Text("Rummets läge är okänt.")
        case "confirmed_empty": return Text("Rummet är tomt.")
        case "player_unavailable": return Text("Spelaren svarar inte.")
        case "awaiting_new_entry": return Text("Startar vid nästa nya entré.")
        default: return nil
        }
    }

    static func repeatMode(_ mode: SpotifyRepeat) -> Text {
        switch mode {
        case .off: Text("Av")
        case .context: Text("Listan")
        case .track: Text("Spåret")
        }
    }

    // MARK: Environment

    static func airTone(_ level: AirLevel) -> LugnTone {
        switch level {
        case .good: .neutral
        case .elevated: .warn
        case .poor: .bad
        }
    }

    static func air(_ level: AirLevel?) -> Text {
        switch level {
        case .good?: Text("Luften är bra")
        case .elevated?: Text("Dags att vädra")
        case .poor?: Text("Vädra nu")
        case nil: Text("Inga färska mätvärden")
        }
    }

    // MARK: Routines

    static func wakeMode(_ mode: WakeMode) -> Text {
        switch mode {
        case .auto: Text("Ljuset tänds sakta")
        case .button: Text("Visar God morgon-knappen")
        case .unknown: Text("Okänt läge")
        }
    }

    // MARK: Why

    static func whySymbol(_ domain: WhyDomain) -> String {
        switch domain {
        case .presence: "figure.walk"
        case .lighting: "lightbulb"
        case .music: "music.note"
        case .home: "house"
        case .system: "gearshape"
        case .other: "circle"
        }
    }

    static func whyTone(_ outcome: WhyOutcome) -> LugnTone {
        switch outcome {
        case .failed: .bad
        case .skipped: .warn
        case .acted, .observed, .unknown: .neutral
        }
    }
}
