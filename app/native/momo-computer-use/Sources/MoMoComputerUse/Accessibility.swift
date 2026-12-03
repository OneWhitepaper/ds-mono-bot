import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

final class Accessibility {
    private struct Snapshot {
        let id: String
        let appHandle: String
        let pid: pid_t
        let windowId: String?
        var elements: [String: AXUIElement] = [:]
        var elementWindows: [String: String?] = [:]
    }

    private var snapshots: [String: Snapshot] = [:]
    private let windowObservations = NativeWindowObservations()

    func dispatch(_ method: String, params: JSON, context: NativeContext) throws -> Any? {
        try context.cancellation.check()
        switch method {
        case "listWindows": return try listWindows(params: params, context: context)
        case "getState": return try getState(params: params, context: context)
        case "listActions": return try listActions(params: params, context: context)
        case "getActionSchema": return actionSchema(params: params)
        case "invoke": return try invoke(params: params, context: context)
        case "performAction": return try performAction(params: params, context: context)
        case "setValue": return try setValue(params: params, context: context)
        case "selectText": return try selectText(params: params, context: context)
        case "show": return try show(params: params, context: context)
        default: throw NativeFailure("UNSUPPORTED", "Unsupported accessibility operation: \(method).")
        }
    }

    func capture(params: JSON, context: NativeContext) async throws -> Any? {
        try await Capture.capture(params: params, context: context)
    }

    func invalidate(appHandle: String) {
        snapshots = snapshots.filter { $0.value.appHandle != appHandle }
        windowObservations.invalidate(appHandle: appHandle)
    }

    func recordScreenshotObservation(appHandle: String, pid: pid_t, window: NativeWindow) {
        windowObservations.recordScreenshot(appHandle: appHandle, pid: pid, window: window)
    }

    func validateObservedWindow(appHandle: String, pid: pid_t, windowId: String,
                                 snapshotId: String?) throws -> NativeWindow {
        let observed = try windowObservations.bounds(appHandle: appHandle, pid: pid,
                                                     windowId: windowId, snapshotId: snapshotId)
        let current = try windowRecord(id: windowId, pid: pid)
        try CaptureGeometry.validate(before: observed, after: current.bounds)
        return current
    }

    func elementTarget(params: JSON, context: NativeContext) throws -> (element: AXUIElement, bounds: CGRect?, windowId: String?) {
        let app = try resolve(params: params, context: context)
        let pid = try processID(app)
        configureTimeout(pid: pid, context: context)
        let snapshotId = try string(params, "snapshotId")
        let elementId = try string(params, "elementId")
        guard let snapshot = snapshots[app.handle], snapshot.id == snapshotId, snapshot.pid == pid,
              let element = snapshot.elements[elementId] else {
            throw NativeFailure("STALE_SNAPSHOT", "The accessibility element belongs to an old or unavailable observation. Read the interface again.")
        }
        let owner = snapshot.elementWindows[elementId] ?? nil
        if let scope = optionalString(params, "windowId"), owner != scope {
            throw NativeFailure("STALE_SNAPSHOT", "The element is outside the selected window.")
        }
        if let owner { _ = try windowRecord(id: owner, pid: pid) }
        try validateElementProcess(element, pid: pid)
        return (element, try frame(element), owner)
    }

    private func validateElementProcess(_ element: AXUIElement, pid: pid_t) throws {
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else {
            throw NativeFailure("STALE_SNAPSHOT", "The accessibility element is no longer owned by the selected application. Read the interface again.")
        }
    }

