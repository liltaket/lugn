// swift-tools-version: 6.2
import PackageDescription

// Phone signals: the phone streams context to Lugn as hints. The LiDAR sensor
// stays the only source of room presence; nothing here decides occupancy.
let package = Package(
    name: "LugnSignals",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "LugnSignals", targets: ["LugnSignals"]),
    ],
    dependencies: [
        .package(path: "../LugnKit"),
    ],
    targets: [
        .target(
            name: "LugnSignals",
            dependencies: ["LugnKit"],
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
        .testTarget(
            name: "LugnSignalsTests",
            dependencies: ["LugnSignals", "LugnKit"],
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ]
)
