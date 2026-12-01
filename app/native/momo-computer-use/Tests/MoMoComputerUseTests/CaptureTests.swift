import XCTest
@testable import MoMoComputerUse

final class CaptureTests: XCTestCase {
    func testCaptureRejectsMovedOrResizedWindow() throws {
        let original = CGRect(x: 10, y: 20, width: 800, height: 600)
        XCTAssertNoThrow(try CaptureGeometry.validate(before: original, after: original))
        XCTAssertThrowsError(try CaptureGeometry.validate(before: original, after: CGRect(x: 11, y: 20, width: 800, height: 600))) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "WINDOW_CHANGED")
        }
        XCTAssertThrowsError(try CaptureGeometry.validate(before: original, after: CGRect(x: 10, y: 20, width: 801, height: 600)))
    }

    func testCaptureRequiresTheSameWindowProcessAndGeometry() throws {
        let frame = CGRect(x: 10, y: 20, width: 800, height: 600)
        XCTAssertNoThrow(try CaptureGeometry.validateIdentity(expectedId: "42", expectedPID: 7,
            actualId: 42, actualPID: 7, expectedBounds: frame, actualBounds: frame))
        XCTAssertThrowsError(try CaptureGeometry.validateIdentity(expectedId: "42", expectedPID: 7,
            actualId: 43, actualPID: 7, expectedBounds: frame, actualBounds: frame))
        XCTAssertThrowsError(try CaptureGeometry.validateIdentity(expectedId: "42", expectedPID: 7,
            actualId: 42, actualPID: 8, expectedBounds: frame, actualBounds: frame))
        XCTAssertThrowsError(try CaptureGeometry.validateIdentity(expectedId: "42", expectedPID: 7,
            actualId: 42, actualPID: 7, expectedBounds: frame,
            actualBounds: CGRect(x: 11, y: 20, width: 800, height: 600)))
    }

    func testCaptureUsesTheDisplayUnderTheWindowCenterForScale() throws {
        let left = CaptureDisplayScale(id: 1, bounds: CGRect(x: 0, y: 0, width: 1000, height: 800), scale: 1)
        let right = CaptureDisplayScale(id: 2, bounds: CGRect(x: 1000, y: 0, width: 1000, height: 800), scale: 2)
        let window = CGRect(x: 900, y: 100, width: 400, height: 400)
        XCTAssertEqual(CaptureDisplayScale.select(windowBounds: window, displays: [left, right])?.id, 2)
        XCTAssertEqual(CaptureDisplayScale.select(windowBounds: window, displays: [right, left])?.id, 2)
    }

    func testCaptureSlotStaysBusyUntilNativeCompletion() throws {
        let slot = NativeCaptureSlot()
        let generation = try slot.begin()
        XCTAssertThrowsError(try slot.begin()) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "CAPTURE_BUSY")
        }
        slot.finish(UUID())
        XCTAssertThrowsError(try slot.begin(), "a late callback from another capture cannot release this slot")
        slot.finish(generation)
        XCTAssertNoThrow(try slot.begin())
    }
}
