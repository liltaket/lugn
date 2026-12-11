import Foundation
import LugnKit
import Synchronization
@testable import LugnSignals

/// A fresh directory per test.
func temporaryDirectory() -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: "lugn-signals-tests/\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

/// Deterministic event ids: `00000000-0000-4000-8000-000000000001`, …
final class SequentialIDs: Sendable {
    private let counter = Mutex(0)

    func next() -> String {
        let n = counter.withLock { $0 += 1; return $0 }
        return String(format: "00000000-0000-4000-8000-%012d", n)
    }

    var make: @Sendable () -> String { { self.next() } }
}

func draft(_ payload: PhoneObservation.Payload, at date: Date, wake: WakeReason = .foreground) -> ObservationDraft {
    ObservationDraft(observedAt: date, payload: payload, wake: wake)
}

/// Applies everything in a batch, the way a healthy server would.
func applied(_ batch: OutgoingBatch, serverTime: Date) -> PhoneObservationResponse {
    PhoneObservationResponse(serverTime: serverTime, results: batch.events.map { .init(eventId: $0.id, status: .applied) })
}
