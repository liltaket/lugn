import Foundation
import LugnKit
import Synchronization
import Testing

/// Answers URLSession requests from a per-test handler and records them.
final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    struct Reply: Sendable {
        var status: Int
        var headers: [String: String] = ["Content-Type": "application/json"]
        var body: Data
        /// Chunks sent after the body, with a pause before each (SSE).
        var trailing: [(delay: Duration, data: Data)] = []
        /// Fail with this error instead of answering.
        var failure: URLError.Code?
    }

    typealias Handler = @Sendable (URLRequest, Int) -> Reply

    private static let state = Mutex<(handlers: [String: Handler], requests: [String: [URLRequest]])>(([:], [:]))
    private var streaming: Task<Void, Never>?

    /// Each test uses its own host so parallel tests do not collide.
    static func register(host: String, _ handler: @escaping Handler) {
        state.withLock {
            $0.handlers[host] = handler
            $0.requests[host] = []
        }
    }

    static func requests(host: String) -> [URLRequest] {
        state.withLock { $0.requests[host] ?? [] }
    }

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        configuration.timeoutIntervalForRequest = 60
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var request = self.request
        if request.httpBody == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
            stream.close()
            request.httpBody = data
        }
        let host = request.url?.host() ?? ""
        let (handler, attempt) = Self.state.withLock { state -> (Handler?, Int) in
            state.requests[host, default: []].append(request)
            return (state.handlers[host], state.requests[host]!.count)
        }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        let reply = handler(request, attempt)
        if let failure = reply.failure {
            client?.urlProtocol(self, didFailWithError: URLError(failure))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.body)
        guard !reply.trailing.isEmpty else {
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let box = UncheckedBox(value: self)
        let trailing = reply.trailing
        streaming = Task.detached { [box, trailing] in
            let instance = box.value
            for chunk in trailing {
                try? await Task.sleep(for: chunk.delay)
                if Task.isCancelled { return }
                instance.client?.urlProtocol(instance, didLoad: chunk.data)
            }
            instance.client?.urlProtocolDidFinishLoading(instance)
        }
    }

    override func stopLoading() {
        streaming?.cancel()
    }
}

/// URLProtocol's client is not Sendable; the stub only touches it serially.
struct UncheckedBox<Value>: @unchecked Sendable {
    let value: Value
}

@Suite("Live transport (stubbed HTTP)")
struct LiveTransportTests {
    func transport(host: String, deadAfter: Duration = .seconds(45)) -> LiveTransport {
        LiveTransport(
            configuration: .init(baseURL: URL(string: "https://\(host):8789")!, token: "lgn1.dev_test.secret", deadStreamAfter: deadAfter),
            session: StubURLProtocol.session()
        )
    }

    func fixture(_ path: String) throws -> Data { try TestFixtures.library.data(path) }

    @Test func pairsWithTheOneTimeCode() async throws {
        let host = "pair.test"
        let body = try fixture("api/pair-response.json")
        StubURLProtocol.register(host: host) { _, _ in .init(status: 201, body: body) }

        let credentials = try await LiveTransport.pair(
            baseURL: URL(string: "https://\(host):8789")!, code: " jnaj-4are ", deviceName: "Testtelefon", appVersion: "0.1.0",
            session: StubURLProtocol.session()
        )
        #expect(credentials.deviceId == "dev_abcdefghijklmnop")
        #expect(credentials.token.hasPrefix("lgn1."))

        let request = try #require(StubURLProtocol.requests(host: host).first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path() == "/api/v1/pair")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        let sent = try JSONDecoder().decode(PairRequest.self, from: request.httpBody ?? Data())
        #expect(sent == PairRequest(code: "jnaj-4are", name: "Testtelefon", appVersion: "0.1.0"))
    }

    @Test func wrongPairingCodeIsNotATokenFailure() async throws {
        let host = "badcode.test"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 401, body: Data(#"{"error":"invalid_pairing_code"}"#.utf8)) }
        await #expect(throws: TransportError.rejected(status: 401, code: "invalid_pairing_code")) {
            _ = try await LiveTransport.pair(baseURL: URL(string: "https://\(host)")!, code: "AAAA-BBBB", deviceName: "x", appVersion: nil, session: StubURLProtocol.session())
        }
    }

    @Test func fetchesStateWithBearerToken() async throws {
        let host = "state.test"
        let body = try fixture("api/state.json")
        StubURLProtocol.register(host: host) { _, _ in .init(status: 200, body: body) }

        let state = try await transport(host: host).fetchState()
        #expect(state.eventID == "f1x7e5a3c0de-21")
        let request = try #require(StubURLProtocol.requests(host: host).first)
        #expect(request.url?.absoluteString == "https://\(host):8789/api/v1/state")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer lgn1.dev_test.secret")
        #expect(request.value(forHTTPHeaderField: "Origin") == nil, "browser origins are refused by the server")
    }

