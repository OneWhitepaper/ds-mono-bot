import XCTest
import CoreGraphics
@testable import MoMoComputerUse

final class NativeOperationsTests: XCTestCase {
    func testApplicationResultsSerializeAbsentOptionalFieldsWithoutNull() throws {
        let pids: [pid_t?] = [nil, 42]
        for pid in pids {
            let record = NativeAppRecord(handle: "app", pid: pid, name: "Editor", bundleId: nil,
                                         path: "/Applications/Editor.app/Contents/MacOS/Editor", application: nil)
            let grant = try ApplicationIdentity.grant(bundleId: nil, path: record.path, name: record.name)
            let encoded = try JSONSerialization.data(withJSONObject: record.result(authorization: grant))
            let result = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? JSON)
            XCTAssertNil(result["bundleId"])
            XCTAssertEqual(result["pid"] as? Int, pid.map(Int.init))
            XCTAssertEqual(result["running"] as? Bool, pid != nil)
            XCTAssertEqual(result["appHandle"] as? String, "app")
            XCTAssertEqual((result["authorization"] as? JSON)?["id"] as? String, grant["id"] as? String)
        }
        let bundled = NativeAppRecord(handle: "app", pid: 42, name: "Editor", bundleId: "com.example.Editor", path: nil, application: nil)
        XCTAssertEqual(bundled.result(authorization: [:])["bundleId"] as? String, "com.example.Editor")
    }

    func testHeldKeyOmitsUnavailableWindowInsteadOfSendingNull() {
        for system in [false, true] {
            let value = NativeHeldInput.key(key: "Shift", appHandle: "app", windowId: nil, useSystem: system, point: nil).json
            XCTAssertNil(value["windowId"])
            XCTAssertEqual(value["mode"] as? String, system ? "system" : "application")
        }
        let window = NativeHeldInput.key(key: "Shift", appHandle: "app", windowId: "42", useSystem: false, point: nil).json
        XCTAssertEqual(window["windowId"] as? String, "42")
        XCTAssertEqual(window["mode"] as? String, "window")
    }

    func testApplicationAuthorizationUsesStableBundleIdAndPathFallback() throws {
        let first = try ApplicationIdentity.grant(bundleId: "com.example.Editor", path: "/Applications/Editor.app/Contents/MacOS/Editor", name: "Editor")
        let same = try ApplicationIdentity.grant(bundleId: "com.example.Editor", path: "/Applications/Editor 2.app/Contents/MacOS/Editor", name: "Editor")
        let pathOnly = try ApplicationIdentity.grant(bundleId: nil, path: "/Applications/Editor.app/Contents/MacOS/Editor", name: "Editor")
        XCTAssertEqual(first["id"] as? String, same["id"] as? String)
        XCTAssertNotEqual(first["id"] as? String, pathOnly["id"] as? String)
        XCTAssertEqual(pathOnly["executablePath"] as? String, "/Applications/Editor.app/Contents/MacOS/Editor")
        XCTAssertEqual(pathOnly["persistable"] as? Bool, true)
    }

    func testApplicationIdentityRequiresBundleOrExecutablePath() {
        XCTAssertThrowsError(try ApplicationIdentity.grant(bundleId: nil, path: nil, name: "Mystery")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "APP_PATH_UNAVAILABLE")
        }
    }

    func testInstalledSelectorMatchesBundleOrExecutableWithoutMatchingPrefix() {
        XCTAssertTrue(ApplicationIdentity.matchesSelector("/Applications/MoMo.app", bundlePath: "/Applications/MoMo.app", executablePath: "/Applications/MoMo.app/Contents/MacOS/momo"))
        XCTAssertTrue(ApplicationIdentity.matchesSelector("/Applications/MoMo.app/Contents/MacOS/momo", bundlePath: "/Applications/MoMo.app", executablePath: "/Applications/MoMo.app/Contents/MacOS/momo"))
        XCTAssertFalse(ApplicationIdentity.matchesSelector("/Applications/MoMo.app.old", bundlePath: "/Applications/MoMo.app", executablePath: "/Applications/MoMo.app/Contents/MacOS/momo"))
    }

    func testKeyNamesMapToVirtualKeyCodesAndRejectUnknownValues() throws {
        XCTAssertEqual(try NativeKeyCode.resolve("Return"), 0x24)
        XCTAssertEqual(try NativeKeyCode.resolve("Tab"), 0x30)
        XCTAssertEqual(try NativeKeyCode.resolve("a"), 0x00)
        XCTAssertEqual(try NativeKeyCode.resolve("return"), 0x24)
        XCTAssertEqual(try NativeKeyCode.resolve("KP_Enter"), 0x4C)
        XCTAssertNotEqual(try NativeKeyCode.resolve("KP_Enter"), try NativeKeyCode.resolve("Return"))
        XCTAssertThrowsError(try NativeKeyCode.resolve("momo-key-that-does-not-exist")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "INVALID_ARGUMENT")
        }
    }

    func testModifiersMapWithoutPressingSystemInput() throws {
        let flags = try NativeKeyCode.modifierFlags(["command", "shift"])
        XCTAssertTrue(flags.contains(.maskCommand))
        XCTAssertTrue(flags.contains(.maskShift))
        XCTAssertThrowsError(try NativeKeyCode.modifierFlags(["momo-modifier"]))
        XCTAssertEqual(try NativeKeyCode.modifierCodes(["command", "cmd", "shift"]), [0x37, 0x38])
    }

    func testLocalCoordinatesResolveAgainstWindowAndRejectOutOfBounds() throws {
        let bounds = CGRect(x: 100, y: 50, width: 800, height: 600)
        XCTAssertEqual(try NativeInputGeometry.screenPoint(x: 12, y: 30, in: bounds), CGPoint(x: 112, y: 80))
        XCTAssertThrowsError(try NativeInputGeometry.screenPoint(x: 800, y: 1, in: bounds)) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "INVALID_ARGUMENT")
        }
    }

    func testSystemPointerUsesDraggingEventsForHeldMouseButtons() {
        XCTAssertEqual(NativeInputGeometry.pointerType(heldButton: nil), .mouseMoved)
        XCTAssertEqual(NativeInputGeometry.pointerType(heldButton: .left), .leftMouseDragged)
        XCTAssertEqual(NativeInputGeometry.pointerType(heldButton: .right), .rightMouseDragged)
        XCTAssertEqual(NativeInputGeometry.pointerType(heldButton: CGMouseButton(rawValue: 2)), .otherMouseDragged)
    }
}
