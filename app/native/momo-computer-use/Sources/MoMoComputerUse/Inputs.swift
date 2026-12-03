import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum NativeKeyCode {
    private static let keys: [String: CGKeyCode] = {
        let definitions: [String: CGKeyCode] = [
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09,
        "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14,
        "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18, "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D,
        "]": 0x1E, "o": 0x1F, "u": 0x20, "[": 0x21, "i": 0x22, "p": 0x23, "Return": 0x24, "Enter": 0x24, "l": 0x25,
        "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29, "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E,
        ".": 0x2F, "Tab": 0x30, "Space": 0x31, " ": 0x31, "`": 0x32, "Delete": 0x33, "Backspace": 0x33,
        "Escape": 0x35, "Esc": 0x35, "Command": 0x37, "cmd": 0x37, "command": 0x37, "Shift": 0x38, "shift": 0x38,
        "CapsLock": 0x39, "Option": 0x3A, "alt": 0x3A, "option": 0x3A, "Control": 0x3B, "ctrl": 0x3B, "control": 0x3B,
        "RightShift": 0x3C, "RightOption": 0x3D, "RightControl": 0x3E, "Function": 0x3F, "fn": 0x3F,
        "F1": 0x7A, "F2": 0x78, "F3": 0x63, "F4": 0x76, "F5": 0x60, "F6": 0x61, "F7": 0x62, "F8": 0x64,
        "F9": 0x65, "F10": 0x6D, "F11": 0x67, "F12": 0x6F, "F13": 0x69, "F14": 0x6B, "F15": 0x71, "F16": 0x6A,
        "F17": 0x40, "F18": 0x4F, "F19": 0x50, "F20": 0x5A, "Home": 0x73, "End": 0x77, "PageUp": 0x74,
        "PageDown": 0x79, "Left": 0x7B, "Right": 0x7C, "Down": 0x7D, "Up": 0x7E,
        "KP_0": 0x52, "KP_1": 0x53, "KP_2": 0x54, "KP_3": 0x55, "KP_4": 0x56, "KP_5": 0x57,
        "KP_6": 0x58, "KP_7": 0x59, "KP_8": 0x5B, "KP_9": 0x5C, "KP_Enter": 0x4C, "KP_Decimal": 0x41,
        "KP_Multiply": 0x43, "KP_Add": 0x45, "KP_Divide": 0x4B, "KP_Subtract": 0x4E, "KP_Equal": 0x51,
        "ForwardDelete": 0x75,
        ]
        return Dictionary(definitions.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { first, _ in first })
    }()

    static func resolve(_ key: String) throws -> CGKeyCode {
        guard let code = keys[key.lowercased()] else {
            throw NativeFailure("INVALID_ARGUMENT", "The key name is not supported on macOS: \(key).")
        }
        return code
    }

    static func modifierFlags(_ names: [String]) throws -> CGEventFlags {
        var flags: CGEventFlags = []
        for name in names {
            switch name.lowercased() {
            case "command", "cmd": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "option", "alt": flags.insert(.maskAlternate)
            case "control", "ctrl": flags.insert(.maskControl)
            case "fn": flags.insert(.maskSecondaryFn)
            default: throw NativeFailure("INVALID_ARGUMENT", "The modifier is not supported on macOS: \(name).")
            }
        }
        return flags
    }

    static func modifierFlag(for code: CGKeyCode) -> CGEventFlags {
        switch code {
        case 0x37: return .maskCommand
        case 0x38, 0x3C: return .maskShift
        case 0x3A, 0x3D: return .maskAlternate
        case 0x3B, 0x3E: return .maskControl
        case 0x3F: return .maskSecondaryFn
        default: return []
        }
    }

    static func modifierCodes(_ names: [String]) throws -> [CGKeyCode] {
        _ = try modifierFlags(names)
        var output: [CGKeyCode] = []
        for name in names {
            let code = try resolve(name)
            if !output.contains(code) { output.append(code) }
        }
        return output
    }
}

private final class SystemInputOwners {
    static let shared = SystemInputOwners()
    private let lock = NSLock()
    private var owners: [String: UUID] = [:]

    func claim(_ input: String, owner: UUID) throws {
        lock.lock(); defer { lock.unlock() }
        guard owners[input] == nil else { throw NativeFailure("INPUT_BUSY", "That system input is already held. Release it before pressing it again.") }
        owners[input] = owner
    }

    func release(_ input: String, owner: UUID) {
        lock.lock(); defer { lock.unlock() }
        if owners[input] == owner { owners.removeValue(forKey: input) }
    }

    func checkMouseMovement(owner: UUID) throws {
        lock.lock(); defer { lock.unlock() }
        guard !owners.contains(where: { $0.key.hasPrefix("mouse:") && $0.value != owner }) else {
            throw NativeFailure("INPUT_BUSY", "Another connection is holding the system mouse. Wait for its gesture to finish.")
        }
    }
}

enum NativeInputGeometry {
    static func screenPoint(x: CGFloat, y: CGFloat, in bounds: CGRect) throws -> CGPoint {
        guard x.isFinite, y.isFinite, bounds.width > 0, bounds.height > 0,
              x >= 0, y >= 0, x < bounds.width, y < bounds.height else {
            throw NativeFailure("INVALID_ARGUMENT", "The point lies outside the selected window.")
        }
        return CGPoint(x: bounds.minX + x, y: bounds.minY + y)
    }

    static func pointerType(heldButton: CGMouseButton?) -> CGEventType {
        guard let heldButton else { return .mouseMoved }
        if heldButton == .left { return .leftMouseDragged }
        if heldButton == .right { return .rightMouseDragged }
        return .otherMouseDragged
    }
}

enum NativeInputForeground {
    struct Snapshot {
        let pid: pid_t?
        let windows: [NativeWindow]
    }

    @discardableResult
    static func requireWindow(_ window: NativeWindow, pid: pid_t, snapshot: Snapshot,
                              focusedWindow: () -> NativeFocusedWindow?,
                              currentSnapshot: () throws -> Snapshot) throws -> NativeWindow {
        guard snapshot.pid == pid else {
            throw NativeFailure("FOREGROUND_REQUIRED", "System input requires the selected application to be in the foreground. Activate it and inspect it again first.")
        }
        let visible = snapshot.windows.filter { ($0.json["isOnScreen"] as? Bool) == true }
        let selected = visible.filter { $0.id == window.id }
        guard selected.count == 1, let current = selected.first,
              WindowIdentity.boundsEqual(current.bounds, window.bounds) else {
            throw NativeFailure("FOREGROUND_REQUIRED", "The selected foreground window changed. Inspect it again.")
        }
        if visible.first?.id == window.id { return current }
        // Screen sharing can insert an owned CG decoration before the focused
        // AX window. It remains an occluder at its actual pointer coordinates.
        guard focusedWindow()?.windowId(pid: pid, candidates: visible) == window.id else {
            throw NativeFailure("FOREGROUND_REQUIRED", "System input requires the selected window to be the frontmost window.")
        }
        // AX can wait on the target process. Reject any foreground or surface
        // change during that wait rather than qualifying a newer window state.
        try requireUnchanged(pid: pid, before: snapshot, after: currentSnapshot())
        return current
    }