    static func ownedWindows(pid: pid_t, appName: String) throws -> [NativeWindow] {
        guard let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            throw NativeFailure("WINDOW_UNAVAILABLE", "macOS could not list application windows.")
        }
        return rows.compactMap { row in
            guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber, owner.int32Value == pid,
                  let number = row[kCGWindowNumber as String] as? NSNumber,
                  let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  rect.width > 0, rect.height > 0 else { return nil }
            let title = row[kCGWindowName as String] as? String ?? ""
            let layer = (row[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            let visible = ((row[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
            let id = String(number.uint32Value)
            return NativeWindow(id: id, bounds: rect, json: [
                "windowId": id as Any, "appName": appName as Any, "title": title as Any, "bounds": rectJSON(rect) as Any,
                "isOnScreen": (visible && layer == 0) as Any, "onCurrentSpace": NSNull(),
            ])
        }
    }

    static func focusedWindowEvidence(pid: pid_t) -> NativeFocusedWindow? {
        let attribute: (AXUIElement, String) -> CFTypeRef? = { element, name in
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
            return value
        }
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app, 1)
        guard let raw = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        let focused = raw as! AXUIElement
        _ = AXUIElementSetMessagingTimeout(focused, 1)
        var owner: pid_t = 0
        guard AXUIElementGetPid(focused, &owner) == .success, owner == pid,
              attribute(focused, kAXRoleAttribute) as? String == kAXWindowRole as String,
              let title = attribute(focused, kAXTitleAttribute) as? String,
              let position = attribute(focused, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
              let size = attribute(focused, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
        return NativeFocusedWindow(pid: owner, bounds: CGRect(origin: origin, size: dimensions), title: title)
    }

    func windowRecord(id: String, pid: pid_t) throws -> NativeWindow {
        guard let window = try Self.ownedWindows(pid: pid, appName: "").first(where: { $0.id == id }) else {
            throw NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer owned by this application.")
        }
        return window
    }

    private func listWindows(params: JSON, context: NativeContext) throws -> Any {
        let app = try resolve(params: params, context: context)
        let pid = try processID(app)
        let windows = try Self.ownedWindows(pid: pid, appName: app.name)
        let ids = Set(windows.map(\.id))
        snapshots = snapshots.filter { key, snapshot in snapshot.appHandle != app.handle || snapshot.windowId == nil || ids.contains(snapshot.windowId!) }
        return windows.map(\.json)
    }

    private func getState(params: JSON, context: NativeContext) throws -> JSON {
        let app = try resolve(params: params, context: context)
        let requestedWindow = optionalString(params, "windowId")
        // Every read replaces the app's snapshot, including when the new read fails.
        snapshots.removeValue(forKey: app.handle)
        windowObservations.invalidateTree(appHandle: app.handle)
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        try requireLive(app)
        let maxElements = boundedInteger(params["maxElements"] ?? context.limits["maxElements"], default: 2000, min: 1, max: 100000)
        let maxDepth = boundedInteger(params["maxDepth"] ?? context.limits["maxDepth"], default: 25, min: 1, max: 512)
        let includeMenus = (params["includeMenus"] as? Bool) == true
        let details = (params["details"] as? Bool) == true
        let pid = try processID(app)
        let windows = try Self.ownedWindows(pid: pid, appName: app.name)
        let ids = Set(windows.map(\.id))
        snapshots = snapshots.filter { _, old in old.appHandle != app.handle || old.windowId == nil || ids.contains(old.windowId!) }
        let target: NativeWindow?
        if let requestedWindow {
            guard let selected = windows.first(where: { $0.id == requestedWindow }) else {
                throw NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer owned by this application.")
            }
            target = selected
        } else { target = nil }

        let appElement = AXUIElementCreateApplication(pid)
        configureTimeout(pid: pid, context: context)
        var roots = try copyElements(appElement, kAXWindowsAttribute)
        if let target {
            roots = try roots.filter { try matchesWindow($0, target: target, candidates: windows) }
        }
        var snapshot = Snapshot(id: UUID().uuidString, appHandle: app.handle, pid: pid, windowId: requestedWindow)
        var lines: [String] = []
        var elementOutput: [JSON] = []
        var unreadable = false
        var truncated = false
        var count = 0
        if let menuBar = copyElement(appElement, kAXMenuBarAttribute) {
            try visit(menuBar, depth: 0, maxDepth: maxDepth, maxElements: maxElements, includeMenus: includeMenus,
                      details: details, owner: nil, snapshot: &snapshot, lines: &lines,
                      output: &elementOutput, count: &count, truncated: &truncated, unreadable: &unreadable,
                      context: context)
        }
        for root in roots {
            let owner = try mappedWindow(root, candidates: windows)
            try visit(root, depth: 0, maxDepth: maxDepth, maxElements: maxElements, includeMenus: includeMenus,
                      details: details, owner: owner, snapshot: &snapshot, lines: &lines,
                      output: &elementOutput, count: &count, truncated: &truncated, unreadable: &unreadable,
                      context: context)
        }
        try requireLive(app)
        let focusedId = focusedWindow(appElement, candidates: windows)
        let result: JSON = [
            "appHandle": app.handle, "windowId": requestedWindow as Any? ?? NSNull(),
            "focusedWindowId": focusedId as Any? ?? NSNull(), "snapshotId": snapshot.id,
            "tree": NativeAccessibilityText.tree(lines, window: requestedWindow != nil), "elements": elementOutput,
            "windows": windows.map(\.json), "truncated": truncated,
        ]
        var final = result
        if unreadable { final["hasUnreadableElements"] = true }
        snapshots[app.handle] = snapshot
        windowObservations.recordTree(appHandle: app.handle, pid: pid, snapshotId: snapshot.id,
                                      selectedWindow: requestedWindow, windows: windows)
        return final
    }

    private func visit(_ element: AXUIElement, depth: Int, maxDepth: Int, maxElements: Int,
                       includeMenus: Bool, details: Bool, owner: String?, snapshot: inout Snapshot,
                       lines: inout [String], output: inout [JSON], count: inout Int,
                       truncated: inout Bool, unreadable: inout Bool, context: NativeContext) throws {
        try context.cancellation.check()
        guard count < maxElements, depth < maxDepth else { truncated = true; return }
        count += 1
        let role = stringAttribute(element, kAXRoleAttribute) ?? "Unknown"
        let title = stringAttribute(element, kAXTitleAttribute)
        let description = stringAttribute(element, kAXDescriptionAttribute)
        let identifier = stringAttribute(element, kAXIdentifierAttribute)
        let value = jsonAttribute(element, kAXValueAttribute)
        let enabled = boolAttribute(element, kAXEnabledAttribute)
        let focused = boolAttribute(element, kAXFocusedAttribute)
        let valueWritable = isSettable(element, kAXValueAttribute)
        let frame = try? frame(element)
        var actionNames: CFArray?
        let actionsResult = AXUIElementCopyActionNames(element, &actionNames)
        let actions: [String]
        if actionsResult == .success {
            actions = (actionNames as? [String]) ?? []
        } else { actions = [] }
        var id = "e\(count)"
        while snapshot.elements[id] != nil { id = "e\(count)-\(UUID().uuidString.prefix(6))" }
        snapshot.elements[id] = element
        snapshot.elementWindows[id] = owner
        let bounds: [CGFloat]? = frame.map { [$0.minX, $0.minY, $0.width, $0.height] }
        var item: JSON = [
            "elementId": id, "role": role, "title": title as Any? ?? NSNull(),
            "value": value as Any? ?? NSNull(), "description": description as Any? ?? NSNull(),
            "identifier": identifier as Any? ?? NSNull(), "bounds": bounds as Any? ?? NSNull(),
            "actions": actions, "enabled": enabled as Any? ?? NSNull(),
        ]
        if let valueWritable { item["valueWritable"] = valueWritable }
        if let focused { item["focused"] = focused }
        if let selected = boolAttribute(element, kAXSelectedAttribute) { item["selected"] = selected }
        if let range = selectedRange(element) {
            item["selectedRange"] = ["location": range.location, "length": range.length]
            item["selectionWritable"] = isSettable(element, kAXSelectedTextRangeAttribute) ?? false
        }
        output.append(item)
        let indentation = String(repeating: "  ", count: depth)
        let name = [title, description].compactMap { $0 }.first(where: { !$0.isEmpty }) ?? ""
        let detailText: String
        if details {
            let boundsText = bounds.map { " bounds=[\($0.map { String(describing: $0) }.joined(separator: ","))]" } ?? ""
            let identifierText = identifier.map { " identifier=\(quoted($0))" } ?? ""
            let actionsText = actions.isEmpty ? "" : " actions=[\(actions.joined(separator: ","))]"
            detailText = identifierText + boundsText + actionsText
        } else { detailText = "" }
        lines.append(try NativeAccessibilityText.row(depth: depth, id: id, role: role, name: name,
            value: value as? String, focused: focused, enabled: enabled, valueWritable: valueWritable) + detailText)
        if !includeMenus && role == (kAXMenuBarItemRole as String) { return }
        var children: [AXUIElement] = []
        do { children = try copyElements(element, kAXChildrenAttribute) }
        catch { unreadable = true; lines.append("\(indentation)  [One child could not be read.]") }
        for child in children {
            try visit(child, depth: depth + 1, maxDepth: maxDepth, maxElements: maxElements,
                      includeMenus: includeMenus, details: details, owner: owner, snapshot: &snapshot,
                      lines: &lines, output: &output, count: &count, truncated: &truncated,
                      unreadable: &unreadable, context: context)
        }
    }

    private func listActions(params: JSON, context: NativeContext) throws -> Any {
        let target = try elementTarget(params: params, context: context)
        var raw: CFArray?
        let result = AXUIElementCopyActionNames(target.element, &raw)
        guard result == .success else { throw axFailure(result, "Could not read the element's actions") }
        return (raw as? [String]) ?? []
    }

    private func actionSchema(params: JSON) -> JSON {
        ["type": "object", "properties": ["argument": [:] as JSON] as JSON,
         "required": [] as [String], "additionalProperties": false]
    }

    private func invoke(params: JSON, context: NativeContext) throws -> JSON {
        let target = try elementTarget(params: params, context: context)
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        try context.cancellation.check()
        var raw: CFArray?
        let listResult = AXUIElementCopyActionNames(target.element, &raw)
        guard listResult == .success else { throw axFailure(listResult, "Could not check the element's default action") }
        let names = (raw as? [String]) ?? []
        guard let action = names.first(where: { $0 == (kAXPressAction as String) || $0 == (kAXShowMenuAction as String) }) else {
            return ["dispatched": false]
        }
        let result = AXUIElementPerformAction(target.element, action as CFString)
        guard result == .success else { throw axFailure(result, "Could not invoke the element's default action") }
        return ["dispatched": true]
    }

    private func performAction(params: JSON, context: NativeContext) throws -> JSON {
        let target = try elementTarget(params: params, context: context)
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        let action = try string(params, "action")
        guard (params["argument"] == nil || params["argument"] is NSNull) else {
            throw NativeFailure("UNSUPPORTED", "This macOS action does not accept a direct argument.")
        }
        var raw: CFArray?
        let read = AXUIElementCopyActionNames(target.element, &raw)
        guard read == .success, ((raw as? [String]) ?? []).contains(action) else {
            throw NativeFailure("INVALID_ARGUMENT", "The requested action was not advertised by this element.")
        }
        try context.cancellation.check()
        let result = AXUIElementPerformAction(target.element, action as CFString)
        guard result == .success else { throw axFailure(result, "Could not perform the selected action") }
        return ["dispatched": true]
    }

    private func setValue(params: JSON, context: NativeContext) throws -> JSON {
        let target = try elementTarget(params: params, context: context)
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        guard isSettable(target.element, kAXValueAttribute) == true else {
            throw NativeFailure("UNSUPPORTED", "This element does not advertise a writable value.")
        }
        guard let value = params["value"], !(value is NSNull), let cfValue = cfValue(value) else {
            throw NativeFailure("INVALID_ARGUMENT", "The element value is not a supported JSON value.")
        }
        try context.cancellation.check()
        let result = AXUIElementSetAttributeValue(target.element, kAXValueAttribute as CFString, cfValue)
        guard result == .success else { throw axFailure(result, "Could not set the element's value") }
        return ["dispatched": true]
    }

    private func selectText(params: JSON, context: NativeContext) throws -> JSON {
        let target = try elementTarget(params: params, context: context)
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        guard let value = stringAttribute(target.element, kAXValueAttribute) else {
            throw NativeFailure("UNSUPPORTED", "This element does not expose editable text.")
        }
        guard isSettable(target.element, kAXSelectedTextRangeAttribute) == true else {
            throw NativeFailure("UNSUPPORTED", "This element does not expose a writable text selection.")
        }
        let selected = try TextSelection.range(in: value, needle: try string(params, "text"),
            prefix: params["prefix"] as? String, suffix: params["suffix"] as? String,
            selectionType: params["selectionType"] as? String ?? "text")
        var range = CFRange(location: selected.location, length: selected.length)
        guard let axRange = AXValueCreate(.cfRange, &range) else { throw NativeFailure("NATIVE_ERROR", "Could not create the macOS text range.") }
        try context.cancellation.check()
        guard stringAttribute(target.element, kAXValueAttribute) == value else {
            throw NativeFailure("TEXT_CHANGED", "The element text changed before selection. Read the interface again.")
        }
        let result = AXUIElementSetAttributeValue(target.element, kAXSelectedTextRangeAttribute as CFString, axRange)
        guard result == .success else { throw axFailure(result, "Could not select the requested text") }
        guard selectedRange(target.element) == selected, stringAttribute(target.element, kAXValueAttribute) == value else {
            throw NativeFailure("SELECTION_NOT_VERIFIED", "The selected text range could not be verified. Read the interface before continuing.")
        }
        return ["dispatched": true]
    }

    private func show(params: JSON, context: NativeContext) throws -> JSON {
        let app = try resolve(params: params, context: context)
        guard let running = app.application else { throw NativeFailure("STALE_APP", "The selected application is no longer running.") }
        let requested = optionalString(params, "windowId")
        let pid = try processID(app)
        configureTimeout(pid: pid, context: context)
        let windows = try Self.ownedWindows(pid: pid, appName: app.name)
        let window = requested.flatMap { id in windows.first { $0.id == id } }
        if requested != nil && window == nil { throw NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer owned by this application.") }
        let beforePid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let beforeWindow = frontWindowId()
        try context.cancellation.check()
        var dispatched = running.unhide()
        let appElement = AXUIElementCreateApplication(pid)
        let roots = (try? copyElements(appElement, kAXWindowsAttribute)) ?? []
        let root: AXUIElement?
        if let window {
            root = matchingAXWindow(pid: pid, target: window, candidates: windows)
        } else {
            root = copyElement(appElement, kAXFocusedWindowAttribute)
                ?? copyElement(appElement, kAXMainWindowAttribute)
                ?? (roots.count == 1 ? roots.first : nil)
        }
        var selectedWindow = window?.id
        if let root {
            if selectedWindow == nil { selectedWindow = try mappedWindow(root, candidates: windows) }
            if boolAttribute(root, kAXMinimizedAttribute) == true {
                guard isSettable(root, kAXMinimizedAttribute) == true else {
                    throw NativeFailure("UNSUPPORTED", "The selected window does not support restoration without activation.")
                }
                let restored = AXUIElementSetAttributeValue(root, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                guard restored == .success else { throw axFailure(restored, "Could not restore the selected window") }
                dispatched = true
            }
        } else if requested != nil {
            throw NativeFailure("WINDOW_UNAVAILABLE", "macOS did not expose a unique accessibility window for restoration.")
        }
        let afterPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let afterWindow = frontWindowId()
        let changed: Bool? = beforePid == nil || afterPid == nil || beforeWindow == nil || afterWindow == nil ? nil : (beforePid != afterPid || beforeWindow != afterWindow)
        return ["dispatched": dispatched, "windowId": selectedWindow as Any? ?? NSNull(), "foregroundChanged": changed as Any? ?? NSNull()]
    }

    private func resolve(params: JSON, context: NativeContext) throws -> NativeAppRecord {
        let app = try context.applications.resolve(try string(params, "appHandle"))
        _ = try processID(app)
        return app
    }

    private func processID(_ app: NativeAppRecord) throws -> pid_t {
        guard let pid = app.pid, pid > 0 else {
            throw NativeFailure("STALE_APP", "The selected application process is no longer available.")
        }
        return pid
    }

    private func configureTimeout(pid: pid_t, context: NativeContext) {
        let milliseconds = boundedInteger(context.limits["axTimeoutMs"], default: 5000, min: 1, max: 60000)
        _ = AXUIElementSetMessagingTimeout(AXUIElementCreateApplication(pid), Float(milliseconds) / 1000)
    }

    private func requireLive(_ app: NativeAppRecord) throws {
        let pid = try processID(app)
        guard let running = app.application, !running.isTerminated, running.processIdentifier == pid else {
            throw NativeFailure("STALE_APP", "The selected application process is no longer running.")
        }
    }

    private func matchesWindow(_ element: AXUIElement, target: NativeWindow, candidates: [NativeWindow]) throws -> Bool {
        return try mappedWindow(element, candidates: candidates) == target.id
    }

    private func mappedWindow(_ element: AXUIElement, candidates: [NativeWindow]) throws -> String? {
        guard let bounds = try frame(element) else { return nil }
        let title = stringAttribute(element, kAXTitleAttribute)
        return try WindowIdentity.match(bounds: bounds, title: title, candidates: candidates.map { WindowIdentity(bounds: $0.bounds, title: $0.json["title"] as? String ?? "", id: $0.id) }).map { candidates[$0].id }
    }

    private func matchingAXWindow(pid: pid_t, target: NativeWindow, candidates: [NativeWindow]) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        guard let windows = try? copyElements(app, kAXWindowsAttribute) else { return nil }
        return windows.first { (try? mappedWindow($0, candidates: candidates)) == target.id }
    }

    private func focusedWindow(_ app: AXUIElement, candidates: [NativeWindow]) -> String? {
        guard let focused = copyElement(app, kAXFocusedWindowAttribute) else { return nil }
        return try? mappedWindow(focused, candidates: candidates)
    }

    private func copyElements(_ element: AXUIElement, _ attribute: String) throws -> [AXUIElement] {
        var raw: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &raw)
        guard result == .success else {
            if result == .attributeUnsupported || result == .noValue { return [] }
            throw axFailure(result, "Could not read accessibility attribute \(attribute)")
        }
        return (raw as? [AXUIElement]) ?? []
    }

    private func copyElement(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &raw) == .success,
              let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    private func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &raw) == .success else { return nil }
        return raw as? String
    }

    private func jsonAttribute(_ element: AXUIElement, _ attribute: String) -> Any? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &raw) == .success, let raw else { return nil }
        return jsonValue(raw)
    }

    private func boolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool? {
        guard let value = jsonAttribute(element, attribute) else { return nil }
        return value as? Bool
    }

    private func isSettable(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var settable = DarwinBoolean(false)
        let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
        guard result == .success else {
            if result == .attributeUnsupported || result == .noValue { return false }
            return nil
        }
        return settable.boolValue
    }

    private func frame(_ element: AXUIElement) throws -> CGRect? {
        guard let position = jsonAttribute(element, kAXPositionAttribute) as? [CGFloat], position.count == 2,
              let size = jsonAttribute(element, kAXSizeAttribute) as? [CGFloat], size.count == 2 else { return nil }
        return CGRect(x: position[0], y: position[1], width: size[0], height: size[1])
    }

    private func selectedRange(_ element: AXUIElement) -> NSRange? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let value = raw, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(value as! AXValue, .cfRange, &range), range.location >= 0, range.length >= 0 else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    private func quoted(_ text: String) -> String { "\"\(text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"").replacingOccurrences(of: "\n", with: "\\n"))\"" }

    private func frontWindowId() -> String? {
        guard let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]])?.first(where: { ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 }) else { return nil }
        return (info[kCGWindowNumber as String] as? NSNumber)?.stringValue
    }
}

