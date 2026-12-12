// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "LugnDesign",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "LugnDesign", targets: ["LugnDesign"]),
    ],
    targets: [
        .target(
            name: "LugnDesign",
            swiftSettings: [.treatAllWarnings(as: .error)]
        ),
    ]
)
