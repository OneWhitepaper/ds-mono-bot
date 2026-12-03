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

    func testFocusedWindowAllowsSystemSharingDecorationAheadOfTheSelectedWindow() throws {
        let target = foregroundWindow(id: "6024", title: "MoMo Native Acceptance Fixture",
            bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let decoration = foregroundWindow(id: "6140", title: "Window",
            bounds: CGRect(x: 126, y: 583, width: 66, height: 20))
        let snapshot = NativeInputForeground.Snapshot(pid: 22820, windows: [decoration, target])
        var focusReads = 0
        var stateReads = 0
        XCTAssertNoThrow(try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: snapshot,
            focusedWindow: {
                focusReads += 1
                return .init(pid: 22820, bounds: target.bounds, title: "MoMo Native Acceptance Fixture")
            }, currentSnapshot: {
                stateReads += 1
                return snapshot
            }))
        XCTAssertEqual(focusReads, 1)
        XCTAssertEqual(stateReads, 1)
    }

    func testFrontCGWindowKeepsTheExistingPathWithoutAccessibilityFallback() throws {
        let target = foregroundWindow(id: "6024", title: "Editor", bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let snapshot = NativeInputForeground.Snapshot(pid: 22820, windows: [target])
        let resolved = try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: snapshot,
            focusedWindow: { XCTFail("An uncovered front CG window does not need AX focus."); return nil },
            currentSnapshot: { XCTFail("There was no AX wait to recheck."); return snapshot })
        XCTAssertEqual(resolved.id, target.id)
    }

    func testOwnedFrontSurfaceNeedsKnownUniqueFocusOnTheSelectedWindow() {
        let target = foregroundWindow(id: "6024", title: "Editor", bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let decoration = foregroundWindow(id: "6140", title: "Window", bounds: CGRect(x: 126, y: 583, width: 66, height: 20))
        let focus: [NativeFocusedWindow?] = [nil,
            .init(pid: 99, bounds: target.bounds, title: "Editor"),
            .init(pid: 22820, bounds: decoration.bounds, title: "Window"),
            .init(pid: 22820, bounds: target.bounds, title: "A different document"),
            .init(pid: 22820, bounds: CGRect(x: 121, y: 577, width: 640, height: 452), title: "Editor")]
        let snapshot = NativeInputForeground.Snapshot(pid: 22820, windows: [decoration, target])
        for evidence in focus {
            XCTAssertThrowsError(try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: snapshot,
                focusedWindow: { evidence }, currentSnapshot: { snapshot })) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "FOREGROUND_REQUIRED")
            }
        }
        let duplicate = foregroundWindow(id: "6025", title: "Editor", bounds: target.bounds)
        let ambiguous = NativeInputForeground.Snapshot(pid: 22820, windows: [decoration, target, duplicate])
        XCTAssertThrowsError(try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: ambiguous,
            focusedWindow: { .init(pid: 22820, bounds: target.bounds, title: "Editor") }, currentSnapshot: { ambiguous }))
    }

    func testSelectedWindowMustRemainVisibleAndKeepItsObservedGeometry() {
        let bounds = CGRect(x: 120, y: 577, width: 640, height: 452)
        let target = foregroundWindow(id: "6024", title: "Editor", bounds: bounds)
        let hidden = foregroundWindow(id: "6024", title: "Editor", bounds: bounds, visible: false)
        let moved = foregroundWindow(id: "6024", title: "Editor", bounds: bounds.offsetBy(dx: 1, dy: 0))
        let snapshots: [NativeInputForeground.Snapshot] = [
            .init(pid: nil, windows: [target]), .init(pid: 99, windows: [target]),
            .init(pid: 22820, windows: []), .init(pid: 22820, windows: [hidden]), .init(pid: 22820, windows: [moved])]
        for snapshot in snapshots {
            XCTAssertThrowsError(try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: snapshot,
                focusedWindow: { XCTFail("Unavailable windows cannot be authorized through AX."); return nil },
                currentSnapshot: { snapshot })) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "FOREGROUND_REQUIRED")
            }
        }
    }

    func testFocusWaitRejectsChangedForegroundOrderTitleOrGeometryWithoutRetrying() {
        let target = foregroundWindow(id: "6024", title: "Editor", bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let decoration = foregroundWindow(id: "6140", title: "Window", bounds: CGRect(x: 126, y: 583, width: 66, height: 20))
        let moved = foregroundWindow(id: "6024", title: "Editor", bounds: target.bounds.offsetBy(dx: 1, dy: 0))
        let renamed = foregroundWindow(id: "6024", title: "Other document", bounds: target.bounds)
        let hidden = foregroundWindow(id: "6024", title: "Editor", bounds: target.bounds, visible: false)
        let before = NativeInputForeground.Snapshot(pid: 22820, windows: [decoration, target])
        let changes: [NativeInputForeground.Snapshot] = [
            .init(pid: nil, windows: before.windows), .init(pid: 99, windows: before.windows),
            .init(pid: 22820, windows: [target, decoration]), .init(pid: 22820, windows: [decoration]),
            .init(pid: 22820, windows: [decoration, moved]), .init(pid: 22820, windows: [decoration, renamed]),
            .init(pid: 22820, windows: [decoration, hidden])]
        for after in changes {
            var focusReads = 0
            var stateReads = 0
            XCTAssertThrowsError(try NativeInputForeground.requireWindow(target, pid: 22820, snapshot: before,
                focusedWindow: {
                    focusReads += 1
                    return .init(pid: 22820, bounds: target.bounds, title: "Editor")
                }, currentSnapshot: { stateReads += 1; return after }))
            XCTAssertEqual(focusReads, 1)
            XCTAssertEqual(stateReads, 1)
            XCTAssertThrowsError(try NativeInputForeground.requireUnchanged(pid: 22820, before: before, after: after))
        }
        XCTAssertNoThrow(try NativeInputForeground.requireUnchanged(pid: 22820, before: before, after: before))
    }

    func testSharingDecorationStillBlocksInputAtItsActualCoordinates() throws {
        let decoration = pointerWindow(id: 6140, pid: 22820, bounds: CGRect(x: 126, y: 583, width: 66, height: 20))
        let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let rows = [decoration, target]
        XCTAssertNoThrow(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
            rows: rows, trustedDock: { _ in false }, accessibilityHit: { nil }))
        XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 130, y: 590), windowId: "6024", pid: 22820,
            rows: rows, trustedDock: { _ in false }, accessibilityHit: { .init(pid: 22820, windowId: "6024") })) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "FOREGROUND_REQUIRED")
        }
    }

    func testDockScreenRectangleNeedsActualHitInSelectedWindow() throws {
        let rows = [pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20),
                    pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))]
        XCTAssertNoThrow(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
            rows: rows, trustedDock: { $0 == 1253 }, accessibilityHit: { .init(pid: 22820, windowId: "6024") }, currentRows: { rows }))
    }

    func testNewCoverDuringAccessibilityHitBlocksInputWithoutRepeatingHitTest() {
        let dock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20)
        let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let foreign = pointerWindow(id: 51, pid: 99, bounds: CGRect(x: 200, y: 800, width: 150, height: 150), layer: 1000)
        let newDock = pointerWindow(id: 22, pid: 1253, bounds: CGRect(x: 200, y: 800, width: 150, height: 150), layer: 20)
        let changedDock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1799, height: 1169), layer: 20)
        let unknown = pointerWindow(id: 51, pid: 0, bounds: CGRect(x: 200, y: 800, width: 150, height: 150), layer: 20)
        for added in [foreign, newDock, changedDock, unknown] {
            var current = [dock, target]
            var hitCount = 0
            XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
                rows: current, trustedDock: { $0 == 1253 }, accessibilityHit: {
                    hitCount += 1
                    current = [added, dock, target]
                    return .init(pid: 22820, windowId: "6024")
                }, currentRows: { current })) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "FOREGROUND_REQUIRED")
            }
            XCTAssertEqual(hitCount, 1)
        }
    }

    func testMissingWindowListOrRemovedTargetAfterAccessibilityHitBlocksInput() {
        let dock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20)
        let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let reowned = pointerWindow(id: 6024, pid: 99, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        let snapshots: [[JSON]?] = [nil, [], [dock], [dock, reowned]]
        for snapshot in snapshots {
            XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
                rows: [dock, target], trustedDock: { $0 == 1253 }, accessibilityHit: { .init(pid: 22820, windowId: "6024") },
                currentRows: { snapshot }))
        }
    }

    func testOriginalDockMayDisappearAfterAccessibilityHitWhenTargetRemainsUncovered() throws {
        let dock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20)
        let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        var hitCount = 0
        XCTAssertNoThrow(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
            rows: [dock, target], trustedDock: { $0 == 1253 }, accessibilityHit: {
                hitCount += 1
                return .init(pid: 22820, windowId: "6024")
            }, currentRows: { [target] }))
        XCTAssertEqual(hitCount, 1)
    }

    func testActualDockOrUnknownAccessibilityHitStillBlocksInput() {
        let rows = [pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20),
                    pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))]
        let hits: [NativeInputVisibility.Hit?] = [nil, .init(pid: 1253, windowId: "21"),
            .init(pid: 22820, windowId: "6025"), .init(pid: 99, windowId: "6024")]
        for hit in hits {
            XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
                rows: rows, trustedDock: { $0 == 1253 }, accessibilityHit: { hit })) { error in
                XCTAssertEqual((error as? NativeFailure)?.code, "FOREGROUND_REQUIRED")
            }
        }
    }

    func testThirdPartyWindowsBlockEvenWhenAccessibilityFallsThrough() {
        for layer in [0, 20, 1000] {
            let foreign = pointerWindow(id: 51, pid: 99, bounds: CGRect(x: 200, y: 800, width: 150, height: 150), layer: layer)
            let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
            let dock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20)
            for rows in [[foreign, target], [dock, foreign, target]] {
                XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
                    rows: rows, trustedDock: { $0 == 1253 }, accessibilityHit: { .init(pid: 22820, windowId: "6024") }))
            }
        }
    }

    func testUncoveredWindowKeepsCoordinateInputWithoutAnAccessibilityFallback() throws {
        let invisible = pointerWindow(id: 99, pid: 99, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), alpha: 0)
        let elsewhere = pointerWindow(id: 51, pid: 99, bounds: CGRect(x: 0, y: 0, width: 20, height: 20))
        let target = pointerWindow(id: 6024, pid: 22820, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        XCTAssertNoThrow(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
            rows: [invisible, elsewhere, target], trustedDock: { _ in false }, accessibilityHit: { nil }))
    }

    func testMissingOrReownedTargetCannotBeAuthorizedByAnAccessibilityHit() {
        let dock = pointerWindow(id: 21, pid: 1253, bounds: CGRect(x: 0, y: 0, width: 1800, height: 1169), layer: 20)
        let impostor = pointerWindow(id: 6024, pid: 99, bounds: CGRect(x: 120, y: 577, width: 640, height: 452))
        for rows in [[], [dock], [impostor], [dock, impostor]] {
            XCTAssertThrowsError(try NativeInputVisibility.requireTarget(point: CGPoint(x: 290, y: 882), windowId: "6024", pid: 22820,
                rows: rows, trustedDock: { $0 == 1253 }, accessibilityHit: { .init(pid: 22820, windowId: "6024") }))
        }
    }

    func testDockNameOrBundleIdAloneCannotAuthorizeAnOverlay() {
        XCTAssertTrue(NativeInputVisibility.isSystemDock(bundleId: "com.apple.dock",
            bundlePath: "/System/Library/CoreServices/Dock.app",
            executablePath: "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"))
        let identities: [(String?, String?, String?)] = [
            (nil, "/System/Library/CoreServices/Dock.app", "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"),
            ("com.example.dock", "/System/Library/CoreServices/Dock.app", "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"),
            ("com.apple.dock", "/Applications/Dock.app", "/Applications/Dock.app/Contents/MacOS/Dock"),
            ("com.apple.dock", "/System/Library/CoreServices/Dock.app", "/tmp/Dock"),
            ("com.apple.dock", "/System/Library/CoreServices/Dock.app.copy", "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"),
        ]
        for (bundleId, bundlePath, executablePath) in identities {
            XCTAssertFalse(NativeInputVisibility.isSystemDock(bundleId: bundleId, bundlePath: bundlePath, executablePath: executablePath))
        }
    }

    private func pointerWindow(id: UInt32, pid: pid_t, bounds: CGRect, layer: Int = 0, alpha: Double = 1) -> JSON {
        [kCGWindowNumber as String: NSNumber(value: id), kCGWindowOwnerPID as String: NSNumber(value: pid),
         kCGWindowBounds as String: bounds.dictionaryRepresentation, kCGWindowLayer as String: layer,
         kCGWindowAlpha as String: alpha]
    }

    private func foregroundWindow(id: String, title: String, bounds: CGRect, visible: Bool = true) -> NativeWindow {
        NativeWindow(id: id, bounds: bounds, json: ["title": title, "isOnScreen": visible])
    }
}