// CUA's public result retains the text tree and removes provider-only element
// arrays. Replay therefore needs observed focus and opaque IDs in this text.
enum NativeAccessibilityText {
    static func tree(_ lines: [String], window: Bool) -> String {
        "AX scope=\(window ? "window" : "app") offsets=UTF-16\n" + lines.joined(separator: "\n")
    }

    static func row(depth: Int, id: String, role: String, name: String, value: String?,
                    focused: Bool?, enabled: Bool?, valueWritable: Bool?) throws -> String {
        let quote: (String) throws -> String = { text in
            String(decoding: try JSONSerialization.data(withJSONObject: text,
                options: [.fragmentsAllowed, .withoutEscapingSlashes]), as: UTF8.self)
        }
        let observedRole = role.range(of: #"\AAX[A-Za-z0-9_]+\z"#, options: .regularExpression) == nil ? "AXUnknown" : role
        let focus = focused == true ? " focused" : ""
        let disabled = enabled == false ? " disabled" : ""
        let writable = valueWritable.map { " valueWritable=\($0)" } ?? ""
        let label = name.isEmpty ? "" : " " + (try quote(name))
        let contents = try value.map { " = " + (try quote($0)) } ?? ""
        return String(repeating: "  ", count: depth) + "- [\(id)] \(observedRole)" + focus + disabled + writable + label + contents
    }
}

final class NativeWindowObservations {
    private struct Observation {
        let pid: pid_t
        let bounds: CGRect
        let snapshotId: String?
        let sequence: UInt64
    }

