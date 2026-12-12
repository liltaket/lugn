// swift-tools-version: 6.2
import PackageDescription

// What the phone knows about its owner: health, sleep, activity and places.
// Everything here stays on the phone: nothing in this package talks to a
// server.
let package = Package(
    name: "LugnSelf",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "LugnSelf", targets: ["LugnSelf"]),
    ],
    targets: [
        .target(
            name: "LugnSelf",
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
        .testTarget(
            name: "LugnSelfTests",
            dependencies: ["LugnSelf"],
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ]
)
