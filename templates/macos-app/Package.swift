// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "OpenBaton",
  platforms: [.macOS(.v13)],
  dependencies: [
    .package(url: "https://github.com/swiftlang/swift-subprocess.git", exact: "1.0.3"),
    .package(url: "https://github.com/apple/swift-argument-parser.git", exact: "1.8.2"),
  ],
  targets: [
    .executableTarget(
      name: "OpenBaton",
      dependencies: [
        .product(name: "Subprocess", package: "swift-subprocess"),
        .product(name: "ArgumentParser", package: "swift-argument-parser"),
      ],
      path: ".",
      exclude: ["Package.resolved"],
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
  ]
)
