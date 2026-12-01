import CryptoKit
import Darwin
import Foundation
import XCTest

final class LifecycleTests: XCTestCase {
    func testTerminationSignalsExitCleanlyAndReleaseTheSocket() throws {
        let files = FileManager.default
        let executable = Bundle(for: LifecycleTests.self).bundleURL.deletingLastPathComponent().appendingPathComponent("momo-computer-use")
        XCTAssertTrue(files.isExecutableFile(atPath: executable.path))
        let runtimeKey = SHA256.hash(data: try Data(contentsOf: executable)).map { String(format: "%02x", $0) }.joined()
        let root = URL(fileURLWithPath: "/tmp/momo-cua-\(getuid())")
        if !files.fileExists(atPath: root.path) {
            try files.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        var info = stat()
        guard lstat(root.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR,
              info.st_uid == getuid(), (info.st_mode & 0o077) == 0 else {
            throw XCTSkip("The helper socket directory is not private to the test user.")
        }
        let socket = root.appendingPathComponent("\(getuid()).\(runtimeKey).sock")
        let serviceLock = URL(fileURLWithPath: socket.path + ".lock")
        guard !files.fileExists(atPath: socket.path) else {
            throw XCTSkip("Another instance of this test executable is already using its socket.")
        }
        let existingLock = files.fileExists(atPath: serviceLock.path)
        defer { if !existingLock { try? files.removeItem(at: serviceLock) } }

        for terminationSignal in [SIGTERM, SIGINT] {
            let process = Process()
            process.executableURL = executable
            process.arguments = ["--momo-serve", "--momo-socket", socket.path, "--momo-runtime-key", runtimeKey]
            process.standardOutput = Pipe()
            process.standardError = Pipe()
            try process.run()
            defer {
                if process.isRunning {
                    kill(process.processIdentifier, SIGKILL)
                    process.waitUntilExit()
                }
                try? files.removeItem(at: socket)
            }
            let startupDeadline = Date().addingTimeInterval(5)
            while process.isRunning && !files.fileExists(atPath: socket.path) && Date() < startupDeadline {
                Thread.sleep(forTimeInterval: 0.01)
            }
            XCTAssertTrue(files.fileExists(atPath: socket.path), "The helper must listen before testing its termination path.")
            guard process.isRunning else { XCTFail("The helper exited before accepting a termination signal."); return }
            Thread.sleep(forTimeInterval: 0.05)
            XCTAssertEqual(kill(process.processIdentifier, terminationSignal), 0)
            let exitDeadline = Date().addingTimeInterval(5)
            while process.isRunning && Date() < exitDeadline { Thread.sleep(forTimeInterval: 0.01) }
            XCTAssertFalse(process.isRunning, "The helper must complete asynchronous shutdown after signal \(terminationSignal).")
            guard !process.isRunning else { return }
            XCTAssertEqual(process.terminationReason, .exit)
            XCTAssertEqual(process.terminationStatus, 0)
            XCTAssertFalse(files.fileExists(atPath: socket.path))
        }
    }
}
