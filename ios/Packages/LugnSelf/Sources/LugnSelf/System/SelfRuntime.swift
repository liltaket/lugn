#if os(iOS)
import Foundation

/// The app's single entry point for the Jag data.
///
/// `bootstrap` runs from the app's `init`, which is inside
/// `didFinishLaunching`, also on a background relaunch for a visit. Creating
/// the `VisitMonitor` there sets the location delegate before launch ends,
/// which is what delivers the visit that woke the app. Nothing else runs in
/// the background: Health is read only when the tab appears.
@MainActor
public final class SelfRuntime {
    public private(set) static var shared: SelfRuntime?

    public let store: SelfStore
    public let places: PlaceBook
    /// `nil` in the demo: no location permission is asked there.
    public let visits: VisitMonitor?

    public var isDemo: Bool { store.isDemo }

    /// `demo` is honoured in Debug builds only.
    @discardableResult
    public static func bootstrap(demo: Bool = false) -> SelfRuntime {
        if let shared { return shared }
        let runtime: SelfRuntime
        #if DEBUG
        if demo {
            runtime = SelfRuntime(demo: DemoSelf())
            shared = runtime
            return runtime
        }
        #endif
        let book = PlaceBook(file: .standard("places", protection: .untilFirstUnlock))
        runtime = SelfRuntime(
            store: SelfStore(source: PhoneSelfSource(), file: .standard("summaries", protection: .complete), isDemo: false),
            places: book,
            visits: VisitMonitor(book: book)
        )
        shared = runtime
        return runtime
    }

    private init(store: SelfStore, places: PlaceBook, visits: VisitMonitor?) {
        self.store = store
        self.places = places
        self.visits = visits
    }

    #if DEBUG
    private convenience init(demo: DemoSelf) {
        self.init(
            store: SelfStore(source: demo, file: nil, isDemo: true, calendar: demo.calendar, clock: { [now = demo.now] in now }),
            places: PlaceBook(history: demo.places(), file: nil, calendar: demo.calendar, clock: { [now = demo.now] in now }),
            visits: nil
        )
    }
    #endif
}
#endif
