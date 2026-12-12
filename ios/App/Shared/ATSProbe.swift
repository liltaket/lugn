#if DEBUG
import Foundation
import os

/// Debug-only: `-LugnATSProbe "http://a http://b"` makes one GET per URL at
/// launch and logs the outcome (subsystem se.lugn.app, category ats-probe).
/// It bypasses `ServerAddress` on purpose, to observe what App Transport
/// Security itself allows with this Info.plist. The plist is identical in
/// Debug and Release, so the result describes both.
enum ATSProbe {
    private static let logger = Logger(subsystem: "se.lugn.app", category: "ats-probe")

    static func runIfRequested() {
        guard let list = UserDefaults.standard.string(forKey: "LugnATSProbe") else { return }
        let urls = list.split(separator: " ").compactMap { URL(string: String($0)) }
        Task.detached {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 8
            let session = URLSession(configuration: configuration)
            for url in urls {
                do {
                    let (_, response) = try await session.data(from: url)
                    let status = (response as? HTTPURLResponse)?.statusCode ?? -1
                    logger.notice("probe \(url.absoluteString, privacy: .public) → reached server, HTTP \(status, privacy: .public)")
                } catch let error as URLError {
                    logger.notice("probe \(url.absoluteString, privacy: .public) → URLError \(error.code.rawValue, privacy: .public) \(error.localizedDescription, privacy: .public)")
                } catch {
                    logger.notice("probe \(url.absoluteString, privacy: .public) → \(error.localizedDescription, privacy: .public)")
                }
            }
        }
    }
}
#endif