    private var trees: [String: [String: Observation]] = [:]
    private var screenshots: [String: [String: Observation]] = [:]
    private var sequence: UInt64 = 0

    func invalidate(appHandle: String) {
        trees.removeValue(forKey: appHandle)
        screenshots.removeValue(forKey: appHandle)
    }

    func invalidateTree(appHandle: String) {
        trees.removeValue(forKey: appHandle)
    }

    func recordTree(appHandle: String, pid: pid_t, snapshotId: String,
                    selectedWindow: String?, windows: [NativeWindow]) {
        sequence &+= 1
        let observed = windows.filter { selectedWindow == nil || $0.id == selectedWindow }
        trees[appHandle] = Dictionary(uniqueKeysWithValues: observed.map {
            ($0.id, Observation(pid: pid, bounds: $0.bounds, snapshotId: snapshotId, sequence: sequence))
        })
    }

    func recordScreenshot(appHandle: String, pid: pid_t, window: NativeWindow) {
        sequence &+= 1
        screenshots[appHandle, default: [:]][window.id] = Observation(
            pid: pid, bounds: window.bounds, snapshotId: nil, sequence: sequence)
    }

    func bounds(appHandle: String, pid: pid_t, windowId: String, snapshotId: String?) throws -> CGRect {
        if let snapshotId {
            guard let observation = trees[appHandle]?[windowId], observation.pid == pid,
                  observation.snapshotId == snapshotId else {
                throw NativeFailure("STALE_SNAPSHOT", "The accessibility snapshot no longer covers this window. Read its interface again.")
            }
            return observation.bounds
        }
        let candidates = [trees[appHandle]?[windowId], screenshots[appHandle]?[windowId]]
            .compactMap { $0 }.filter { $0.pid == pid }
        guard let observation = candidates.max(by: { $0.sequence < $1.sequence }) else {
            throw NativeFailure("SCREENSHOT_REQUIRED", "Observe this window with getState or take a fresh screenshot before using coordinates.")
        }
        return observation.bounds
    }
}

struct NativeFocusedWindow {
    let pid: pid_t
    let bounds: CGRect
    let title: String

