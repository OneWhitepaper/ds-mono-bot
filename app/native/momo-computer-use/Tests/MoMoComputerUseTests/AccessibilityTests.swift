import XCTest
@testable import MoMoComputerUse

final class AccessibilityTests: XCTestCase {
    func testWorkflowTextObservationKeepsOpaqueIDsFocusAndEscapedValues() throws {
        let row = try NativeAccessibilityText.row(depth: 1, id: "e3", role: "AXTextField", name: "Message",
            value: "first\nsecond\r\t\"quoted\"", focused: true, enabled: true, valueWritable: true)
        XCTAssertEqual(row, "  - [e3] AXTextField focused valueWritable=true \"Message\" = \"first\\nsecond\\r\\t\\\"quoted\\\"\"")
        XCTAssertEqual(NativeAccessibilityText.tree([row], window: true), "AX scope=window offsets=UTF-16\n" + row)
        let disabled = try NativeAccessibilityText.row(depth: 0, id: "e4", role: "AXButton", name: "Preview",
            value: nil, focused: nil, enabled: false, valueWritable: nil)
        XCTAssertEqual(disabled, "- [e4] AXButton disabled \"Preview\"")
        let unknown = try NativeAccessibilityText.row(depth: 0, id: "e5", role: "AXTextField", name: "Message",
            value: nil, focused: nil, enabled: nil, valueWritable: nil)
        XCTAssertEqual(unknown, "- [e5] AXTextField \"Message\"")
    }

    func testInvalidAccessibilityRolesCannotInjectFocusOrAdditionalRows() throws {
        for role in ["AXTextField focused", "AXTextField\n  - [other] AXTextField focused", "AXTextField\rdisabled", ""] {
            let row = try NativeAccessibilityText.row(depth: 0, id: "e1", role: role, name: "Message",
                value: "", focused: nil, enabled: true, valueWritable: true)
            XCTAssertEqual(row, "- [e1] AXUnknown valueWritable=true \"Message\" = \"\"")
        }
    }

    func testNoArgumentActionSchemaMatchesThePublicProtocol() throws {
        let context = NativeContext(applications: NativeApplications(), accessibility: Accessibility(), inputs: NativeInputs(), limits: [:])
        let schema = try XCTUnwrap(try context.accessibility.dispatch("getActionSchema", params: ["action": "AXPress"], context: context) as? JSON)
        XCTAssertEqual(schema["type"] as? String, "object")
        XCTAssertEqual(schema["required"] as? [String], [])
        XCTAssertEqual(schema["additionalProperties"] as? Bool, false)
        let properties = try XCTUnwrap(schema["properties"] as? JSON)
        let argument = try XCTUnwrap(properties["argument"] as? JSON)
        XCTAssertTrue(argument.isEmpty)
        XCTAssertNoThrow(try JSONSerialization.data(withJSONObject: schema))
    }

    func testTextSelectionUsesUTF16Offsets() throws {
        let range = try TextSelection.range(in: "🐱 café MoMo café", needle: "MoMo")
        XCTAssertEqual(range, NSRange(location: 8, length: 4))
    }

