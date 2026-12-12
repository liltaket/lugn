import Foundation

// Phone observations (`phone:ingest` scope) over the same authenticated
// transport as state and commands. The queue, retries and coalescing live in
// the LugnSignals package; this is only the wire.

extension LiveTransport {
    /// `GET /api/v1/phone/config`: which signals the server accepts and the
    /// maximum observation age. Do not collect disabled signals.
    public func phoneConfig() async throws(TransportError) -> PhoneConfigResponse {
        try await Self.perform(authorized("api/v1/phone/config"), session: session, host: host)
    }

    /// `POST /api/v1/phone/observations` (1–100 events, at most 64 KiB).
    /// Idempotent by `eventId`: resending a batch after a lost response is
    /// harmless, the server answers `duplicate`.
    public func postPhoneObservations(_ batch: PhoneObservationBatch, timeout: TimeInterval = 10) async throws(TransportError) -> PhoneObservationResponse {
        var request = authorized("api/v1/phone/observations")
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = timeout
        request.httpBody = try Self.encode(batch)
        return try await Self.perform(request, session: session, host: host)
    }

    /// `POST /api/v1/health/days` (1–62 days, at most 512 KiB). A day sent
    /// again is merged into the stored one, so resending is harmless.
    public func postHealthDays(_ upload: HealthUpload, timeout: TimeInterval = 30) async throws(TransportError) -> HealthUploadResponse {
        var request = authorized("api/v1/health/days")
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = timeout
        request.httpBody = try Self.encode(upload)
        return try await Self.perform(request, session: session, host: host)
    }

    /// "Does the server answer on its paired address?" A short authenticated
    /// `GET /api/v1/me`. Any HTTP answer from the server counts as reachable
    /// (even 401: something answered on that address); a transport failure
    /// does not.
    public func answers(timeout: TimeInterval) async -> Bool {
        var request = authorized("api/v1/me")
        request.timeoutInterval = timeout
        do {
            let (_, response) = try await session.data(for: request)
            return response is HTTPURLResponse
        } catch {
            return false
        }
    }
}
