import Foundation
import LugnKit
import LugnSelf
import Observation
import UIKit

/// Which transport drives the store.
enum TransportKind: String, CaseIterable, Identifiable {
    /// Fixtures in the app bundle, labelled Exempel. Nothing leaves the device.
    case mock
    /// The paired Lugn server over `/api/v1`. Default: a first run asks to
    /// pair instead of showing an invented room.
    case live

    var id: String { rawValue }
}

/// A pairing the user has not confirmed yet. Built from untrusted input (a
/// `lugn://pair` link, a scanned QR code) or from manual entry; both values
/// are already validated.
struct PairingOffer: Identifiable, Equatable {
    enum Origin: Equatable { case link, scan, manual }

    let id = UUID()
    let server: URL
    let code: String
    let origin: Origin

    var host: String { ServerAddress.displayHost(server) }
    var isUnencrypted: Bool { server.scheme == "http" }
}

/// App-level composition: picks the transport, owns the `RoomStore`, and
/// handles pairing.
///
/// Settings live in `UserDefaults`, so launch arguments override them:
/// `-LugnTransport live -LugnServerURL http://192.168.1.20:8789 -LugnScenario away`.
/// The device token lives only in the Keychain, together with the server URL
/// that issued it. The live transport is built from those credentials only,
/// never from a typed or linked URL, so a link cannot redirect an existing token.
@MainActor
@Observable
final class AppModel {
    enum Keys {
        static let transport = "LugnTransport"
        static let scenario = "LugnScenario"
        static let serverURL = "LugnServerURL"
        static let deviceName = "LugnDeviceName"
        static let ownerName = "LugnOwnerName"
        static let mockReadOnly = "LugnMockReadOnly"
    }

    enum PairingState: Equatable {
        case idle
        case pairing
        case failed(PairingFailure)
    }

    enum PairingFailure: Equatable {
        case address(ServerAddress.Problem)
        case code
        case name
        case transport(TransportError)
        case keychain
    }

    private(set) var store: RoomStore
    private(set) var transportKind: TransportKind
    private(set) var scenario: MockScenario
    private(set) var credentials: DeviceCredentials?
    var serverURLText: String
    private(set) var pairingState: PairingState = .idle
    /// Shown as the "Para ihop med <host>?" sheet.
    var pendingOffer: PairingOffer?
    /// A link or scan that was refused, explained in an alert.
    var rejectedLink: PairingLink.Problem?

    @ObservationIgnored private let credentialStore: any CredentialStore
    @ObservationIgnored private let pathWatch = PathWatch()

    init(credentialStore: any CredentialStore = KeychainCredentialStore()) {
        let defaults = UserDefaults.standard
        self.credentialStore = credentialStore
        let kind = defaults.string(forKey: Keys.transport).flatMap(TransportKind.init(rawValue:)) ?? .live
        let scenario = defaults.string(forKey: Keys.scenario).flatMap(MockScenario.init(rawValue:)) ?? .evening
        let credentials = credentialStore.load()
        self.transportKind = kind
        self.scenario = scenario
        self.credentials = credentials
        self.serverURLText = defaults.string(forKey: Keys.serverURL) ?? credentials?.baseURL.absoluteString ?? ""
        // Placeholder; replaced below once `self` is available for callbacks.
        self.store = RoomStore(transport: UnconfiguredTransport(), cache: InMemorySnapshotCache())
        self.store = makeStore()
    }

    var isPaired: Bool { credentials != nil }
    /// The room needs a pairing before it can show anything: first run, or
    /// a token the server rejected.
    var needsPairing: Bool { transportKind == .live && credentials == nil }
    var pairedHost: String? { credentials.map { ServerAddress.displayHost($0.baseURL) } }

    // MARK: Choices

    func select(_ kind: TransportKind) {
        guard kind != transportKind else { return }
        UserDefaults.standard.set(kind.rawValue, forKey: Keys.transport)
        transportKind = kind
        rebuildStore()
    }

    /// Switches the mock scenario. Clears the mock cache, since it belongs to
    /// the previous scenario.
    func select(_ scenario: MockScenario) {
        guard scenario != self.scenario else { return }
        UserDefaults.standard.set(scenario.rawValue, forKey: Keys.scenario)
        self.scenario = scenario
        if transportKind == .mock {
            store.stop()
            store.clearCache()
            rebuildStore()
        }
    }

    func clearCache() {
        store.clearCache()
    }

    // MARK: Pairing offers (untrusted input → confirmation)

    /// `lugn://pair?server=…&code=…` from the system (camera app, Safari, a tap).
    func handle(url: URL) {
        offer(PairingLink.parse(url), origin: .link)
    }

    /// Text from the in-app scanner or the clipboard.
    func handle(scannedText text: String, origin: PairingOffer.Origin = .scan) {
        offer(PairingLink.parse(text), origin: origin)
    }

    /// Manual entry in Inställningar > Server.
    func offerManual(code: String) {
        switch ServerAddress.parse(serverURLText) {
        case let .failure(problem):
            pairingState = .failed(.address(problem))
        case let .success(server):
            let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
            guard PairingLink.isValidCode(code) else {
                pairingState = .failed(.code)
                return
            }
            pairingState = .idle
            pendingOffer = PairingOffer(server: server, code: code, origin: .manual)
        }
    }

    private func offer(_ result: Result<PairingLink, PairingLink.Problem>, origin: PairingOffer.Origin) {
        switch result {
        case let .success(link):
            pairingState = .idle
            pendingOffer = PairingOffer(server: link.server, code: link.code, origin: origin)
        case let .failure(problem):
            rejectedLink = problem
        }
    }

