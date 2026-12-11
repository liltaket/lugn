import Foundation
import LugnKit

/// The phone-observation routes of the paired server.
public protocol ObservationUploader: Sendable {
    func config() async throws(TransportError) -> PhoneConfigResponse
    func post(_ batch: PhoneObservationBatch) async throws(TransportError) -> PhoneObservationResponse
    /// Does the server answer on its paired address right now? (Home-network hint.)
    func answers() async -> Bool
}

extension LiveTransport: ObservationUploader {
    public func config() async throws(TransportError) -> PhoneConfigResponse {
        try await phoneConfig()
    }

    public func post(_ batch: PhoneObservationBatch) async throws(TransportError) -> PhoneObservationResponse {
        try await postPhoneObservations(batch)
    }

    public func answers() async -> Bool {
        await answers(timeout: 1.5)
    }
}

/// Who the phone is paired with.
public struct PairedServer: Sendable, Equatable {
    public var deviceId: String
    public var host: String
    /// Plain HTTP on the LAN (or loopback): an answer means "on the home network".
    public var isLocalNetwork: Bool

    public init(deviceId: String, host: String, isLocalNetwork: Bool) {
        self.deviceId = deviceId
        self.host = host
        self.isLocalNetwork = isLocalNetwork
    }
}

/// Resolves the current pairing on every use, so a new pairing or an unpair
/// in Inställningar takes effect on the next send without any wiring.
public protocol ServerLink: Sendable {
    func current() -> (server: PairedServer, uploader: any ObservationUploader)?
}

/// The app's real link: the Keychain credentials the rest of the app uses,
/// and the same `LiveTransport`. The token only goes to the server that
/// issued it (the stored base URL), never to a typed or linked URL.
public struct CredentialServerLink: ServerLink {
    private let store: any CredentialStore

    public init(store: any CredentialStore = KeychainCredentialStore()) {
        self.store = store
    }

    public func current() -> (server: PairedServer, uploader: any ObservationUploader)? {
        guard let credentials = store.load(),
              case .success = ServerAddress.parse(credentials.baseURL.absoluteString) else { return nil }
        let host = credentials.baseURL.host() ?? ""
        let server = PairedServer(
            deviceId: credentials.deviceId.rawValue,
            host: ServerAddress.displayHost(credentials.baseURL),
            isLocalNetwork: ServerAddress.isLocalNetwork(host)
        )
        return (server, LiveTransport(configuration: .init(baseURL: credentials.baseURL, token: credentials.token)))
    }
}
