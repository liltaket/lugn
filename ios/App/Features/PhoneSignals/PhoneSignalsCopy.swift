import LugnKit
import LugnSignals
import SwiftUI

/// Phone-signal domain → Swedish. Every literal is a String Catalog key.
enum SignalCopy {
    static func title(_ signal: SignalID) -> Text {
        switch signal {
        case .app: Text("Appaktivitet")
        case .geofence: Text("Hemma/borta")
        case .power: Text("Laddning")
        case .network: Text("Nätverk")
        case .focus: Text("Fokus och sömn")
        case .wakeAlarm: Text("Väckarklocka")
        case .motion: Text("Rörelse")
        }
    }

    static func symbol(_ signal: SignalID) -> String {
        switch signal {
        case .app: "iphone"
        case .geofence: "house"
        case .power: "battery.100.bolt"
        case .network: "wifi"
        case .focus: "moon"
        case .wakeAlarm: "alarm"
        case .motion: "figure.walk"
        }
    }

    static func explanation(_ signal: SignalID) -> Text {
        switch signal {
        case .app: Text("När appen öppnas, går till bakgrunden eller väcks. Säger att telefonen lever.")
        case .geofence: Text("Bara \"hemma\" eller \"borta\" när du korsar cirkeln runt hemmet. Aldrig koordinater.")
        case .power: Text("Om telefonen laddar och batterinivån.")
        case .network: Text("Wifi eller mobilnät, och om Lugn-servern svarar i hemnätet. Wifi-namnet läses aldrig.")
        case .focus, .wakeAlarm, .motion: Text("Kommer senare.")
        }
    }

    /// The status line under a signal's toggle.
    static func status(_ signal: SignalID, in status: HubStatus) -> Text {
        if let blocker = status.blockers[signal] { return Self.blocker(blocker) }
        switch signal {
        case .geofence:
            switch status.environment?.location {
            case .always:
                if status.environment?.preciseLocation == false { return Text("Ungefärlig plats – fungerar inte") }
                return Text("Alltid")
            case .whenInUse: return Text("Bara när appen används")
            default: return Text("På")
            }
        case .power:
            return Text("Vid varje väckning och medan appen är öppen")
        default:
            return Text("På")
        }
    }

    static func blocker(_ blocker: SignalBlocker) -> Text {
        switch blocker {
        case .notImplemented: Text("Kommer senare")
        case .masterOff: Text("Avstängt")
        case .notPaired: Text("Inte ihopparad")
        case .disabledLocally: Text("Av")
        case .disabledOnServer: Text("Avstängd på servern")
        case .needsHome: Text("Placera hemmet först")
        case .needsPermission: Text("Platsbehörighet saknas")
        }
    }

    static func wake(_ reason: WakeReason) -> Text {
        switch reason {
        case .launch: Text("Appstart")
        case .backgroundLaunch: Text("Start i bakgrunden")
        case .foreground: Text("Appen öppnades")
        case .background: Text("Till bakgrunden")
        case .geofence: Text("Hemma/borta")
        case .backgroundRefresh: Text("Bakgrundsuppdatering")
        case .reachability: Text("Nätverket ändrades")
        case .periodic: Text("Var femte minut")
        case .live: Text("Ändring medan appen körs")
        case .manual: Text("Skicka nu")
        case .retry: Text("Nytt försök")
        }
    }

    /// "Lämnade hemmet", "Laddar (62 %)", …
    static func summary(_ entry: ActivityEntry) -> Text {
        guard let payload = entry.observation?.payload else {
            return Text("\(title(entry.signal)): okänt läge")
        }
        switch payload {
        case let .app(state):
            switch state {
            case .foreground: return Text("Appen är öppen")
            case .background: return Text("Appen gick till bakgrunden")
            case .heartbeat, .unknown: return Text("Appen vaknade i bakgrunden")
            }
        case let .geofence(zone, transition):
            if zone == HomeZone.defaultID {
                return transition == .enter ? Text("Kom hem") : Text("Lämnade hemmet")
            }
            return transition == .enter ? Text("Kom till \(zone)") : Text("Lämnade \(zone)")
        case let .power(charging, level):
            let percent = level.map { Int(($0 * 100).rounded()) }
            switch (charging, percent) {
            case let (true?, p?): return Text("Laddar (\(p) %)")
            case let (false?, p?): return Text("Laddar inte (\(p) %)")
            case (true?, nil): return Text("Laddar")
            case (false?, nil): return Text("Laddar inte")
            case let (nil, p?): return Text("Batteri \(p) %")
            case (nil, nil): return Text("Laddning okänd")
            }
        case let .network(kind, home):
            switch (kind, home) {
            case (.wifi, true?): return Text("Wifi, hemnätet")
            case (.wifi, false?): return Text("Wifi, inte hemnätet")
            case (.wifi, nil): return Text("Wifi")
            case (.cellular, _): return Text("Mobilnät")
            case (.none, _): return Text("Inget nätverk")
            case (.unknown, true?): return Text("Annat nätverk, hemnätet")
            case (.unknown, _): return Text("Annat nätverk")
            }
        case .focus, .wakeAlarm, .motion:
            return title(entry.signal)
        }
    }

