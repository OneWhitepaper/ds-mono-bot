import AppKit
import XCTest
@testable import MoMoComputerUse

final class PermissionsTests: XCTestCase {
    private func context() -> NativeContext {
        NativeContext(applications: NativeApplications(), accessibility: Accessibility(), inputs: NativeInputs(), limits: [:])
    }

    func testPermissionStatusUsesHelperBrandIdentityAndOmitsMissingDiagnosticFields() throws {
        let result = try XCTUnwrap(Permissions.dispatch("permissionStatus", params: [:], context: context()) as? JSON)
        let helper = try XCTUnwrap(result["helper"] as? JSON)
        let launch = try XCTUnwrap(result["launchApplication"] as? JSON)
        XCTAssertEqual(launch["name"] as? String, helper["name"] as? String)
        XCTAssertEqual(launch["path"] as? String, helper["path"] as? String)
        if let icon = launch["icon"] as? String { try assertApplicationIcon(icon) }
        let parent = try XCTUnwrap(result["parent"] as? JSON)
        XCTAssertFalse(parent.values.contains { $0 is NSNull })
    }

    func testApplicationIconResizesLargeSourceToPublicProtocolLimit() throws {
        let source = NSImage(size: NSSize(width: 1024, height: 1024), flipped: false) { frame in
            NSColor.systemPurple.setFill()
            frame.fill()
            return true
        }
        let icon = try XCTUnwrap(Permissions.pngIcon(image: source))
        try assertApplicationIcon(icon)
        let data = try XCTUnwrap(Data(base64Encoded: String(icon.dropFirst("data:image/png;base64,".count))))
        let bitmap = try XCTUnwrap(NSBitmapImageRep(data: data))
        XCTAssertEqual(bitmap.pixelsWide, 64)
        XCTAssertEqual(bitmap.pixelsHigh, 64)
    }

    func testApplicationIconsUsePngDataUrlsAndSkipMissingPaths() throws {
        let path = "/System/Library/CoreServices/Finder.app"
        let missing = "/momo-does-not-exist.app"
        let icons = try XCTUnwrap(Permissions.dispatch("applicationIcons", params: ["paths": [path, missing]], context: context()) as? JSON)
        try assertApplicationIcon(XCTUnwrap(icons[path] as? String))
        XCTAssertNil(icons[missing])
    }

    private func assertApplicationIcon(_ icon: String, file: StaticString = #filePath, line: UInt = #line) throws {
        let prefix = "data:image/png;base64,"
        XCTAssertTrue(icon.hasPrefix(prefix), file: file, line: line)
        XCTAssertLessThanOrEqual(icon.count, 65_536, file: file, line: line)
        let data = try XCTUnwrap(Data(base64Encoded: String(icon.dropFirst(prefix.count))), file: file, line: line)
        XCTAssertEqual(Array(data.prefix(8)), [137, 80, 78, 71, 13, 10, 26, 10], file: file, line: line)
    }

    func testInvalidPermissionFailsBeforeOpeningSystemSettings() {
        XCTAssertThrowsError(try Permissions.dispatch("openPermissionSettings", params: ["permission": "momo-not-a-permission"], context: context())) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "INVALID_ARGUMENT")
        }
    }

    func testCancellationStopsPermissionRequestBeforeAnyUi() {
        let current = context()
        current.cancellation.cancel()
        XCTAssertThrowsError(try Permissions.dispatch("requestPermission", params: ["permission": "accessibility"], context: current)) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "CANCELLED")
        }
    }
}