    static func requireUnchanged(pid: pid_t, before: Snapshot, after: Snapshot) throws {
        let visible = before.windows.filter { ($0.json["isOnScreen"] as? Bool) == true }
        let fresh = after
        let freshVisible = fresh.windows.filter { ($0.json["isOnScreen"] as? Bool) == true }
        guard before.pid == pid, fresh.pid == pid, visible.count == freshVisible.count,
              zip(visible, freshVisible).allSatisfy({ before, after in
                  before.id == after.id && WindowIdentity.boundsEqual(before.bounds, after.bounds) &&
                      (before.json["title"] as? String) == (after.json["title"] as? String)
              }) else {
            throw NativeFailure("FOREGROUND_REQUIRED", "The selected foreground window changed while checking focus. Inspect it again.")
        }
    }
}

enum NativeInputVisibility {
    struct Hit {
        let pid: pid_t
        let windowId: String
    }

    static func requireTarget(point: CGPoint, windowId: String, pid: pid_t, rows: [[String: Any]],
                              trustedDock: (pid_t) -> Bool, accessibilityHit: () -> Hit?,
                              currentRows: () -> [[String: Any]]? = { nil }) throws {
        let hits = windows(at: point, in: rows)
        let refusal = NativeFailure("FOREGROUND_REQUIRED", "Another window covers the system pointer target. Inspect the selected window after making it visible.")
        let selectedIndex: ([[String: Any]]) -> Int? = { candidates in
            candidates.firstIndex { row in
                let owner = row[kCGWindowOwnerPID as String] as? NSNumber
                let id = row[kCGWindowNumber as String] as? NSNumber
                return owner?.int32Value == pid && id.map { String($0.uint32Value) } == windowId
            }
        }
        guard let selected = selectedIndex(hits) else { throw refusal }
        if selected == 0 { return }
        // Dock can report a screen-sized rectangle over an unobstructed app.
        // Other overlays stay blocking even if accessibility cannot see them.
        guard hits[..<selected].allSatisfy({ row in
            guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber else { return false }
            return trustedDock(owner.int32Value)
        }), let hit = accessibilityHit(), hit.pid == pid, hit.windowId == windowId else { throw refusal }
        // AX may wait on another process. Re-read global z-order once, without
        // another AX query, so a new nonactivating overlay cannot use old rows.
        guard let current = currentRows() else { throw refusal }
        let fresh = windows(at: point, in: current)
        guard let currentSelected = selectedIndex(fresh), sameSurface(fresh[currentSelected], hits[selected]),
              fresh[..<currentSelected].allSatisfy({ row in
                  guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber,
                        trustedDock(owner.int32Value) else { return false }
                  return hits[..<selected].contains { sameSurface(row, $0) }
              }) else { throw refusal }
    }

