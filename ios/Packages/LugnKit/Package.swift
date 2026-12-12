// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "LugnKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "LugnKit", targets: ["LugnKit"]),
    ],
    targets: [
        .target(
            name: "LugnKit",
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ]
)