    static func entryStatus(_ status: ActivityEntry.Status) -> Text {
        switch status {
        case .pending: Text("Väntar")
        case .sending: Text("Skickas…")
        case let .retrying(at, _): Text("Misslyckades – nytt försök \(at, format: .dateTime.hour().minute())")
        case let .delivered(result, _, at):
            switch result {
            case .duplicate: Text("Redan mottagen \(at, format: .dateTime.hour().minute())")
            case .superseded: Text("Skickad, servern hade nyare \(at, format: .dateTime.hour().minute())")
            default: Text("Skickad \(at, format: .dateTime.hour().minute())")
            }
        case let .rejected(reason): Text("Avvisad av servern: \(serverReason(reason))")
        case let .ignored(reason): Text("Ignorerad av servern: \(serverReason(reason))")
        case .expired: Text("För gammal – kastad")
        case let .invalid(code): Text("Ogiltig (\(code)) – kastad")
        case .replaced: Text("Ersatt av nyare")
        case let .purged(reason): Text("Borttagen: \(skip(reason))")
        case let .discarded(why):
            switch why {
            case .newPairing: Text("Kastad: ny ihopparning")
            case .cleared: Text("Kastad: kön rensades")
            case .evicted: Text("Kastad: kön var full")
            case .unknownStatus: Text("Okänt svar från servern")
            }
        case let .skipped(reason): Text("Ignorerad: \(skip(reason))")
        case .storageFailed: Text("Kunde inte sparas")
        }
    }

    static func tone(_ status: ActivityEntry.Status) -> Color {
        switch status {
        case .delivered: .green
        case .pending, .sending: .secondary
        case .retrying: .orange
        case .rejected, .invalid, .storageFailed: .red
        default: .secondary
        }
    }

    static func skip(_ reason: SkipReason) -> Text {
        switch reason {
        case .masterOff: Text("telefonsignaler avstängda")
        case .disabledLocally: Text("signalen avstängd")
        case .disabledOnServer: Text("avstängd på servern")
        case .notPaired: Text("inte ihopparad")
        case .unchanged: Text("oförändrat")
        case .unknownState: Text("okänt läge")
        case .sameState: Text("samma läge som förut")
        case .noPermission: Text("behörighet saknas")
        case .noHome: Text("inget hem placerat")
        }
    }

    static func serverReason(_ reason: String?) -> Text {
        switch reason {
        case "stale": Text("för gammal")
        case "future_timestamp": Text("klockan går före")
        case "sequence_reused": Text("sekvensnummer återanvänt")
        case "signal_disabled": Text("signalen avstängd där")
        case "older_than_current": Text("äldre än serverns")
        case let other?: Text(verbatim: other)
        case nil: Text("okänd orsak")
        }
    }

    static func permission(_ permission: LocationPermission) -> Text {
        switch permission {
        case .always: Text("Alltid")
        case .whenInUse: Text("När appen används")
        case .denied: Text("Nekad")
        case .restricted: Text("Begränsad")
        case .notDetermined: Text("Inte frågat ännu")
        case .unavailable: Text("Okänd")
        }
    }

    static func flush(_ outcome: FlushOutcome) -> Text {
        switch outcome.stop {
        case .empty: Text("Allt skickat")
        case .notPaired: Text("Inte ihopparad")
        case .halted: Text("Stoppad: servern känner inte igen telefonen. Para ihop igen.")
        case let .waiting(until, cause):
            switch cause {
            case .rateLimited: Text("Servern bad oss vänta till \(until, format: .dateTime.hour().minute().second())")
            case .configuration: Text("Servern tar inte emot just nu. Nytt försök \(until, format: .dateTime.hour().minute())")
            case .transport: Text("Når inte servern. Nytt försök \(until, format: .dateTime.hour().minute().second())")
            }
        case .storage: Text("Kunde inte läsa eller spara kön")
        case .cancelled: Text("Avbrutet, fortsätter vid nästa väckning")
        }
    }
}