    private static func windows(at point: CGPoint, in rows: [[String: Any]]) -> [[String: Any]] {
        rows.filter { row in
            guard (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0,
                  let bounds = row[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return rect.contains(point)
        }
    }

    private static func sameSurface(_ lhs: [String: Any], _ rhs: [String: Any]) -> Bool {
        guard let id = lhs[kCGWindowNumber as String] as? NSNumber,
              let owner = lhs[kCGWindowOwnerPID as String] as? NSNumber,
              id == rhs[kCGWindowNumber as String] as? NSNumber,
              owner == rhs[kCGWindowOwnerPID as String] as? NSNumber,
              let lhsBounds = lhs[kCGWindowBounds as String] as? NSDictionary,
              let rhsBounds = rhs[kCGWindowBounds as String] as? NSDictionary,
              let left = CGRect(dictionaryRepresentation: lhsBounds as CFDictionary),
              let right = CGRect(dictionaryRepresentation: rhsBounds as CFDictionary) else { return false }
        return WindowIdentity.boundsEqual(left, right) &&
            (lhs[kCGWindowLayer as String] as? NSNumber) == (rhs[kCGWindowLayer as String] as? NSNumber) &&
            (lhs[kCGWindowAlpha as String] as? NSNumber) == (rhs[kCGWindowAlpha as String] as? NSNumber)
    }

    static func isSystemDock(bundleId: String?, bundlePath: String?, executablePath: String?) -> Bool {
        bundleId == "com.apple.dock" && bundlePath == "/System/Library/CoreServices/Dock.app" &&
            executablePath == "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
    }

    static func trustedDock(pid: pid_t) -> Bool {
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { return false }
        return isSystemDock(bundleId: app.bundleIdentifier,
            bundlePath: app.bundleURL?.resolvingSymlinksInPath().path,
            executablePath: app.executableURL?.resolvingSymlinksInPath().path)
    }

    static func accessibilityHit(at point: CGPoint, pid: pid_t, windows: [NativeWindow]) -> Hit? {
        let system = AXUIElementCreateSystemWide()
        var element: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element) == .success,
              let element else { return nil }
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return nil }
        _ = AXUIElementSetMessagingTimeout(element, 1)
        let window: AXUIElement
        if attribute(element, kAXRoleAttribute) as? String == kAXWindowRole as String { window = element }
        else {
            guard let raw = attribute(element, kAXWindowAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            window = raw as! AXUIElement
        }
        _ = AXUIElementSetMessagingTimeout(window, 1)
        guard AXUIElementGetPid(window, &owner) == .success, owner == pid,
              let position = attribute(window, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
              let size = attribute(window, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
              let index = try? WindowIdentity.match(bounds: CGRect(origin: origin, size: dimensions),
                  title: attribute(window, kAXTitleAttribute) as? String, candidates: windows) else { return nil }
        return Hit(pid: owner, windowId: windows[index].id)
    }

    private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }
}

enum NativeHeldInput {
    case key(key: String, appHandle: String, windowId: String?, useSystem: Bool, point: CGPoint?)
    case mouse(button: CGMouseButton, name: String, appHandle: String, windowId: String, useSystem: Bool)

    var json: JSON {
        switch self {
        case let .key(key, appHandle, windowId, useSystem, _):
            var value: JSON = ["kind": "key", "key": key, "appHandle": appHandle, "mode": useSystem ? "system" : (windowId == nil ? "application" : "window")]
            if let windowId { value["windowId"] = windowId }
            return value
        case let .mouse(_, name, appHandle, windowId, useSystem):
            return ["kind": "mouse", "button": name, "appHandle": appHandle, "windowId": windowId, "mode": useSystem ? "system" : "window"]
        }
    }
}

final class NativeInputs {
    private static let dispatchLock = NSRecursiveLock()
    private let owner = UUID()

    private let lock = NSRecursiveLock()
    private var held: [NativeHeldInput] = []
    private var hovered: AXUIElement?

    func heldInputs() -> [JSON] {
        lock.lock(); defer { lock.unlock() }
        return held.map(\.json)
    }

    private func heldFlags(appHandle: String, system: Bool, excluding code: CGKeyCode? = nil) -> CGEventFlags {
        lock.lock(); defer { lock.unlock() }
        var flags: CGEventFlags = []
        for item in held {
            if case let .key(key, handle, _, useSystem, _) = item, handle == appHandle, useSystem == system,
               let current = try? NativeKeyCode.resolve(key), current != code {
                flags.formUnion(NativeKeyCode.modifierFlag(for: current))
            }
        }
        return flags
    }

    @discardableResult
    func releaseHeldInputs(context: NativeContext) -> [JSON] {
        Self.dispatchLock.lock(); defer { Self.dispatchLock.unlock() }
        if let hovered { _ = AXUIElementPerformAction(hovered, kAXShowDefaultUIAction as CFString); self.hovered = nil }
        lock.lock(); let pending = held.reversed(); held.removeAll(); lock.unlock()
        var released: [JSON] = []
        for input in pending {
            switch input {
            case let .key(key, appHandle, _, useSystem, point):
                guard let code = try? NativeKeyCode.resolve(key) else { continue }
                if useSystem { SystemInputOwners.shared.release("key:\(code)", owner: owner) }
                let app = try? context.applications.resolve(appHandle)
                guard (useSystem || app != nil), let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { continue }
                if let point { event.location = point }
                if useSystem { event.post(tap: .cghidEventTap) }
                else if let pid = app?.pid { event.postToPid(pid) }
                released.append(input.json)
            case let .mouse(button, _, appHandle, _, useSystem):
                if useSystem { SystemInputOwners.shared.release("mouse:\(button.rawValue)", owner: owner) }
                let app = try? context.applications.resolve(appHandle)
                guard (useSystem || app != nil), let point = CGEvent(source: nil)?.location,
                      let event = CGEvent(mouseEventSource: nil, mouseType: mouseUpType(button), mouseCursorPosition: point, mouseButton: button) else { continue }
                if useSystem { event.post(tap: .cghidEventTap) }
                else if let pid = app?.pid { event.postToPid(pid) }
                released.append(input.json)
            }
        }
        return released
    }

    func dispatch(_ method: String, params: JSON, context: NativeContext) throws -> Any? {
        Self.dispatchLock.lock(); defer { Self.dispatchLock.unlock() }
        try context.cancellation.check()
        switch method {
        case "typeText": return try typeText(params, context: context)
        case "paste": return try paste(params, context: context)
        case "pressKey": return try pressKey(params, context: context)
        case "sendKeyEvent": return try sendKeyEvent(params, context: context)
        case "toggleMouse": return try toggleMouse(params, context: context)
        case "mouseMove": return try mouseMove(params, context: context)
        case "click": return try click(params, context: context)
        case "scroll": return try scroll(params, context: context)
        case "drag": return try drag(params, context: context)
        default: throw NativeFailure("UNSUPPORTED", "Unsupported input operation: \(method).")
        }
    }

    private func target(_ params: JSON, context: NativeContext, needsWindow: Bool) throws -> (app: NativeAppRecord, window: NativeWindow?) {
        guard let handle = params["appHandle"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "An application handle is required.") }
        let app = try context.applications.resolve(handle)
        guard let pid = app.pid else { throw NativeFailure("APP_UNAVAILABLE", "The selected application is not running.") }
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
        if let windowId = params["windowId"] as? String {
            return (app, try context.accessibility.validateObservedWindow(appHandle: handle, pid: pid,
                windowId: windowId, snapshotId: params["snapshotId"] as? String))
        }
        if needsWindow { throw NativeFailure("INVALID_ARGUMENT", "This input operation requires a window from the current observation.") }
        return (app, nil)
    }

    private func requireSystemForeground(app: NativeAppRecord, window: NativeWindow?, point: CGPoint?) throws {
        guard let pid = app.pid, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
            throw NativeFailure("FOREGROUND_REQUIRED", "System input requires the selected application to be in the foreground. Activate it and inspect it again first.")
        }
        if let window {
            let visible = try Accessibility.ownedWindows(pid: pid, appName: app.name).filter { ($0.json["isOnScreen"] as? Bool) == true }
            let front = try requireForegroundWindow(window, pid: pid, appName: app.name, windows: visible)
            if let point, !front.bounds.contains(point) { throw NativeFailure("FOREGROUND_REQUIRED", "The system pointer target is outside the frontmost window.") }
            if let point {
                guard let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
                    throw NativeFailure("FOREGROUND_REQUIRED", "The system pointer target could not be verified. Inspect the selected window again.")
                }
                try NativeInputVisibility.requireTarget(point: point, windowId: window.id, pid: pid, rows: rows,
                    trustedDock: NativeInputVisibility.trustedDock,
                    accessibilityHit: {
                        guard let hit = NativeInputVisibility.accessibilityHit(at: point, pid: pid, windows: visible),
                              let current = try? Accessibility.ownedWindows(pid: pid, appName: app.name),
                              (try? self.requireForegroundWindow(window, pid: pid, appName: app.name, windows: current)) != nil else { return nil }
                        return hit
                    },
                    currentRows: { CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] })
                let current = try Accessibility.ownedWindows(pid: pid, appName: app.name)
                try NativeInputForeground.requireUnchanged(pid: pid, before: .init(pid: pid, windows: visible),
                    after: .init(pid: NSWorkspace.shared.frontmostApplication?.processIdentifier, windows: current))
            }
        }
    }

    @discardableResult
    private func requireForegroundWindow(_ window: NativeWindow, pid: pid_t, appName: String,
                                         windows: [NativeWindow]) throws -> NativeWindow {
        try NativeInputForeground.requireWindow(window, pid: pid,
            snapshot: .init(pid: NSWorkspace.shared.frontmostApplication?.processIdentifier, windows: windows),
            focusedWindow: { Accessibility.focusedWindowEvidence(pid: pid) }, currentSnapshot: {
                let fresh = try Accessibility.ownedWindows(pid: pid, appName: appName)
                return .init(pid: NSWorkspace.shared.frontmostApplication?.processIdentifier, windows: fresh)
            })
    }

    private func post(_ event: CGEvent, app: NativeAppRecord, useSystem: Bool) throws {
        try requireAccessibility()
        if useSystem { try requireSystemForeground(app: app, window: nil, point: nil); event.post(tap: .cghidEventTap) }
        else if let pid = app.pid { event.postToPid(pid) }
        else { throw NativeFailure("APP_UNAVAILABLE", "The selected application is not running.") }
    }

    private func requireAccessibility() throws {
        guard AXIsProcessTrusted() else { throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Accessibility permission in macOS System Settings.") }
    }

    private func typeText(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: false)
        guard let text = params["text"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "Text is required.") }
        let interval = max(0, min(context.limits["textEventIntervalMs"] as? Double ?? 0.25, 1000))
        for character in text.replacingOccurrences(of: "\r\n", with: "\n") {
            try context.cancellation.check()
            let sequence: [CGEvent]
            if character == "\n" || character == "\r" { sequence = try keyPair(0x24) }
            else if character == "\t" { sequence = try keyPair(0x30) }
            else {
                let units = Array(String(character).utf16)
                guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
                    throw NativeFailure("NATIVE_ERROR", "macOS could not create Unicode keyboard events.")
                }
                down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                sequence = [down, up]
            }
            // After a down is posted, its matching up is unconditional. Cancellation
            // may stop between characters but never leaves a literal key held.
            for event in sequence {
                _ = try context.applications.resolve(target.app.handle)
                if let pid = target.app.pid { event.postToPid(pid) }
                if interval > 0 { Thread.sleep(forTimeInterval: interval / 1000) }
            }
        }
        return ["dispatched": true]
    }

    private func keyPair(_ code: CGKeyCode) throws -> [CGEvent] {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true), let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
            throw NativeFailure("NATIVE_ERROR", "macOS could not create keyboard events.")
        }
        return [down, up]
    }

    private func pressKey(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: false)
        guard let key = params["key"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "A key name is required.") }
        let plus = key == "+" || key.lowercased() == "plus"
        let code = try NativeKeyCode.resolve(plus ? "=" : key)
        var modifiers = params["modifiers"] as? [String] ?? []
        if plus { modifiers.append("shift") }
        var codes = try NativeKeyCode.modifierCodes(modifiers)
        if !codes.contains(code) { codes.append(code) }
        let system = (params["useSystemInput"] as? Bool) == true
        if system { try requireSystemForeground(app: target.app, window: nil, point: nil) }
        lock.lock()
        let conflict = held.contains { item in
            guard case let .key(key, appHandle, _, _, _) = item, appHandle == target.app.handle,
                  let heldCode = try? NativeKeyCode.resolve(key) else { return false }
            return codes.contains(heldCode)
        }
        lock.unlock()
        guard !conflict else { throw NativeFailure("INPUT_BUSY", "A requested key is already held by this connection. Release it before using pressKey.") }
        var pressed: [CGKeyCode] = []
        var flags = heldFlags(appHandle: target.app.handle, system: system)
        defer {
            for code in pressed.reversed() {
                flags.subtract(NativeKeyCode.modifierFlag(for: code))
                if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
                    up.flags = flags
                    if system { up.post(tap: .cghidEventTap) }
                    else if let live = try? context.applications.resolve(target.app.handle), let pid = live.pid { up.postToPid(pid) }
                }
                if system { SystemInputOwners.shared.release("key:\(code)", owner: owner) }
            }
        }
        for code in codes {
            try context.cancellation.check()
            _ = try context.applications.resolve(target.app.handle)
            if system { try requireSystemForeground(app: target.app, window: nil, point: nil) }
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create a keyboard press.") }
            if system { try SystemInputOwners.shared.claim("key:\(code)", owner: owner) }
            flags.formUnion(NativeKeyCode.modifierFlag(for: code))
            down.flags = flags
            if system { down.post(tap: .cghidEventTap) }
            else if let pid = target.app.pid { down.postToPid(pid) }
            pressed.append(code)
        }
        return ["dispatched": true]
    }

    private func sendKeyEvent(_ params: JSON, context: NativeContext) throws -> JSON {
        guard let handle = params["appHandle"] as? String, let key = params["key"] as? String,
              let direction = params["direction"] as? String, ["down", "up"].contains(direction) else {
            throw NativeFailure("INVALID_ARGUMENT", "A key and down/up direction are required.")
        }
        let code = try NativeKeyCode.resolve(key)
        let system = (params["useSystemInput"] as? Bool) == true
        lock.lock(); defer { lock.unlock() }
        let existing = held.firstIndex { if case let .key(k, h, _, _, _) = $0 { return (try? NativeKeyCode.resolve(k)) == code && h == handle }; return false }
        if direction == "down", let existing, case let .key(_, _, _, oldSystem, _) = held[existing], oldSystem != system {
            throw NativeFailure("INPUT_BUSY", "Release the held key before changing its input route.")
        }
        if direction == "up", let existing {
            guard case let .key(_, _, _, oldSystem, _) = held[existing], oldSystem == system else { throw NativeFailure("INVALID_ARGUMENT", "Release the key with the same input mode used to press it.") }
            if system {
                defer { held.remove(at: existing); SystemInputOwners.shared.release("key:\(code)", owner: owner) }
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create the keyboard release.") }
                event.flags = heldFlags(appHandle: handle, system: system, excluding: code)
                event.post(tap: .cghidEventTap)
                return ["dispatched": true]
            }
            guard let app = try? context.applications.resolve(handle), let pid = app.pid else { held.remove(at: existing); return ["dispatched": false] }
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create the keyboard release.") }
            event.flags = heldFlags(appHandle: handle, system: system, excluding: code)
            event.postToPid(pid)
            held.remove(at: existing)
            return ["dispatched": true]
        } else if direction == "up", existing == nil { return ["dispatched": false] }
        let target = try target(params, context: context, needsWindow: false)
        if system { try requireSystemForeground(app: target.app, window: nil, point: nil) }
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: direction == "down") else { throw NativeFailure("NATIVE_ERROR", "macOS could not create the keyboard event.") }
        if system && existing == nil { try SystemInputOwners.shared.claim("key:\(code)", owner: owner) }
        event.flags = heldFlags(appHandle: handle, system: system).union(NativeKeyCode.modifierFlag(for: code))
        if existing != nil { event.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
        if system { event.post(tap: .cghidEventTap) } else if let pid = target.app.pid { event.postToPid(pid) }
        if existing == nil { held.append(.key(key: key, appHandle: target.app.handle, windowId: nil, useSystem: system, point: nil)) }
        return ["dispatched": true]
    }

    private func toggleMouse(_ params: JSON, context: NativeContext) throws -> JSON {
        guard let handle = params["appHandle"] as? String, let windowId = params["windowId"] as? String,
              let buttonName = params["mouseButton"] as? String,
              let direction = params["direction"] as? String, ["down", "up"].contains(direction) else {
            throw NativeFailure("INVALID_ARGUMENT", "A window, mouse button and down/up direction are required.")
        }
        let (button, name, downType, upType, _) = try mouseButton(buttonName)
        let system = (params["useSystemInput"] as? Bool) == true
        lock.lock(); defer { lock.unlock() }
        let existing = held.firstIndex { if case let .mouse(_, n, h, w, _) = $0 { return n == name && h == handle && w == windowId }; return false }
        if direction == "down" { try requireAvailableMouse(button) }
        if direction == "up", let existing {
            guard case let .mouse(_, _, _, _, savedSystem) = held[existing], let point = CGEvent(source: nil)?.location else { throw NativeFailure("NATIVE_ERROR", "macOS could not read the current pointer.") }
            let app = try? context.applications.resolve(handle)
            defer { held.remove(at: existing); if savedSystem { SystemInputOwners.shared.release("mouse:\(button.rawValue)", owner: owner) } }
            guard savedSystem || app != nil else { return ["dispatched": false] }
            guard let event = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: button) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create the mouse release.") }
            if savedSystem { event.post(tap: .cghidEventTap) }
            else if let pid = app?.pid { event.postToPid(pid) }
            return ["dispatched": true]
        }
        else if direction == "up" { return ["dispatched": false] }
        let target = try target(params, context: context, needsWindow: true)
        guard let window = target.window, let point = CGEvent(source: nil)?.location else { throw NativeFailure("NATIVE_ERROR", "macOS could not read the current pointer.") }
        try requireSystemForeground(app: target.app, window: window, point: point)
        guard let event = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: button) else {
            throw NativeFailure("NATIVE_ERROR", "macOS could not create the mouse event.")
        }
        if system { try SystemInputOwners.shared.claim("mouse:\(button.rawValue)", owner: owner) }
        if system { event.post(tap: .cghidEventTap) } else if let pid = target.app.pid { event.postToPid(pid) }
        held.append(.mouse(button: button, name: name, appHandle: target.app.handle, windowId: window.id, useSystem: system))
        return ["dispatched": true]
    }

    private func mouseMove(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: false)
        let system = (params["useSystemInput"] as? Bool) == true
        if let elementId = params["elementId"] as? String {
            let resolved = try context.accessibility.elementTarget(params: params, context: context)
            if !system {
                guard let route = hoverRoute(resolved.element) else { throw NativeFailure("HOVER_UNAVAILABLE", "This element has no enabled accessibility hover action pair.") }
                if let hovered { _ = AXUIElementPerformAction(hovered, kAXShowDefaultUIAction as CFString) }
                guard AXUIElementPerformAction(route, kAXShowAlternateUIAction as CFString) == .success else { throw NativeFailure("HOVER_UNAVAILABLE", "The accessibility hover action could not be performed.") }
                hovered = route
                return ["dispatched": true, "hoverRoute": "accessibility", "systemPointerMoved": false]
            }
            guard let windowId = resolved.windowId else { throw NativeFailure("WINDOW_UNAVAILABLE", "The hovered element is not associated with a visible window.") }
            let window = try context.accessibility.validateObservedWindow(appHandle: target.app.handle,
                pid: target.app.pid!, windowId: windowId, snapshotId: params["snapshotId"] as? String)
            let bounds = resolved.bounds ?? window.bounds
            let point = CGPoint(x: bounds.midX, y: bounds.midY)
            try requireSystemForeground(app: target.app, window: window, point: point)
            try postSystemPointer(point, app: target.app, window: window)
            _ = elementId
            return ["dispatched": true, "hoverRoute": "system-pointer", "systemPointerMoved": true]
        }
        guard system, let windowId = params["windowId"] as? String,
              let x = number(params["x"]), let y = number(params["y"]), let pid = target.app.pid else {
            throw NativeFailure("HOVER_UNAVAILABLE", "macOS accessibility hover requires an observed element; system pointer movement requires an observed window and coordinates.")
        }
        let window = try context.accessibility.validateObservedWindow(appHandle: target.app.handle,
            pid: pid, windowId: windowId, snapshotId: params["snapshotId"] as? String)
        let point = try NativeInputGeometry.screenPoint(x: x, y: y, in: window.bounds)
        try requireSystemForeground(app: target.app, window: window, point: point)
        try postSystemPointer(point, app: target.app, window: window)
        return ["dispatched": true, "hoverRoute": "system-pointer", "systemPointerMoved": true]
    }

    private func postSystemPointer(_ point: CGPoint, app: NativeAppRecord, window: NativeWindow) throws {
        lock.lock(); defer { lock.unlock() }
        try SystemInputOwners.shared.checkMouseMovement(owner: owner)
        let holds = held.compactMap { item -> (CGMouseButton, String, String)? in
            if case let .mouse(button, _, handle, windowId, true) = item { return (button, handle, windowId) }
            return nil
        }
        guard holds.allSatisfy({ $0.1 == app.handle && $0.2 == window.id }), holds.count <= 1 else {
            throw NativeFailure("INPUT_BUSY", "Release the held mouse button before moving the pointer in a different window.")
        }
        let button = holds.first?.0
        guard let event = CGEvent(mouseEventSource: nil, mouseType: NativeInputGeometry.pointerType(heldButton: button),
            mouseCursorPosition: point, mouseButton: button ?? .left) else {
            throw NativeFailure("NATIVE_ERROR", "macOS could not create the pointer event.")
        }
        event.flags = heldFlags(appHandle: app.handle, system: true)
        event.post(tap: .cghidEventTap)
    }

    private func click(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: true)
        guard let window = target.window, let pid = target.app.pid else { throw NativeFailure("INVALID_ARGUMENT", "A selected window is required for a click.") }
        let resolved: (point: CGPoint, element: AXUIElement?)
        if params["elementId"] is String {
            let observation = try context.accessibility.elementTarget(params: params, context: context)
            guard observation.windowId == window.id, let bounds = observation.bounds else { throw NativeFailure("WINDOW_UNAVAILABLE", "The element has no visible bounds in the selected window.") }
            resolved = (CGPoint(x: bounds.midX, y: bounds.midY), observation.element)
        } else {
            guard let x = number(params["x"]), let y = number(params["y"]) else { throw NativeFailure("INVALID_ARGUMENT", "A coordinate or element target is required.") }
            resolved = (try NativeInputGeometry.screenPoint(x: x, y: y, in: window.bounds), nil)
        }
        // A mouse click requires an explicitly foreground window even when the
        // event is sent directly to its process. Background actions use invoke.
        try requireSystemForeground(app: target.app, window: window, point: resolved.point)
        let button = try mouseButton(params["mouseButton"] as? String ?? "left")
        try requireAvailableMouse(button.button)
        let count = params["clickCount"] as? Int ?? 1
        guard [1, 2].contains(count), button.name == "left" || count == 1 else { throw NativeFailure("INVALID_ARGUMENT", "Only left clicks support a double-click.") }
        let hold = params["holdMs"] as? Int ?? 0
        let maxHold = max(0, context.limits["maxClickHoldMs"] as? Int ?? 5000)
        guard hold >= 0, hold <= maxHold else { throw NativeFailure("INVALID_ARGUMENT", "The click hold duration exceeds the configured limit.") }
        let system = (params["useSystemInput"] as? Bool) == true
        let flags = try NativeKeyCode.modifierFlags(params["modifiers"] as? [String] ?? [])
            .union(heldFlags(appHandle: target.app.handle, system: system))
        let releaseModifiers = try holdModifiers(params["modifiers"] as? [String] ?? [], app: target.app, system: system, context: context)
        defer { releaseModifiers() }
        if system { try SystemInputOwners.shared.claim("mouse:\(button.button.rawValue)", owner: owner) }
        defer { if system { SystemInputOwners.shared.release("mouse:\(button.button.rawValue)", owner: owner) } }
        for index in 1...count {
            try context.cancellation.check()
            _ = try context.applications.resolve(target.app.handle)
            if system { try requireSystemForeground(app: target.app, window: window, point: resolved.point) }
            guard let down = CGEvent(mouseEventSource: nil, mouseType: button.down, mouseCursorPosition: resolved.point, mouseButton: button.button),
                  let up = CGEvent(mouseEventSource: nil, mouseType: button.up, mouseCursorPosition: resolved.point, mouseButton: button.button) else {
                throw NativeFailure("NATIVE_ERROR", "macOS could not create mouse events.")
            }
            down.flags = flags; up.flags = flags
            down.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            if system { down.post(tap: .cghidEventTap) }
            else { down.postToPid(pid) }
            do {
                defer {
                    if system { up.post(tap: .cghidEventTap) }
                    else if let app = try? context.applications.resolve(target.app.handle), let livePid = app.pid { up.postToPid(livePid) }
                }
                try cancellableWait(milliseconds: hold, context: context)
            }
            if index < count { try cancellableWait(milliseconds: 60, context: context) }
        }
        return ["dispatched": true]
    }

    private func scroll(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: true)
        guard let window = target.window, let pid = target.app.pid,
              let x = number(params["x"]), let y = number(params["y"]),
              let dx = params["deltaLinesX"] as? Int, let dy = params["deltaLinesY"] as? Int,
              (-10...10).contains(dx), (-10...10).contains(dy), dx != 0 || dy != 0 else {
            throw NativeFailure("INVALID_ARGUMENT", "Scroll requires a point and line deltas between -10 and 10, with one nonzero axis.")
        }
        let point = try NativeInputGeometry.screenPoint(x: x, y: y, in: window.bounds)
        guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0) else {
            throw NativeFailure("NATIVE_ERROR", "macOS could not create the scroll event.")
        }
        event.location = point
        event.postToPid(pid)
        return ["dispatched": true]
    }

    private func drag(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: true)
        guard let window = target.window, let pid = target.app.pid,
              let x1 = number(params["fromX"]), let y1 = number(params["fromY"]), let x2 = number(params["toX"]), let y2 = number(params["toY"]),
              let duration = (params["durationMs"] ?? context.limits["dragDurationMs"]) as? Int, (1...5000).contains(duration),
              let steps = (params["steps"] ?? context.limits["dragSteps"]) as? Int, (1...240).contains(steps) else {
            throw NativeFailure("INVALID_ARGUMENT", "Drag requires valid points, a duration from 1 to 5000 ms, and 1 to 240 steps.")
        }
        let start = try NativeInputGeometry.screenPoint(x: x1, y: y1, in: window.bounds)
        let end = try NativeInputGeometry.screenPoint(x: x2, y: y2, in: window.bounds)
        let button = try mouseButton(params["mouseButton"] as? String ?? "left")
        try requireAvailableMouse(button.button)
        let system = (params["useSystemInput"] as? Bool) == true
        let flags = try NativeKeyCode.modifierFlags(params["modifiers"] as? [String] ?? [])
            .union(heldFlags(appHandle: target.app.handle, system: system))
        if system { try requireSystemForeground(app: target.app, window: window, point: start) }
        let releaseModifiers = try holdModifiers(params["modifiers"] as? [String] ?? [], app: target.app, system: system, context: context)
        defer { releaseModifiers() }
        if system { try SystemInputOwners.shared.claim("mouse:\(button.button.rawValue)", owner: owner) }
        defer { if system { SystemInputOwners.shared.release("mouse:\(button.button.rawValue)", owner: owner) } }
        guard let down = CGEvent(mouseEventSource: nil, mouseType: button.down, mouseCursorPosition: start, mouseButton: button.button) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create a drag event.") }
        down.flags = flags
        if system { down.post(tap: .cghidEventTap) } else { down.postToPid(pid) }
        lock.lock(); held.append(.mouse(button: button.button, name: button.name, appHandle: target.app.handle, windowId: window.id, useSystem: system)); lock.unlock()
        var point = start
        do {
            for index in 1...steps {
                try context.cancellation.check()
                _ = try context.applications.resolve(target.app.handle)
                if system { try requireSystemForeground(app: target.app, window: window, point: point) }
                let fraction = CGFloat(index) / CGFloat(steps)
                point = CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction)
                guard let move = CGEvent(mouseEventSource: nil, mouseType: button.drag, mouseCursorPosition: point, mouseButton: button.button) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create a drag movement.") }
                move.flags = flags
                if system { move.post(tap: .cghidEventTap) } else { move.postToPid(pid) }
                try cancellableWait(milliseconds: Double(duration) / Double(steps), context: context)
            }
            guard let up = CGEvent(mouseEventSource: nil, mouseType: button.up, mouseCursorPosition: point, mouseButton: button.button) else { throw NativeFailure("NATIVE_ERROR", "macOS could not release the drag.") }
            up.flags = flags
            if system { up.post(tap: .cghidEventTap) }
            else if let app = try? context.applications.resolve(target.app.handle), let livePid = app.pid { up.postToPid(livePid) }
            lock.lock(); held.removeAll { if case let .mouse(_, name, handle, id, _) = $0 { return name == button.name && handle == target.app.handle && id == window.id }; return false }; lock.unlock()
            return ["dispatched": true]
        } catch {
            let livePid = (try? context.applications.resolve(target.app.handle))?.pid
            _ = releaseMouse(button: button.button, pid: livePid, point: point, system: system)
            lock.lock(); held.removeAll { if case let .mouse(_, name, handle, id, _) = $0 { return name == button.name && handle == target.app.handle && id == window.id }; return false }; lock.unlock()
            throw error
        }
    }

    private func paste(_ params: JSON, context: NativeContext) throws -> JSON {
        let target = try target(params, context: context, needsWindow: false)
        guard let text = params["text"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "Text is required.") }
        let format = params["format"] as? String ?? "text"
        guard ["text", "html"].contains(format) else { throw NativeFailure("INVALID_ARGUMENT", "Paste format must be text or html.") }
        let maximum = max(1024, (params["maxClipboardBytes"] ?? context.limits["maxClipboardBytes"]) as? Int ?? 33_554_432)
        let timeout = max(1, (params["pasteReadTimeoutMs"] ?? context.limits["pasteReadTimeoutMs"]) as? Int ?? 1000)
        guard text.utf8.count <= maximum else { throw NativeFailure("CLIPBOARD_TOO_LARGE", "The paste content exceeds the configured clipboard limit.") }
        let command = try pasteCommand(app: target.app, params: params, context: context)
        let source = NSPasteboard.general
        let saved = try PasteboardSnapshot(source, maxBytes: maximum)
        let delivery = PasteboardDelivery(text: text, html: format == "html")
        let item = NSPasteboardItem()
        let type = format == "html" ? NSPasteboard.PasteboardType.html.rawValue : NSPasteboard.PasteboardType.string.rawValue
        item.setDataProvider(delivery, forTypes: [NSPasteboard.PasteboardType(type)])
        let clearedCount = source.clearContents()
        guard source.writeObjects([item]) else { try saved.restoreIfOwned(source, expectedCount: clearedCount); throw NativeFailure("NATIVE_ERROR", "The clipboard refused the paste content.") }
        let ownedCount = source.changeCount
        do {
            _ = try context.applications.resolve(target.app.handle)
            guard AXUIElementPerformAction(command, kAXPressAction as CFString) == .success else { throw NativeFailure("PASTE_UNAVAILABLE", "The selected application's Paste command could not be invoked.") }
            let consumed = try delivery.wait(timeoutMs: timeout, cancellation: context.cancellation, pasteboard: source, ownedCount: ownedCount)
            try saved.restoreIfOwned(source, expectedCount: ownedCount)
            guard consumed else { throw NativeFailure("PASTE_NOT_CONSUMED", "The selected application did not read the paste content before the deadline. Inspect it before deciding whether to continue.") }
            return ["dispatched": true]
        } catch {
            try? saved.restoreIfOwned(source, expectedCount: ownedCount)
            throw error
        }
    }

    private func pasteCommand(app: NativeAppRecord, params: JSON, context: NativeContext) throws -> AXUIElement {
        guard let pid = app.pid else { throw NativeFailure("STALE_APP", "The selected application is no longer running.") }
        var raw: CFTypeRef?
        let root = AXUIElementCreateApplication(pid)
        let timeout = max(1, context.limits["axTimeoutMs"] as? Int ?? 1000)
        _ = AXUIElementSetMessagingTimeout(root, Float(timeout) / 1000)
        guard AXUIElementCopyAttributeValue(root, kAXMenuBarAttribute as CFString, &raw) == .success,
              let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else {
            throw NativeFailure("PASTE_UNAVAILABLE", "The selected application does not expose a standard Paste menu command.")
        }
        var remaining = min(100_000, max(1, (params["maxElements"] ?? context.limits["maxElements"]) as? Int ?? 2000))
        let maximumDepth = min(512, max(1, (params["maxDepth"] ?? context.limits["maxDepth"]) as? Int ?? 25))
        let deadline = Date().addingTimeInterval(Double(max(1, context.limits["timeoutMs"] as? Int ?? 30000)) / 1000)
        var matches: [AXUIElement] = []
        func find(_ element: AXUIElement, depth: Int) throws {
            try context.cancellation.check()
            guard remaining > 0, depth < maximumDepth, Date() < deadline else {
                throw NativeFailure("PASTE_UNAVAILABLE", "The Paste menu search was incomplete. Read the interface again before retrying.")
            }
            remaining -= 1
            var character: CFTypeRef?
            var modifiers: CFTypeRef?
            var enabled: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXMenuItemCmdCharAttribute as CFString, &character) == .success,
               (character as? String)?.lowercased() == "v",
               AXUIElementCopyAttributeValue(element, kAXMenuItemCmdModifiersAttribute as CFString, &modifiers) == .success,
               (modifiers as? NSNumber)?.intValue == 0,
               AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabled) == .success,
               (enabled as? Bool) == true,
               (try? actionNames(element).contains(kAXPressAction as String)) == true { matches.append(element) }
            var children: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children)
            if result == .success {
                guard let rows = children as? [AXUIElement] else { throw NativeFailure("PASTE_UNAVAILABLE", "The application exposed an unreadable menu tree.") }
                for child in rows { try find(child, depth: depth + 1) }
            } else if result != .noValue && result != .attributeUnsupported {
                throw NativeFailure("PASTE_UNAVAILABLE", "The Paste menu search could not read the complete menu tree.")
            }
        }
        try find(unsafeBitCast(raw, to: AXUIElement.self), depth: 0)
        guard matches.count == 1, let command = matches.first else {
            throw NativeFailure("PASTE_UNAVAILABLE", "The selected application has no unique enabled standard Paste menu command.")
        }
        return command
    }

    private func actionNames(_ element: AXUIElement) throws -> [String] {
        var raw: CFArray?
        let result = AXUIElementCopyActionNames(element, &raw)
        guard result == .success else { return [] }
        return raw as? [String] ?? []
    }

    private func holdModifiers(_ names: [String], app: NativeAppRecord, system: Bool, context: NativeContext) throws -> () -> Void {
        let codes = try NativeKeyCode.modifierCodes(names)
        var pressed: [CGKeyCode] = []
        var flags = heldFlags(appHandle: app.handle, system: system)
        let release = { [self] in
            for code in pressed.reversed() {
                flags.subtract(NativeKeyCode.modifierFlag(for: code))
                if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
                    up.flags = flags
                    if system { up.post(tap: .cghidEventTap) }
                    else if let live = try? context.applications.resolve(app.handle), let pid = live.pid { up.postToPid(pid) }
                }
                if system { SystemInputOwners.shared.release("key:\(code)", owner: owner) }
            }
            pressed.removeAll()
        }
        do {
            for code in codes {
                try context.cancellation.check()
                _ = try context.applications.resolve(app.handle)
                lock.lock()
                let alreadyHeld = held.contains { item in
                    if case let .key(key, handle, _, _, _) = item { return handle == app.handle && (try? NativeKeyCode.resolve(key)) == code }
                    return false
                }
                lock.unlock()
                guard !alreadyHeld else { throw NativeFailure("INPUT_BUSY", "A gesture modifier is already held. Release it before starting the gesture.") }
                if system { try requireSystemForeground(app: app, window: nil, point: nil) }
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) else { throw NativeFailure("NATIVE_ERROR", "macOS could not create the gesture modifier.") }
                if system { try SystemInputOwners.shared.claim("key:\(code)", owner: owner) }
                flags.formUnion(NativeKeyCode.modifierFlag(for: code))
                event.flags = flags
                if system { event.post(tap: .cghidEventTap) }
                else if let pid = app.pid { event.postToPid(pid) }
                pressed.append(code)
            }
            return release
        } catch { release(); throw error }
    }

    private func hoverRoute(_ element: AXUIElement) -> AXUIElement? {
        var current = element
        for _ in 0..<32 {
            let actions = (try? actionNames(current)) ?? []
            var enabled: CFTypeRef?
            if actions.contains(kAXShowAlternateUIAction as String), actions.contains(kAXShowDefaultUIAction as String),
               AXUIElementCopyAttributeValue(current, kAXEnabledAttribute as CFString, &enabled) == .success,
               (enabled as? Bool) == true { return current }
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(current, kAXParentAttribute as CFString, &raw) == .success,
                  let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
            current = unsafeBitCast(raw, to: AXUIElement.self)
        }
        return nil
    }

    private func mouseButton(_ name: String) throws -> (button: CGMouseButton, name: String, down: CGEventType, up: CGEventType, drag: CGEventType) {
        switch name {
        case "left": return (.left, name, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
        case "right": return (.right, name, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
        case "middle": return (CGMouseButton(rawValue: 2)!, name, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
        default: throw NativeFailure("INVALID_ARGUMENT", "Mouse button must be left, right or middle.")
        }
    }

    private func mouseUpType(_ button: CGMouseButton) -> CGEventType { button == .left ? .leftMouseUp : (button == .right ? .rightMouseUp : .otherMouseUp) }

    private func requireAvailableMouse(_ button: CGMouseButton) throws {
        lock.lock(); defer { lock.unlock() }
        guard !held.contains(where: { if case let .mouse(current, _, _, _, _) = $0 { return current == button }; return false }) else {
            throw NativeFailure("INPUT_BUSY", "Release the held mouse button before starting a click or drag gesture.")
        }
    }

    private func releaseMouse(button: CGMouseButton, pid: pid_t?, point: CGPoint, system: Bool) -> Bool {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: mouseUpType(button), mouseCursorPosition: point, mouseButton: button) else { return false }
        if system { event.post(tap: .cghidEventTap) }
        else if let pid { event.postToPid(pid) }
        else { return false }
        return true
    }

    private func cancellableWait(milliseconds: Double, context: NativeContext) throws {
        let deadline = Date().addingTimeInterval(milliseconds / 1000)
        while Date() < deadline {
            try context.cancellation.check()
            Thread.sleep(forTimeInterval: max(0, min(0.01, deadline.timeIntervalSinceNow)))
        }
        try context.cancellation.check()
    }

    private func cancellableWait(milliseconds: Int, context: NativeContext) throws {
        try cancellableWait(milliseconds: Double(milliseconds), context: context)
    }

    private func currentWindow(_ id: String, pid: pid_t) -> NativeWindow? {
        try? Accessibility.ownedWindows(pid: pid, appName: "").first(where: { $0.id == id })
    }

    private func number(_ value: Any?) -> CGFloat? {
        guard let value = value as? NSNumber else { return nil }
        let number = CGFloat(value.doubleValue)
        return number.isFinite ? number : nil
    }
}

private final class PasteboardDelivery: NSObject, NSPasteboardItemDataProvider {
    private let text: String
    private let html: Bool
    private let condition = NSCondition()
    private var consumed = false

    init(text: String, html: Bool) { self.text = text; self.html = html }

    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
        let data = Data(text.utf8)
        item.setData(data, forType: type)
        condition.lock(); consumed = true; condition.broadcast(); condition.unlock()
        _ = pasteboard
    }

    func wait(timeoutMs: Int, cancellation: Cancellation, pasteboard: NSPasteboard, ownedCount: Int) throws -> Bool {
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
        condition.lock(); defer { condition.unlock() }
        while !consumed && Date() < deadline && pasteboard.changeCount == ownedCount {
            try cancellation.check()
            condition.wait(until: min(deadline, Date().addingTimeInterval(0.025)))
        }
        return consumed && pasteboard.changeCount == ownedCount
    }
}