    func windowId(pid: pid_t, candidates: [NativeWindow]) -> String? {
        guard self.pid == pid, bounds.minX.isFinite, bounds.minY.isFinite,
              bounds.width.isFinite, bounds.height.isFinite, bounds.width > 0, bounds.height > 0 else { return nil }
        let matches = candidates.filter { WindowIdentity.boundsEqual(bounds, $0.bounds) }
        guard matches.count == 1, let window = matches.first,
              window.json["title"] as? String == title else { return nil }
        return window.id
    }
}

struct WindowIdentity {
    let bounds: CGRect
    let title: String
    let id: String

    init(bounds: CGRect, title: String, id: String = "") {
        self.bounds = bounds
        self.title = title
        self.id = id
    }

    static func match(bounds: CGRect, title: String?, candidates: [WindowIdentity]) throws -> Int? {
        let sameBounds = candidates.enumerated().filter { _, candidate in
            approximatelyEqual(bounds, candidate.bounds)
        }
        if let title, !title.isEmpty {
            let exact = sameBounds.filter { $0.element.title == title }
            if exact.count == 1 { return exact[0].offset }
        }
        guard sameBounds.count == 1 else {
            if sameBounds.count > 1 { throw NativeFailure("WINDOW_UNAVAILABLE", "The accessibility surface matches more than one owned window.") }
            return nil
        }
        return sameBounds[0].offset
    }

