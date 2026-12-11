import Foundation
@testable import Lugn
import LugnKit
import Testing

/// Which sheet the root presents, and what a first run looks like.
@MainActor
@Suite("Root sheets and first run")
struct RootSheetTests {
    let offer = PairingOffer(server: URL(string: "http://192.168.1.20:8789")!, code: "ABCD-EFGH", origin: .link)

    @Test func anOfferReplacesSheetsThatCannotConfirmIt() {
        for sheet: RootSheet? in [nil, .device(.presence), .privacy, .device(.scenes)] {
            #expect(RootSheet.shown(sheet, offer: offer)?.id == RootSheet.offer(offer).id)
            #expect(RootSheet.keptForLink(sheet) == nil, "nothing reappears after the pairing")
        }
    }

    @Test func settingsAndThePairingPageConfirmOffersThemselves() {
        for sheet: RootSheet in [.settings, .pairing] {
            #expect(RootSheet.shown(sheet, offer: offer)?.id == sheet.id)
            #expect(RootSheet.keptForLink(sheet)?.id == sheet.id)
        }
        #expect(RootSheet.shown(.privacy, offer: nil)?.id == "privacy")
    }

    @Test func aFirstRunAsksToPairInsteadOfShowingTheExampleRoom() {
        let defaults = UserDefaults.standard
        let saved = defaults.object(forKey: AppModel.Keys.transport)
        defaults.removeObject(forKey: AppModel.Keys.transport)
        defer { defaults.set(saved, forKey: AppModel.Keys.transport) }

        let model = AppModel(credentialStore: NoCredentials())
        #expect(model.transportKind == .live)
        #expect(model.needsPairing)
        switch StatusPill.content(model: model, store: model.store) {
        case nil: #expect(model.store.snapshot == nil, "the placeholder offers pairing, not the toolbar")
        case .pair?: #expect(model.store.snapshot != nil, "an old room on screen gets Para ihop in the toolbar")
        default: Issue.record("an unpaired phone is not marked as anything else")
        }

        model.select(.mock)
        #expect(!model.needsPairing)
        if case .example? = StatusPill.content(model: model, store: model.store) {} else {
            Issue.record("the example room is marked Exempel")
        }
    }
}

private struct NoCredentials: CredentialStore {
    func load() -> DeviceCredentials? { nil }
    func save(_ credentials: DeviceCredentials) throws {}
    func delete() {}
}