    @Test func mapsErrorResponses() async throws {
        let host = "errors.test"
        StubURLProtocol.register(host: host) { request, _ in
            switch request.url?.path() {
            case "/api/v1/state": .init(status: 401, body: Data(#"{"error":"unauthorized"}"#.utf8))
            case "/api/v1/me": .init(status: 429, headers: ["Retry-After": "12"], body: Data(#"{"error":"rate_limited","retryAfterSeconds":7}"#.utf8))
            default: .init(status: 421, body: Data(#"{"error":"host_not_allowed"}"#.utf8))
            }
        }
        let live = transport(host: host)
        await #expect(throws: TransportError.unauthorized) { _ = try await live.fetchState() }
        await #expect(throws: TransportError.rateLimited(retryAfter: 7)) { _ = try await live.me() }
        await #expect(throws: TransportError.rejected(status: 421, code: "host_not_allowed")) {
            _ = try await live.send(.reapplyScene, id: .make())
        }
    }

    @Test func tailscaleHostThatCannotBeReachedSaysSo() async throws {
        let host = "lugn.tail1234.ts.net"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 0, body: Data(), failure: .cannotFindHost) }
        await #expect(throws: TransportError.unreachable(.tailscaleDisconnected)) { _ = try await transport(host: host).fetchState() }
    }

    @Test func commandIsAcceptedAndRetriedWithTheSameRequestID() async throws {
        let host = "commands.test"
        let body = try fixture("api/command-replayed.json")
        // First attempt: the connection drops. Second: the server replays.
        StubURLProtocol.register(host: host) { _, attempt in
            attempt == 1 ? .init(status: 0, body: Data(), failure: .networkConnectionLost) : .init(status: 200, body: body)
        }
        let id = CommandID("7f0a3c52-5a8e-4c1e-9d1a-2f6c8b9e4d10")
        let ack = try await transport(host: host).send(.activateScene("scene.soft_light"), id: id)
        #expect(ack == CommandAck(requestId: id, revision: 18, confirmed: false, replayed: true))

        let requests = StubURLProtocol.requests(host: host)
        #expect(requests.count == 2)
        let bodies = try requests.map { try JSONDecoder().decode(CommandRequest.self, from: $0.httpBody ?? Data()) }
        #expect(bodies[0] == bodies[1], "identical body, so the server can replay")
        #expect(bodies[0].requestId == id)
        #expect(bodies[0].command == "lighting.activateScene")
    }

    @Test func serverRefusalIsNotRetried() async throws {
        let host = "refused.test"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 409, body: Data(#"{"error":"request_id_conflict"}"#.utf8)) }
        await #expect(throws: TransportError.rejected(status: 409, code: "request_id_conflict")) {
            _ = try await transport(host: host).send(.reapplyScene, id: .make())
        }
        #expect(StubURLProtocol.requests(host: host).count == 1)
    }

    @Test func pairingRefusesBadInputBeforeSending() async throws {
        let host = "neverasked.test"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 201, body: Data()) }
        let session = StubURLProtocol.session()
        await #expect(throws: TransportError.invalidInput) {
            _ = try await LiveTransport.pair(baseURL: URL(string: "https://\(host)")!, code: "NOPE", deviceName: "x", appVersion: nil, session: session)
        }
        await #expect(throws: TransportError.invalidInput) {
            _ = try await LiveTransport.pair(baseURL: URL(string: "https://\(host)")!, code: "JNAJ-4ARE", deviceName: " ", appVersion: nil, session: session)
        }
        await #expect(throws: TransportError.insecureAddress) {
            _ = try await LiveTransport.pair(baseURL: URL(string: "http://evil.example.com")!, code: "JNAJ-4ARE", deviceName: "x", appVersion: nil, session: session)
        }
        #expect(StubURLProtocol.requests(host: host).isEmpty)
        #expect(StubURLProtocol.requests(host: "evil.example.com").isEmpty)
    }

    @Test func lanFailuresPointAtTheLocalNetwork() async throws {
        let host = "roomhost.local"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 0, body: Data(), failure: .cannotFindHost) }
        let live = LiveTransport(configuration: .init(baseURL: URL(string: "http://\(host):8789")!, token: "t"), session: StubURLProtocol.session())
        await #expect(throws: TransportError.unreachable(.localNetwork)) { _ = try await live.fetchState() }
    }

    @Test func streamsEventsAndResumesWithLastEventID() async throws {
        let host = "events.test"
        let body = try fixture("api/events.txt")
        StubURLProtocol.register(host: host) { _, _ in
            .init(status: 200, headers: ["Content-Type": "text/event-stream"], body: body,
                  trailing: [(.milliseconds(20), Data("event: heartbeat\ndata: {\"instanceId\":\"f1x7e5a3c0de\",\"revision\":19,\"serverTime\":1794853818000}\n\n".utf8))])
        }
        var events: [RoomEvent] = []
        for try await event in transport(host: host).events(lastEventID: "f1x7e5a3c0de-4") {
            if case .retry = event { continue } // covered by SSERetryTests
            events.append(event)
        }
        #expect(events.count == 6)
        guard case .snapshot = events.first, case let .heartbeat(beat) = events.last else {
            Issue.record("unexpected events \(events)")
            return
        }
        #expect(beat.revision == 19)

        let request = try #require(StubURLProtocol.requests(host: host).first)
        #expect(request.url?.path() == "/api/v1/events")
        #expect(request.value(forHTTPHeaderField: "Last-Event-ID") == "f1x7e5a3c0de-4")
        #expect(request.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer lgn1.dev_test.secret")
    }

    @Test func silentStreamIsDeclaredDead() async throws {
        let host = "silent.test"
        StubURLProtocol.register(host: host) { _, _ in
            .init(status: 200, headers: ["Content-Type": "text/event-stream"], body: Data("retry: 5000\n\n".utf8),
                  trailing: [(.seconds(30), Data())])
        }
        let clock = ContinuousClock()
        let start = clock.now
        await #expect(throws: TransportError.unreachable(.timedOut)) {
            for try await _ in transport(host: host, deadAfter: .milliseconds(300)).events(lastEventID: nil) {}
        }
        #expect(clock.now - start < .seconds(5))
    }

    @Test func streamErrorStatusIsMapped() async throws {
        let host = "stream401.test"
        StubURLProtocol.register(host: host) { _, _ in .init(status: 401, body: Data(#"{"error":"unauthorized"}"#.utf8)) }
        await #expect(throws: TransportError.unauthorized) {
            for try await _ in transport(host: host).events(lastEventID: nil) {}
        }
    }
}