private struct PasteboardSnapshot {
    private let items: [[(NSPasteboard.PasteboardType, Data)]]
    private let byteCount: Int

    init(_ pasteboard: NSPasteboard, maxBytes: Int) throws {
        var saved: [[(NSPasteboard.PasteboardType, Data)]] = []
        var count = 0
        for item in pasteboard.pasteboardItems ?? [] {
            var representations: [(NSPasteboard.PasteboardType, Data)] = []
            for type in item.types {
                guard let data = item.data(forType: type) else { throw NativeFailure("CLIPBOARD_UNAVAILABLE", "macOS could not preserve every current clipboard representation; no clipboard content was changed.") }
                count += data.count
                guard count <= maxBytes else { throw NativeFailure("CLIPBOARD_TOO_LARGE", "The existing clipboard exceeds the configured preservation limit; no clipboard content was changed.") }
                representations.append((type, data))
            }
            saved.append(representations)
        }
        self.items = saved
        self.byteCount = count
    }

    func restoreIfOwned(_ pasteboard: NSPasteboard, expectedCount: Int? = nil) throws {
        if let expectedCount, pasteboard.changeCount != expectedCount { return }
        pasteboard.clearContents()
        if items.isEmpty { return }
        let rebuilt: [NSPasteboardItem] = items.map { types in
            let item = NSPasteboardItem()
            for (type, data) in types { item.setData(data, forType: type) }
            return item
        }
        guard pasteboard.writeObjects(rebuilt) else { throw NativeFailure("NATIVE_ERROR", "macOS could not restore the previous clipboard contents.") }
        _ = byteCount
    }
}
