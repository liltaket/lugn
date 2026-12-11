import Foundation

/// The server's answer to a command request.
public struct CommandAck: Sendable, Equatable {
    public var requestId: CommandID
    /// Server revision at acceptance.
    public var revision: Int
    /// `status: confirmed`: the capability already observed feedback.
    public var confirmed: Bool
    /// The server answered a retried request id from its idempotency store.
    public var replayed: Bool

    public init(requestId: CommandID, revision: Int, confirmed: Bool, replayed: Bool = false) {
        self.requestId = requestId
        self.revision = revision
        self.confirmed = confirmed
        self.replayed = replayed
    }

    public init(_ response: CommandResponse) {
        self.init(requestId: response.requestId, revision: response.revision, confirmed: response.status == .confirmed, replayed: response.replayed)
    }
}

/// One event on the realtime stream.
public enum RoomEvent: Sendable, Equatable {
    /// Full view; first event of a fresh stream, after a restart, or for a
    /// client that fell behind.
    case snapshot(StateView)
    /// Listed sections replace the current ones.
    case patch(StatePatch)
    /// Liveness, every ~15 s, no event id.
    case heartbeat(Heartbeat)
    /// The server's reconnection delay (an SSE `retry:` field).
    case retry(Duration)
}

public enum TransportError: Error, Sendable, Equatable {
    /// No connection. `hint` says why when it is knowable.
    case unreachable(UnreachableHint)
    /// 401: token unknown or revoked. Discard it and pair again.
    case unauthorized
    /// 403: the token lacks the scope.
    case forbidden(code: String?)
    /// 4xx refusal (validation, unknown target, policy, request id conflict).
    case rejected(status: Int, code: String?)
    /// 429; wait `retryAfter` seconds.
    case rateLimited(retryAfter: Int?)
    /// 5xx (`502 command_failed`, …).
    case server(status: Int, code: String?)
    /// The response could not be understood (or a different API version).
    case invalidResponse(String)
    /// No server address or token configured.
    case notConfigured
    /// The server address is not allowed (see `ServerAddress`).
    case insecureAddress
    /// Input refused before sending (e.g. an invalid device name or code).
    case invalidInput

    public enum UnreachableHint: Sendable, Equatable {
        case unknown
        /// DNS or connect failure for a `*.ts.net` host: Tailscale is likely off.
        case tailscaleDisconnected
        /// A LAN host could not be resolved or no network path exists: wifi
        /// off, another network, or Local Network access denied.
        case localNetwork
        /// The device itself has no network.
        case offline
        case timedOut
        /// ATS or TLS refused the connection.
        case insecureConnection
    }

    public static let unreachable = TransportError.unreachable(.unknown)
}

/// The single boundary between the app and a Lugn server.
///
/// Implementations: `MockTransport` (fixtures; default for previews and
/// tests) and `LiveTransport` (`/api/v1` over HTTPS).
public protocol LugnTransport: Sendable {
    /// `GET /api/v1/state`.
    func fetchState() async throws(TransportError) -> StateView

    /// `GET /api/v1/events`. `lastEventID` is the `<instanceId>-<revision>`
    /// of the newest state the client holds, sent as `Last-Event-ID`. The
    /// stream finishes (normally or with a `TransportError`) when the
    /// connection ends; the caller reconnects.
    func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error>

    /// `POST /api/v1/commands`. Returns once the server accepted the intent.
    func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck

    /// `POST /api/v1/settings`. Returns once the setting is saved; `result`
    /// holds the changed part of the `settings` section.
    func change(_ setting: SettingChange, id: CommandID) async throws(TransportError) -> SettingResponse

    /// The token's scopes (`GET /api/v1/me`), or `nil` when this transport
    /// cannot tell.
    func scopes() async throws(TransportError) -> [DeviceScope]?
}

extension LugnTransport {
    public func change(_ setting: SettingChange, id: CommandID) async throws(TransportError) -> SettingResponse {
        throw .notConfigured
    }

    public func scopes() async throws(TransportError) -> [DeviceScope]? { nil }
}
