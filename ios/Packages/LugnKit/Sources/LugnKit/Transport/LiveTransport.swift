import Foundation
import Synchronization

/// HTTP + SSE client for the server's paired-device API (`/api/v1`).
///
/// - Base URL: production is `tailscale serve` HTTPS on a MagicDNS name. The
///   Host header (from the URL) must match the server's `device.allowedHosts`.
/// - Auth: `Authorization: Bearer <token>`; `401` means the token is gone.
/// - Commands: idempotent by `requestId`, so a lost response is retried with
///   the same id (the server answers `replayed: true` instead of acting twice).
/// - Events: SSE, ids `<instanceId>-<revision>`, resumed with `Last-Event-ID`.
///   Heartbeats every ~15 s; 45 s of silence is a dead stream.
public struct LiveTransport: LugnTransport {
    public struct Configuration: Sendable {
        public var baseURL: URL
        public var token: String
        /// Silence after which the stream is treated as dead (contract: 45 s).
        public var deadStreamAfter: Duration
        /// Retries of a command whose response was lost.
        public var commandRetries: Int

        public init(baseURL: URL, token: String, deadStreamAfter: Duration = .seconds(45), commandRetries: Int = 2) {
            self.baseURL = baseURL
            self.token = token
            self.deadStreamAfter = deadStreamAfter
            self.commandRetries = commandRetries
        }
    }

    public let configuration: Configuration
    let session: URLSession

    public init(configuration: Configuration, session: URLSession = LiveTransport.defaultSession) {
        self.configuration = configuration
        self.session = session
    }

