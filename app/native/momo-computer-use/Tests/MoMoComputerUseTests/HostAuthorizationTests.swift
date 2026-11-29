import Darwin
import Foundation
import XCTest
@testable import MoMoComputerUse

final class HostAuthorizationTests: XCTestCase {
    private let executable = "/Applications/MoMo bot.app/Contents/MacOS/MoMo bot"

    private func code(identifier: String = NativeHostPolicy.bundleId, team: String = NativeHostPolicy.teamId,
                      executable: String? = nil) -> NativeHostCode {
        NativeHostCode(identifier: identifier, team: team, executable: executable ?? self.executable)
    }

    func testSignedHostChildOfTheMatchingMoMoGuiIsAdmitted() throws {
        try NativeHostPolicy.check(peer: code(), parent: code(), peerParentPID: 123, parentPID: 123,
            parentBundleId: NativeHostPolicy.bundleId, parentIsRegularGUI: true, parentExecutable: executable)
    }

    func testOtherParentsUnsignedDevelopmentAndDifferentExecutablesAreRejected() {
        let cases: [(NativeHostCode, NativeHostCode, pid_t, pid_t, String?, Bool, String?)] = [
            (code(), code(), 124, 123, NativeHostPolicy.bundleId, true, executable),
            (code(), code(), 1, 1, NativeHostPolicy.bundleId, true, executable),
            (code(team: "OTHERTEAM"), code(), 123, 123, NativeHostPolicy.bundleId, true, executable),
            (code(), code(team: "OTHERTEAM"), 123, 123, NativeHostPolicy.bundleId, true, executable),
            (code(identifier: "Electron", team: ""), code(identifier: "Electron", team: ""), 123, 123, "Electron", true, executable),
            (code(), code(), 123, 123, "com.example.Impostor", true, executable),
            (code(), code(), 123, 123, NativeHostPolicy.bundleId, false, executable),
            (code(executable: "/tmp/another-copy"), code(), 123, 123, NativeHostPolicy.bundleId, true, executable),
            (code(), code(), 123, 123, NativeHostPolicy.bundleId, true, "/tmp/another-copy"),
        ]
        for (peer, parent, peerParent, parentPID, bundle, regular, path) in cases {
            XCTAssertThrowsError(try NativeHostPolicy.check(peer: peer, parent: parent, peerParentPID: peerParent,
                parentPID: parentPID, parentBundleId: bundle, parentIsRegularGUI: regular, parentExecutable: path)) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "UNAUTHORIZED_HOST")
            }
        }
    }

    func testKernelBirthIdentityDoesNotRequireAppKitLaunchDates() throws {
        let peer = NativeHostProcess(pid: 124, parentPID: 123, startSeconds: 100, startMicroseconds: 12)
        let parent = NativeHostProcess(pid: 123, parentPID: 1, startSeconds: 99, startMicroseconds: 34)
        try NativeHostPolicy.checkLifetime(peer: peer, parent: parent, currentPeer: peer, currentParent: parent)

        let changedPeer = NativeHostProcess(pid: 124, parentPID: 123, startSeconds: 101, startMicroseconds: 12)
        let changedParent = NativeHostProcess(pid: 123, parentPID: 1, startSeconds: 99, startMicroseconds: 35)
        let reparentedPeer = NativeHostProcess(pid: 124, parentPID: 125, startSeconds: 100, startMicroseconds: 12)
        for (currentPeer, currentParent) in [(changedPeer, parent), (peer, changedParent), (reparentedPeer, parent)] {
            XCTAssertThrowsError(try NativeHostPolicy.checkLifetime(peer: peer, parent: parent,
                currentPeer: currentPeer, currentParent: currentParent)) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "UNAUTHORIZED_HOST")
            }
        }
    }

    func testUnsignedSocketClientIsRejectedBeforeHandshakeOrNativeOperations() throws {
        let root = "/tmp/momo-auth-test-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(atPath: root) }
        let path = root + "/native.sock"
        let server = NativeServer(options: NativeServerOptions(socketPath: path, runtimeKey: String(repeating: "a", count: 64)))
        try server.start()
        defer { server.stop() }
        let socket = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(socket, 0)
        guard socket >= 0 else { return }
        defer { Darwin.close(socket) }
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        _ = setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { bytes in
            bytes.initializeMemory(as: UInt8.self, repeating: 0)
            path.utf8CString.withUnsafeBytes { bytes.copyBytes(from: $0) }
        }
        let connected = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(socket, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        XCTAssertEqual(connected, 0)
        guard connected == 0 else { return }
        var bytes = [UInt8](repeating: 0, count: 1024)
        let count = recv(socket, &bytes, bytes.count, 0)
        XCTAssertGreaterThan(count, 0)
        guard count > 0 else { return }
        let frame = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(bytes.prefix(count))) as? JSON)
        XCTAssertEqual(frame["type"] as? String, "rejected")
        XCTAssertEqual(frame["code"] as? String, "UNAUTHORIZED_HOST")
    }
}
