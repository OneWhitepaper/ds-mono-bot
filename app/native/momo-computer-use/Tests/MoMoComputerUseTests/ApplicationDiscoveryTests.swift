import AppKit
import XCTest
@testable import MoMoComputerUse

final class ApplicationDiscoveryTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("momo-app-discovery-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: directory)
    }

    @discardableResult
    private func application(_ filename: String, name: String = "MoMo Fixture", identifier: String = "org.momo.test.fixture") throws -> URL {
        let url = directory.appendingPathComponent(filename + ".app")
        let contents = url.appendingPathComponent("Contents")
        let executable = contents.appendingPathComponent("MacOS/fixture")
        try FileManager.default.createDirectory(at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("fixture".utf8).write(to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        let info: JSON = ["CFBundleIdentifier": identifier, "CFBundleExecutable": "fixture", "CFBundleName": name, "CFBundlePackageType": "APPL"]
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0).write(to: contents.appendingPathComponent("Info.plist"))
        return url
    }

    func testEmptyQueriesListAllButWhitespaceOnlyIsRejectedWithoutTrimmingNames() throws {
        XCTAssertEqual(try NativeApplicationDiscovery.query(NSNull()), "")
        XCTAssertEqual(try NativeApplicationDiscovery.query(""), "")
        XCTAssertEqual(try NativeApplicationDiscovery.query(" MoMo "), " MoMo ")
        for value: Any? in [nil, 42, " \n\t"] {
            XCTAssertThrowsError(try NativeApplicationDiscovery.query(value)) {
                XCTAssertEqual(($0 as? NativeFailure)?.code, "INVALID_ARGUMENT")
            }
        }
    }

    func testAllInstalledApplicationsRetainCanonicalIdentityAndBypassMatchLimit() throws {
        let first = try application("First")
        try application("Second")
        try FileManager.default.createSymbolicLink(at: directory.appendingPathComponent("Alias.app"), withDestinationURL: first)
        let found = try NativeApplicationDiscovery.installed(query: "", maximum: 1, roots: [directory], cancellation: Cancellation())
        XCTAssertEqual(found.count, 2, "Two installations with the same bundle identifier remain distinct; symlink aliases do not")
        for app in found {
            let result = app.result(pid: nil)
            XCTAssertEqual(result["id"] as? String, "org.momo.test.fixture")
            XCTAssertEqual(result["identity"] as? String, app.url.path)
            XCTAssertEqual(result["displayName"] as? String, "MoMo Fixture")
            XCTAssertEqual(result["isRunning"] as? Bool, false)
            XCTAssertNil(result["pid"])
        }
    }

    func testNonemptyMatchOverflowFailsInsteadOfSilentlyTruncating() throws {
        try application("First")
        try application("Second")
        XCTAssertThrowsError(try NativeApplicationDiscovery.installed(query: "fixture", maximum: 1, roots: [directory], cancellation: Cancellation())) {
            XCTAssertEqual(($0 as? NativeFailure)?.code, "AMBIGUOUS_APP")
        }
        XCTAssertTrue(try NativeApplicationDiscovery.installed(query: " Fixture ", maximum: 1, roots: [directory], cancellation: Cancellation()).isEmpty)
    }

    func testExplicitPathAndFreshMetadataDoNotUseCachedBundleIdentity() throws {
        let url = try application("One", name: "Original", identifier: "org.momo.test.original")
        XCTAssertEqual(NativeInstalledApplication.read(url)?.name, "Original")
        try application("One", name: "Replacement", identifier: "org.momo.test.replacement")
        let found = try NativeApplicationDiscovery.installed(query: url.path, exact: true, maximum: 1, roots: [], cancellation: Cancellation())
        XCTAssertEqual(found.first?.name, "Replacement")
        XCTAssertEqual(found.first?.bundleId, "org.momo.test.replacement")
        XCTAssertTrue(found.first?.matches("org.momo.test.replacement", exact: true) == true)
    }

    func testCancellationRejectsDiscoveryBeforeEnumeratingDirectories() throws {
        let cancellation = Cancellation()
        cancellation.cancel()
        XCTAssertThrowsError(try NativeApplicationDiscovery.installed(query: "", maximum: 1, roots: [directory], cancellation: cancellation)) {
            XCTAssertEqual(($0 as? NativeFailure)?.code, "CANCELLED")
        }
    }

    func testChangedPendingApplicationIsRejectedWithoutLaunchingAndHandleExpires() async throws {
        let url = try application("Pending")
        let apps = NativeApplications()
        let context = NativeContext(applications: apps, accessibility: Accessibility(), inputs: NativeInputs(), limits: [:])
        let response = try await apps.dispatch("getApp", params: ["selector": url.path], context: context)
        let selection = try XCTUnwrap(response as? JSON)
        let handle = try XCTUnwrap(selection["appHandle"] as? String)
        XCTAssertEqual(selection["running"] as? Bool, false)
        let repeated = try await apps.dispatch("getApp", params: ["selector": url.path], context: context) as? JSON
        XCTAssertEqual(repeated?["appHandle"] as? String, handle, "Repeated selection of the same stopped installation keeps its pending handle")
        try application("Pending", identifier: "org.momo.test.replaced")
        for _ in 0..<2 {
            do {
                _ = try await apps.dispatch("launchApp", params: ["appHandle": handle], context: context)
                XCTFail("A changed application must never be launched with previous consent")
            } catch { XCTAssertEqual((error as? NativeFailure)?.code, "STALE_APP") }
        }
    }

    func testLaunchRetainsPendingHandleAndNewInstanceKeepsOriginalSelection() async throws {
        guard ProcessInfo.processInfo.environment["MOMO_NATIVE_LAUNCH_TESTS"] == "1" else {
            throw XCTSkip("Set MOMO_NATIVE_LAUNCH_TESTS=1 in a graphical macOS session to run the isolated AppKit launch fixture")
        }
        let url = try application("Launch", name: "MoMo launch fixture", identifier: "org.momo.test.launch.\(UUID().uuidString.lowercased())")
        let source = directory.appendingPathComponent("launch-fixture.swift")
        try Data("""
        import AppKit
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        application.finishLaunching()
        application.run()
        """.utf8).write(to: source)
        let executable = url.appendingPathComponent("Contents/MacOS/fixture")
        let compiler = Process()
        let diagnostics = Pipe()
        compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        compiler.arguments = ["swiftc", source.path, "-framework", "AppKit", "-o", executable.path]
        compiler.standardOutput = diagnostics
        compiler.standardError = diagnostics
        try compiler.run()
        let compileOutput = diagnostics.fileHandleForReading.readDataToEndOfFile()
        compiler.waitUntilExit()
        XCTAssertEqual(compiler.terminationStatus, 0, String(decoding: compileOutput, as: UTF8.self))
        guard compiler.terminationStatus == 0 else { return }
        let canonical = ApplicationIdentity.standardized(executable.path)
        let processes = {
            NSWorkspace.shared.runningApplications.filter {
                !$0.isTerminated && $0.executableURL.map { ApplicationIdentity.standardized($0.path) == canonical } == true
            }
        }
        defer { for app in processes() { app.forceTerminate() } }
        let apps = NativeApplications()
        let context = NativeContext(applications: apps, accessibility: Accessibility(), inputs: NativeInputs(), limits: [:])
        let pendingValue = try await apps.dispatch("getApp", params: ["selector": url.path], context: context)
        let pending = try XCTUnwrap(pendingValue as? JSON)
        let handle = try XCTUnwrap(pending["appHandle"] as? String)
        XCTAssertEqual(pending["running"] as? Bool, false)
        let launchedValue = try await apps.dispatch("launchApp", params: ["appHandle": handle], context: context)
        let launched = try XCTUnwrap(launchedValue as? JSON)
        XCTAssertEqual(launched["appHandle"] as? String, handle)
        XCTAssertEqual(launched["running"] as? Bool, true)
        let originalPid = try XCTUnwrap(launched["pid"] as? Int)
        XCTAssertEqual(processes().count, 1)
        let nextValue = try await apps.dispatch("launchApp", params: ["appHandle": handle], context: context)
        let next = try XCTUnwrap(nextValue as? JSON)
        XCTAssertEqual(next["dispatched"] as? Bool, true)
        XCTAssertNil(next["appHandle"])
        XCTAssertEqual(Int(try apps.resolve(handle).pid ?? 0), originalPid, "Launching a new instance must not rebind the selected process")
        XCTAssertEqual(processes().count, 2)
        let selectedAgainValue = try await apps.dispatch("getApp", params: ["selector": String(originalPid)], context: context)
        XCTAssertEqual((selectedAgainValue as? JSON)?["appHandle"] as? String, handle)
        do {
            _ = try await apps.dispatch("getApp", params: ["selector": url.path], context: context)
            XCTFail("Two running instances must require an explicit PID")
        } catch { XCTAssertEqual((error as? NativeFailure)?.code, "AMBIGUOUS_APP") }
    }
}