    /// A standard (not background) session: no cookies, no cache, and a
    /// request timeout above the 45 s dead-stream rule.
    public static let defaultSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 60
        configuration.waitsForConnectivity = false
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: configuration)
    }()

    // MARK: Pairing (no token yet)

    /// `POST /api/v1/pair` with a one-time code. Store the result in a
    /// `CredentialStore`; the token is not shown again.
    public static func pair(
        baseURL: URL,
        code: String,
        deviceName: String,
        appVersion: String?,
        session: URLSession = LiveTransport.defaultSession
    ) async throws(TransportError) -> DeviceCredentials {
        // Pairing is unauthenticated: this request never carries a token.
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard PairingLink.isValidCode(code), let name = DeviceName.normalized(deviceName) else { throw .invalidInput }
        guard case .success = ServerAddress.parse(baseURL.absoluteString) else { throw .insecureAddress }
        let body = PairRequest(code: code, name: name, appVersion: appVersion)
        var request = URLRequest(url: baseURL.appending(path: "api/v1/pair"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try encode(body)
        let response: PairResponse = try await perform(request, session: session, host: baseURL.host())
        guard response.apiVersion == StateView.supportedAPIVersion else {
            throw .invalidResponse("apiVersion \(response.apiVersion)")
        }
        return DeviceCredentials(baseURL: baseURL, deviceId: response.deviceId, token: response.token)
    }

    // MARK: Reads

    /// `GET /api/v1/me`: confirms the token and returns the server clock.
    public func me() async throws(TransportError) -> MeResponse {
        try await Self.perform(authorized("api/v1/me"), session: session, host: host)
    }

    public func fetchState() async throws(TransportError) -> StateView {
        let state: StateView = try await Self.perform(authorized("api/v1/state"), session: session, host: host)
        guard state.apiVersion == StateView.supportedAPIVersion else {
            throw .invalidResponse("apiVersion \(state.apiVersion)")
        }
        return state
    }

    // MARK: Commands

    public func send(_ command: RoomCommand, id: CommandID) async throws(TransportError) -> CommandAck {
        let wire = command.wire
        let response: CommandResponse = try await post("api/v1/commands", CommandRequest(requestId: id, command: wire.command, input: wire.input))
        return CommandAck(response)
    }

    // MARK: Settings

    /// `POST /api/v1/settings` (scope `settings:write`). Same idempotency as
    /// commands: a lost answer is retried with the same `requestId` and the
    /// server replays its stored answer instead of saving twice.
    public func change(_ setting: SettingChange, id: CommandID) async throws(TransportError) -> SettingResponse {
        let wire = setting.wire
        return try await post("api/v1/settings", SettingRequest(requestId: id, command: wire.command, input: wire.input))
    }

    public func scopes() async throws(TransportError) -> [DeviceScope]? {
        try await me().device.scopes
    }

    /// POSTs an idempotent request, retrying a lost connection with the
    /// identical body. Server answers (including errors) are final.
    private func post<Response: Decodable>(_ path: String, _ body: CommandRequest) async throws(TransportError) -> Response {
        var request = authorized(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try Self.encode(body)

        var attempt = 0
        while true {
            do {
                return try await Self.perform(request, session: session, host: host)
            } catch {
                // Only a lost connection is ambiguous; the same requestId makes
                // the retry safe.
                guard case .unreachable = error, attempt < configuration.commandRetries else { throw error }
                attempt += 1
                try? await Task.sleep(for: .milliseconds(400 * attempt))
            }
        }
    }

    // MARK: Events

    public func events(lastEventID: String?) -> AsyncThrowingStream<RoomEvent, any Error> {
        var request = authorized("api/v1/events")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if let lastEventID { request.setValue(lastEventID, forHTTPHeaderField: "Last-Event-ID") }
        request.timeoutInterval = 60
        let streamRequest = request
        let session = self.session
        let host = self.host
        let deadAfter = configuration.deadStreamAfter

        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await Self.stream(streamRequest, session: session, host: host, deadAfter: deadAfter, lastEventID: lastEventID) {
                        continuation.yield($0)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private static func stream(
        _ request: URLRequest,
        session: URLSession,
        host: String?,
        deadAfter: Duration,
        lastEventID: String?,
        yield: @escaping @Sendable (RoomEvent) -> Void
    ) async throws {
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: request)
        } catch {
            throw map(error, host: host)
        }
        guard let http = response as? HTTPURLResponse else { throw TransportError.invalidResponse("not HTTP") }
        guard http.statusCode == 200 else {
            var body = Data()
            for try await byte in bytes {
                body.append(byte)
                if body.count > 16_384 { break }
            }
            throw error(status: http.statusCode, body: body, headers: http)
        }

        let watchdog = Watchdog(deadAfter: deadAfter)
        let reader = Task {
            var splitter = SSELineSplitter()
            var parser = SSEParser(lastEventID: lastEventID)
            var reconnectionTime: Int?
            for try await byte in bytes {
                guard let line = splitter.feed(byte) else { continue }
                watchdog.touch()
                let message = parser.feed(line)
                if parser.reconnectionTime != reconnectionTime, let milliseconds = parser.reconnectionTime {
                    reconnectionTime = milliseconds
                    yield(.retry(.milliseconds(milliseconds)))
                }
                guard let message else { continue }
                if let event = try RoomEvent.decode(message) { yield(event) }
            }
        }
        // One-shot deadline: sleeps until the stream would be dead, and only
        // sleeps again (for the remainder) when something arrived meanwhile.
        let monitor = Task {
            while !Task.isCancelled {
                let remaining = watchdog.remaining
                if remaining <= .zero {
                    reader.cancel()
                    return
                }
                try? await Task.sleep(for: remaining)
            }
        }
        defer { monitor.cancel() }
        do {
            try await withTaskCancellationHandler {
                try await reader.value
            } onCancel: {
                reader.cancel()
            }
        } catch {
            if watchdog.isExpired { throw TransportError.unreachable(.timedOut) }
            if Task.isCancelled { throw CancellationError() }
            if error is DecodingError { throw TransportError.invalidResponse("event: \(error)") }
            throw map(error, host: host)
        }
        if watchdog.isExpired { throw TransportError.unreachable(.timedOut) }
    }

    // MARK: Plumbing

    var host: String? { configuration.baseURL.host() }

    func authorized(_ path: String) -> URLRequest {
        var request = URLRequest(url: configuration.baseURL.appending(path: path))
        request.setValue("Bearer \(configuration.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    static func encode(_ value: some Encodable) throws(TransportError) -> Data {
        do { return try JSONEncoder.lugn().encode(value) } catch { throw .invalidResponse("encode: \(error)") }
    }

    static func perform<Response: Decodable>(_ request: URLRequest, session: URLSession, host: String?) async throws(TransportError) -> Response {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw map(error, host: host)
        }
        guard let http = response as? HTTPURLResponse else { throw .invalidResponse("not HTTP") }
        guard (200..<300).contains(http.statusCode) else {
            throw error(status: http.statusCode, body: data, headers: http)
        }
        do {
            return try JSONDecoder.lugn().decode(Response.self, from: data)
        } catch {
            throw .invalidResponse("\(Response.self): \(error)")
        }
    }

    static func error(status: Int, body: Data, headers: HTTPURLResponse) -> TransportError {
        let api = try? JSONDecoder().decode(APIErrorBody.self, from: body)
        switch status {
        // A wrong pairing code is also 401, but it is not a token failure.
        case 401: return api?.error == "invalid_pairing_code" ? .rejected(status: status, code: api?.error) : .unauthorized
        case 403: return .forbidden(code: api?.error)
        case 429:
            let header = headers.value(forHTTPHeaderField: "Retry-After").flatMap { Int($0) }
            return .rateLimited(retryAfter: api?.retryAfterSeconds ?? header)
        case 400..<500: return .rejected(status: status, code: api?.error)
        default: return .server(status: status, code: api?.error)
        }
    }

    static func map(_ error: any Error, host: String?) -> TransportError {
        if let error = error as? TransportError { return error }
        guard let urlError = error as? URLError else { return .unreachable }
        let tailscale = ServerAddress.isTailscale(host)
        let local = host.map(ServerAddress.isLocalNetwork) ?? false
        switch urlError.code {
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff:
            return .unreachable(local ? .localNetwork : .offline)
        case .cannotFindHost, .dnsLookupFailed:
            return .unreachable(tailscale ? .tailscaleDisconnected : local ? .localNetwork : .unknown)
        case .cannotConnectToHost:
            return .unreachable(tailscale ? .tailscaleDisconnected : .unknown)
        case .timedOut:
            return .unreachable(tailscale ? .tailscaleDisconnected : .timedOut)
        case .appTransportSecurityRequiresSecureConnection, .secureConnectionFailed, .serverCertificateUntrusted,
             .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
            return .unreachable(.insecureConnection)
        default:
            return .unreachable
        }
    }
}

/// Tracks the last stream activity for the dead-stream rule.
private final class Watchdog: Sendable {
    private let last: Mutex<ContinuousClock.Instant>
    private let deadAfter: Duration

    init(deadAfter: Duration) {
        self.deadAfter = deadAfter
        self.last = Mutex(.now)
    }

    func touch() { last.withLock { $0 = .now } }

    var isExpired: Bool { remaining <= .zero }

    /// Time left before the stream counts as dead.
    var remaining: Duration { last.withLock { deadAfter - (ContinuousClock.now - $0) } }
}
