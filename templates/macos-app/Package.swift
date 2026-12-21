// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "OpenBaton",
  platforms: [.macOS(.v26)],
  dependencies: [
    .package(url: "https://github.com/swiftlang/swift-subprocess.git", exact: "1.0.3"),
    .package(url: "https://github.com/apple/swift-argument-parser.git", exact: "1.8.2"),
    .package(url: "https://github.com/apple/swift-collections.git", exact: "1.7.8"),
    .package(url: "https://github.com/apple/swift-async-algorithms.git", exact: "1.1.7"),
  ],
  targets: [
    .executableTarget(
      name: "OpenBaton",
      dependencies: [
        .product(name: "Subprocess", package: "swift-subprocess"),
        .product(name: "ArgumentParser", package: "swift-argument-parser"),
        .product(name: "DequeModule", package: "swift-collections"),
        .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
      ],
      path: ".",
      exclude: ["Package.resolved"],
      swiftSettings: [.swiftLanguageMode(.v6)]
    ),
  ]
)
