import Darwin
import Foundation
import LugnKit
import os

/// Rough cold-start measurement, in three phases:
///
/// 1. `preMain`: kernel process start → `LugnApp.init` (dyld, runtime).
/// 2. `waitingForScene`: `LugnApp.init` → first `RootView` body. The system
///    connecting the window scene; on the simulator, launched by a UI driver, this
///    is ~1.3 s and not under the app's control.
/// 3. `sceneToContent`: first `RootView` body → room content on screen. The
///    part cache-first is about.
///
/// "On screen" is approximated as the main-queue turn after Hem's first
/// `onAppear` with a snapshot, i.e. after SwiftUI committed that frame.
/// Logged under subsystem `se.lugn.app`, category `launch`; the last record is
/// kept in `UserDefaults` for Inställningar.
@MainActor
enum LaunchMetrics {
    static let lastKey = "LugnLastLaunchMetric"
    private static let logger = Logger(subsystem: "se.lugn.app", category: "launch")
    private static var appInit: Date?
    private static var sceneStart: Date?
    private static var recorded = false

    struct Record: Codable, Equatable {
        var preMainMilliseconds: Int?
        var waitingForSceneMilliseconds: Int
        var sceneToContentMilliseconds: Int
        var fromCache: Bool
        var at: Date
    }

    /// First thing in `LugnApp.init`.
    static func markAppInit() {
        appInit = Date()
    }

    /// First `RootView` body evaluation.
    static func markSceneStart() {
        if sceneStart == nil { sceneStart = Date() }
    }

    static func markFirstContent(source: SnapshotSource) {
        guard !recorded, let appInit, let sceneStart else { return }
        recorded = true
        let fromCache = if case .cache = source { true } else { false }
        let preMain = processStart().map { milliseconds(from: $0, to: appInit) }
        let waiting = milliseconds(from: appInit, to: sceneStart)
        DispatchQueue.main.async {
            let toContent = milliseconds(from: sceneStart, to: Date())
            let record = Record(
                preMainMilliseconds: preMain,
                waitingForSceneMilliseconds: waiting,
                sceneToContentMilliseconds: toContent,
                fromCache: fromCache,
                at: Date()
            )
            logger.notice("first content: scene→content \(toContent, privacy: .public) ms, waiting for scene \(waiting, privacy: .public) ms, pre-main \(preMain ?? -1, privacy: .public) ms, source=\(fromCache ? "cache" : "network", privacy: .public)")
            if let data = try? JSONEncoder().encode(record) {
                UserDefaults.standard.set(data, forKey: lastKey)
            }
        }
    }

    static var last: Record? {
        guard let data = UserDefaults.standard.data(forKey: lastKey) else { return nil }
        return try? JSONDecoder().decode(Record.self, from: data)
    }

    private static func milliseconds(from start: Date, to end: Date) -> Int {
        Int((end.timeIntervalSince(start) * 1000).rounded())
    }

    /// The kernel's process start time.
    private static func processStart() -> Date? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0 else { return nil }
        let time = info.kp_proc.p_un.__p_starttime
        return Date(timeIntervalSince1970: TimeInterval(time.tv_sec) + TimeInterval(time.tv_usec) / 1_000_000)
    }
}