    static func match(bounds: CGRect, title: String?, candidates: [NativeWindow]) throws -> Int? {
        try match(bounds: bounds, title: title, candidates: candidates.map { WindowIdentity(bounds: $0.bounds, title: $0.json["title"] as? String ?? "", id: $0.id) })
    }

    static func boundsEqual(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
        abs(lhs.minX - rhs.minX) <= 0.5 && abs(lhs.minY - rhs.minY) <= 0.5 &&
        abs(lhs.width - rhs.width) <= 0.5 && abs(lhs.height - rhs.height) <= 0.5
    }

    private static func approximatelyEqual(_ lhs: CGRect, _ rhs: CGRect) -> Bool { boundsEqual(lhs, rhs) }
}

enum TextSelection {
    static func range(in value: String, needle: String, prefix: String? = nil, suffix: String? = nil, selectionType: String = "text") throws -> NSRange {
        guard !needle.isEmpty else { throw NativeFailure("INVALID_ARGUMENT", "The selected text must not be empty.") }
        guard ["text", "cursor_before", "cursor_after"].contains(selectionType) else {
            throw NativeFailure("INVALID_ARGUMENT", "The selection type is not supported.")
        }
        let source = value as NSString
        let needleLength = (needle as NSString).length
        var matches: [NSRange] = []
        var cursor = 0
        while cursor <= source.length {
            let found = source.range(of: needle, options: [.literal], range: NSRange(location: cursor, length: source.length - cursor))
            if found.location == NSNotFound { break }
            let prefixOK: Bool
            if let prefix, !prefix.isEmpty {
                let length = (prefix as NSString).length
                prefixOK = found.location >= length && source.substring(with: NSRange(location: found.location - length, length: length)) == prefix
            } else { prefixOK = true }
            let suffixOK: Bool
            if let suffix, !suffix.isEmpty {
                let start = NSMaxRange(found)
                let length = (suffix as NSString).length
                suffixOK = start + length <= source.length && source.substring(with: NSRange(location: start, length: length)) == suffix
            } else { suffixOK = true }
            if prefixOK && suffixOK { matches.append(found) }
            cursor = found.location + 1
        }
        guard matches.count == 1, let found = matches.first else {
            if matches.isEmpty { throw NativeFailure("TEXT_NOT_FOUND", "The requested text and adjacent context were not found.") }
            throw NativeFailure("AMBIGUOUS_TEXT", "The requested text appears more than once; add adjacent context.")
        }
        switch selectionType {
        case "cursor_before": return NSRange(location: found.location, length: 0)
        case "cursor_after": return NSRange(location: NSMaxRange(found), length: 0)
        default:
            guard found.length == needleLength else { throw NativeFailure("INVALID_ARGUMENT", "The selected text range is invalid.") }
            return found
        }
    }
}

private func requireAX(_ result: AXError, _ operation: String) throws {
    guard result == .success else { throw axFailure(result, operation) }
}

private func axFailure(_ result: AXError, _ operation: String) -> NativeFailure {
    switch result {
    case .apiDisabled: return NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.")
    case .invalidUIElement, .cannotComplete: return NativeFailure("STALE_SNAPSHOT", "The accessibility element is no longer available. Read the interface again.")
    case .attributeUnsupported, .actionUnsupported: return NativeFailure("UNSUPPORTED", "\(operation) is not supported by this element.")
    default: return NativeFailure("NATIVE_ERROR", "\(operation) failed (macOS Accessibility error \(result.rawValue)).")
    }
}

private func jsonValue(_ value: CFTypeRef) -> Any? {
    if CFGetTypeID(value) == CFBooleanGetTypeID() { return (value as? NSNumber)?.boolValue }
    if CFGetTypeID(value) == CFNumberGetTypeID() { return value as? NSNumber }
    if let string = value as? String { return string }
    if let array = value as? [Any] {
        return array.map { item -> Any in
            jsonValue(item as CFTypeRef) ?? NSNull()
        }
    }
    if CFGetTypeID(value) == AXValueGetTypeID() {
        let rect = value as! AXValue
        var point = CGPoint.zero
        if AXValueGetValue(rect, .cgPoint, &point) { return [point.x, point.y] }
        var size = CGSize.zero
        if AXValueGetValue(rect, .cgSize, &size) { return [size.width, size.height] }
        var range = CFRange()
        if AXValueGetValue(rect, .cfRange, &range) { return ["location": range.location, "length": range.length] }
    }
    return nil
}

private func cfValue(_ value: Any) -> CFTypeRef? {
    if let value = value as? String { return value as CFString }
    if let value = value as? NSNumber { return value }
    if let value = value as? [String: Any] { return value as CFDictionary }
    if let value = value as? [Any] { return value as CFArray }
    return nil
}

private func rectJSON(_ rect: CGRect) -> JSON {
    ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
}

private func string(_ params: JSON, _ key: String) throws -> String {
    guard let value = params[key] as? String, !value.isEmpty else { throw NativeFailure("INVALID_ARGUMENT", "\(key) must be a non-empty string.") }
    return value
}

private func optionalString(_ params: JSON, _ key: String) -> String? { (params[key] as? String).flatMap { $0.isEmpty ? nil : $0 } }

private func boundedInteger(_ value: Any?, default fallback: Int, min: Int, max: Int) -> Int {
    guard let number = value as? NSNumber else { return fallback }
    return Swift.min(Swift.max(number.intValue, min), max)
}