    func testAmbiguousSelectionNeedsAdjacentContext() throws {
        XCTAssertThrowsError(try TextSelection.range(in: "one cat / two cat", needle: "cat")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "AMBIGUOUS_TEXT")
        }
        XCTAssertEqual(try TextSelection.range(in: "one cat / two cat", needle: "cat", prefix: "two "), NSRange(location: 14, length: 3))
        XCTAssertThrowsError(try TextSelection.range(in: "one cat / two cat", needle: "cat", prefix: "one"))
    }

    func testCursorPlacementPreservesTextRangeBoundaries() throws {
        XCTAssertEqual(try TextSelection.range(in: "hello MoMo", needle: "MoMo", selectionType: "cursor_before"), NSRange(location: 6, length: 0))
        XCTAssertEqual(try TextSelection.range(in: "hello MoMo", needle: "MoMo", selectionType: "cursor_after"), NSRange(location: 10, length: 0))
        XCTAssertThrowsError(try TextSelection.range(in: "hello", needle: ""))
        XCTAssertThrowsError(try TextSelection.range(in: "hello", needle: "hello", selectionType: "replace"))
    }

    func testOverlappingAndCanonicallySimilarTextIsNotSilentlySelected() throws {
        XCTAssertThrowsError(try TextSelection.range(in: "aaa", needle: "aa")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "AMBIGUOUS_TEXT")
        }
        XCTAssertThrowsError(try TextSelection.range(in: "caf\u{65}\u{301}", needle: "café")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "TEXT_NOT_FOUND")
        }
    }

    func testWindowMatchingRefusesAmbiguousGeometry() throws {
        let frame = CGRect(x: 10, y: 20, width: 800, height: 600)
        let candidates = [WindowIdentity(bounds: frame, title: "First"), WindowIdentity(bounds: frame, title: "Second")]
        XCTAssertEqual(try WindowIdentity.match(bounds: frame, title: "Second", candidates: candidates), 1)
        XCTAssertThrowsError(try WindowIdentity.match(bounds: frame, title: nil, candidates: candidates)) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "WINDOW_UNAVAILABLE")
        }
        XCTAssertNil(try WindowIdentity.match(bounds: CGRect(x: 11, y: 20, width: 800, height: 600), title: "First", candidates: candidates))
    }

    func testInputFocusRequiresMatchingProcessGeometryAndTitle() {
        let bounds = CGRect(x: 120, y: 577, width: 640, height: 452)
        let window = NativeWindow(id: "6024", bounds: bounds, json: ["title": "Editor"])
        XCTAssertEqual(NativeFocusedWindow(pid: 22820, bounds: bounds, title: "Editor")
            .windowId(pid: 22820, candidates: [window]), "6024")
        let invalid = [NativeFocusedWindow(pid: 99, bounds: bounds, title: "Editor"),
            NativeFocusedWindow(pid: 22820, bounds: bounds, title: "Other document"),
            NativeFocusedWindow(pid: 22820, bounds: bounds, title: ""),
            NativeFocusedWindow(pid: 22820, bounds: bounds.offsetBy(dx: 1, dy: 0), title: "Editor"),
            NativeFocusedWindow(pid: 22820, bounds: CGRect(x: 120, y: 577, width: 0, height: 452), title: "Editor"),
            NativeFocusedWindow(pid: 22820, bounds: CGRect(x: CGFloat.infinity, y: 577, width: 640, height: 452), title: "Editor")]
        for evidence in invalid { XCTAssertNil(evidence.windowId(pid: 22820, candidates: [window])) }
    }

    func testInputFocusCannotResolveTwoIdenticalOwnedWindows() {
        let bounds = CGRect(x: 120, y: 577, width: 640, height: 452)
        let first = NativeWindow(id: "6024", bounds: bounds, json: ["title": "Editor"])
        let second = NativeWindow(id: "6025", bounds: bounds, json: ["title": "Editor"])
        let focus = NativeFocusedWindow(pid: 22820, bounds: bounds, title: "Editor")
        XCTAssertNil(focus.windowId(pid: 22820, candidates: [first, second]))
        let distinct = NativeWindow(id: "6025", bounds: bounds, json: ["title": "Preview"])
        XCTAssertNil(focus.windowId(pid: 22820, candidates: [distinct, first]))
    }

    func testScreenshotAndAccessibilityObservationsRemainIndependent() throws {
        let observations = NativeWindowObservations()
        let first = NativeWindow(id: "42", bounds: CGRect(x: 10, y: 20, width: 800, height: 600), json: [:])
        let moved = NativeWindow(id: "42", bounds: CGRect(x: 30, y: 20, width: 800, height: 600), json: [:])
        observations.recordTree(appHandle: "app", pid: 7, snapshotId: "tree-1", selectedWindow: nil, windows: [first])
        observations.recordScreenshot(appHandle: "app", pid: 7, window: moved)
        XCTAssertEqual(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: "tree-1"), first.bounds)
        XCTAssertEqual(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: nil), moved.bounds)
        observations.invalidateTree(appHandle: "app")
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: "tree-1")) { error in
            XCTAssertEqual((error as? NativeFailure)?.code, "STALE_SNAPSHOT")
        }
        XCTAssertEqual(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: nil), moved.bounds)
    }

    func testReplacingAccessibilitySnapshotInvalidatesItsPreviousWindowCoverage() throws {
        let observations = NativeWindowObservations()
        let first = NativeWindow(id: "42", bounds: CGRect(x: 10, y: 20, width: 800, height: 600), json: [:])
        let second = NativeWindow(id: "43", bounds: CGRect(x: 100, y: 100, width: 400, height: 300), json: [:])
        observations.recordTree(appHandle: "app", pid: 7, snapshotId: "tree-1", selectedWindow: nil, windows: [first, second])
        observations.recordTree(appHandle: "app", pid: 7, snapshotId: "tree-2", selectedWindow: "43", windows: [first, second])
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: "tree-1"))
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: "tree-2"))
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: nil))
        XCTAssertEqual(try observations.bounds(appHandle: "app", pid: 7, windowId: "43", snapshotId: "tree-2"), second.bounds)
    }

    func testWindowObservationsCannotCrossApplicationsOrProcessLifetimes() throws {
        let observations = NativeWindowObservations()
        let window = NativeWindow(id: "42", bounds: CGRect(x: 10, y: 20, width: 800, height: 600), json: [:])
        observations.recordScreenshot(appHandle: "app", pid: 7, window: window)
        XCTAssertThrowsError(try observations.bounds(appHandle: "other", pid: 7, windowId: "42", snapshotId: nil))
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 8, windowId: "42", snapshotId: nil))
        observations.invalidate(appHandle: "app")
        XCTAssertThrowsError(try observations.bounds(appHandle: "app", pid: 7, windowId: "42", snapshotId: nil))
    }
}