    // MARK: Names

    var rememberedOwnerName: String { UserDefaults.standard.string(forKey: Keys.ownerName) ?? "" }

    func suggestedDeviceName(owner: String) -> String {
        DeviceName.suggestion(
            deviceName: UIDevice.current.name,
            model: UIDevice.current.model,
            remembered: UserDefaults.standard.string(forKey: Keys.deviceName),
            owner: owner
        )
    }

    // MARK: Pairing (after explicit confirmation)

    /// `POST /api/v1/pair` (unauthenticated: no token is ever sent). Only on
    /// success are the new credentials stored, replacing any old ones.
    func confirm(_ offer: PairingOffer, deviceName: String, ownerName: String) async {
        guard let name = DeviceName.normalized(deviceName) else {
            pairingState = .failed(.name)
            return
        }
        pairingState = .pairing
        do throws(TransportError) {
            let credentials = try await LiveTransport.pair(
                baseURL: offer.server,
                code: offer.code,
                deviceName: name,
                appVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
            )
            do {
                try credentialStore.save(credentials)
            } catch {
                pairingState = .failed(.keychain)
                return
            }
            let defaults = UserDefaults.standard
            defaults.set(name, forKey: Keys.deviceName)
            defaults.set(ownerName.trimmingCharacters(in: .whitespacesAndNewlines), forKey: Keys.ownerName)
            defaults.set(offer.server.absoluteString, forKey: Keys.serverURL)
            defaults.set(TransportKind.live.rawValue, forKey: Keys.transport)
            serverURLText = offer.server.absoluteString
            self.credentials = credentials
            pairingState = .idle
            pendingOffer = nil
            transportKind = .live
            rebuildStore(clearingCache: true)
            // A new pairing (perhaps another server) gets the whole history.
            HealthSync.shared.resetHistory()
            sendHealth()
        } catch {
            pairingState = .failed(.transport(error))
        }
    }

    func cancelPairing() {
        pendingOffer = nil
        if pairingState != .pairing { pairingState = .idle }
    }

    /// Forgets the token (the server keeps the device until revoked there).
    func unpair() {
        credentialStore.delete()
        credentials = nil
        if transportKind == .live { rebuildStore(clearingCache: true) }
    }

    // MARK: Store

    /// The app came to the front: connect, and retry at once when the
    /// network path changes while it waits.
    func becameActive() {
        store.start()
        pathWatch.start { [weak self] in self?.store.retryNow() }
        sendHealth()
    }

    /// Health summaries go only to a real, paired server, never in the
    /// example room.
    func sendHealth() {
        guard transportKind == .live, let runtime = SelfRuntime.shared else { return }
        Task { await HealthSync.shared.run(runtime.store) }
    }

    /// The app went to the background: no network at all.
    func enteredBackground() {
        pathWatch.stop()
        store.stop()
    }

    private func rebuildStore(clearingCache: Bool = false) {
        store.stop()
        if clearingCache { store.clearCache() }
        store = makeStore()
        store.start()
    }

    private func makeStore() -> RoomStore {
        switch transportKind {
        case .mock:
            return RoomStore(transport: Self.mockTransport(scenario), cache: FileSnapshotCache.standard(name: "last-room-mock"), timing: Self.timing, staleAfter: 20)
        case .live:
            return RoomStore(
                transport: liveTransport(),
                cache: FileSnapshotCache.standard(name: "last-room-live"),
                timing: Self.timing,
                staleAfter: 20,
                onUnauthorized: { [weak self] in self?.tokenRejected() }
            )
        }
    }

    /// The design's command clock: "slow" (Svarar långsamt) after 2.5 s, but
    /// failed only on a real error or after 60 s, because scenes can take
    /// that long to settle on the server. The fill stays until then.
    static let timing = CommandTiming(slowAfter: 2.5, failAfter: 60, confirmedLinger: 2, failedLinger: 6)

    /// Built from stored credentials only: the token goes to the server that issued it.
    private func liveTransport() -> any LugnTransport {
        guard let credentials else { return UnconfiguredTransport() }
        guard case .success = ServerAddress.parse(credentials.baseURL.absoluteString) else {
            return UnconfiguredTransport(error: .insecureAddress)
        }
        return LiveTransport(configuration: .init(baseURL: credentials.baseURL, token: credentials.token))
    }

    /// 401: the token is unknown or revoked. Discard it; the user pairs again.
    private func tokenRejected() {
        credentialStore.delete()
        credentials = nil
    }

    private static func mockTransport(_ scenario: MockScenario) -> any LugnTransport {
        var configuration = MockConfiguration(scenario: scenario)
        // `-LugnMockReadOnly YES`: a phone paired before settings existed.
        if UserDefaults.standard.bool(forKey: Keys.mockReadOnly) {
            configuration.scopes.removeAll { $0 == .settingsWrite }
        }
        guard let fixtures = FixtureLibrary(bundle: .main),
              let mock = try? MockTransport(fixtures: fixtures, configuration: configuration)
        else { return UnconfiguredTransport(error: .unreachable) }
        return mock
    }
}

/// No server configured (or fixtures missing): the store shows why instead
/// of crashing or pretending.
struct UnconfiguredTransport: LugnTransport {
    var error: TransportError = .notConfigured

    func fetchState() async throws(TransportError) -> StateView { throw error }
    func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
        AsyncThrowingStream { [error] in $0.finish(throwing: error) }
    }
    func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck { throw error }
}
