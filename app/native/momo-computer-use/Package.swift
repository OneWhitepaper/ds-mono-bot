// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MoMoComputerUse",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "momo-computer-use", targets: ["MoMoComputerUse"])],
    targets: [
        .executableTarget(name: "MoMoComputerUse"),
        .testTarget(name: "MoMoComputerUseTests", dependencies: ["MoMoComputerUse"]),
    ]
)
