// swift-tools-version:5.7
import Foundation
import PackageDescription

let package = Package(
    name: "SystemChrome",
    platforms: [.iOS(.v13)],
    products: [.library(name: "SystemChrome", type: .static, targets: ["SystemChrome"])],
    dependencies: [.package(name: "Tauri", path: ProcessInfo.processInfo.environment["DEP_TAURI_IOS_LIBRARY_PATH"]!)],
    targets: [
        .systemLibrary(name: "PngFence", path: "PngFence"),
        .target(name: "SystemChrome", dependencies: ["Tauri", "PngFence"], path: ".",
                exclude: ["PngFence"], sources: ["SystemChromePlugin.swift"])
    ]
)
