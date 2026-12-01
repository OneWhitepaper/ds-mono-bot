import XCTest
@testable import MoMoComputerUse

final class ServerTests: XCTestCase {
    private let key = String(repeating: "a", count: 64)

    func testHandshakeKeepsOnlyKnownBoundedConnectionLimits() throws {
        let limits = try NativeFrame.hello(["type": "hello", "protocol": 1, "runtimeKey": key,
                                            "limits": ["maxRequestBytes": 8192, "textEventIntervalMs": 0.25]], runtimeKey: key)
        XCTAssertEqual(limits["maxRequestBytes"] as? Int, 8192)
        XCTAssertEqual(limits["textEventIntervalMs"] as? Double, 0.25)
    }

    func testHandshakeRejectsAnotherRuntimeAndInvalidLimits() {
        XCTAssertThrowsError(try NativeFrame.hello(["type": "hello", "protocol": 1, "runtimeKey": String(repeating: "b", count: 64), "limits": [:]], runtimeKey: key))
        for invalid: JSON in [["maxRequestBytes": true], ["textEventIntervalMs": -1], ["timeoutMs": 0], ["unknown": 1]] {
            XCTAssertThrowsError(try NativeFrame.hello(["type": "hello", "protocol": 1, "runtimeKey": key, "limits": invalid], runtimeKey: key))
        }
        for version in [true as Any, 1.5 as Any] {
            XCTAssertThrowsError(try NativeFrame.hello(["type": "hello", "protocol": version, "runtimeKey": key, "limits": [:]], runtimeKey: key))
        }
    }

    func testHandshakeAcceptsPublicCuaLimitsBeyondTransportConfiguration() throws {
        let configuration: JSON = [
            "maxClipboardBytes": 33_554_432, "pasteReadTimeoutMs": 1000,
            "maxElements": 2000, "maxDepth": 25, "maxAppMatches": 20,
            "dragDurationMs": 400, "dragSteps": 20,
        ]
        let limits = try NativeFrame.hello(["type": "hello", "protocol": 1, "runtimeKey": key,
                                            "limits": configuration], runtimeKey: key)
        XCTAssertEqual(limits.count, configuration.count)
        XCTAssertEqual(limits["maxClipboardBytes"] as? Int, 33_554_432)
        XCTAssertEqual(limits["maxElements"] as? Int, 2000)
        XCTAssertEqual(limits["maxDepth"] as? Int, 25)
        XCTAssertEqual(limits["dragDurationMs"] as? Int, 400)
        for invalid: JSON in [["maxClipboardBytes": 1023], ["maxElements": 10001], ["maxDepth": 101],
                              ["maxAppMatches": 1001], ["dragDurationMs": 5001], ["dragSteps": 241]] {
            XCTAssertThrowsError(try NativeFrame.hello(["type": "hello", "protocol": 1, "runtimeKey": key, "limits": invalid], runtimeKey: key))
        }
    }

    func testRequestEnvelopeRejectsUnknownFieldsAndNonStringIds() throws {
        let request = try NativeFrame.request(["id": "request-1", "method": "getCapabilities", "params": [:]])
        XCTAssertEqual(request.id, "request-1")
        XCTAssertEqual(request.method, "getCapabilities")
        XCTAssertThrowsError(try NativeFrame.request(["id": 1, "method": "getCapabilities", "params": [:]]))
        XCTAssertThrowsError(try NativeFrame.request(["id": "x", "method": "getCapabilities", "params": [:], "extra": true]))
    }

    func testServerOptionsRejectPublicAndMismatchedPathsBeforeReadingExecutable() {
        XCTAssertThrowsError(try NativeServerOptions.parse(["--momo-serve", "--momo-socket", "/tmp/shared.sock", "--momo-runtime-key", key], executablePath: "/does-not-exist")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "INVALID_ARGUMENT")
        }
    }
}
