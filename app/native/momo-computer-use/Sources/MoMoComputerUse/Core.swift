import AppKit
import ApplicationServices
import Foundation

typealias JSON = [String: Any]

struct NativeFailure: Error, LocalizedError {
    let code: String
    let message: String

    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    var errorDescription: String? { message }
}

final class Cancellation: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false

    func cancel() {
        lock.lock()
        cancelled = true
        lock.unlock()
    }

    func check() throws {
        lock.lock()
        let value = cancelled
        lock.unlock()
        if value { throw NativeFailure("CANCELLED", "The operation was cancelled.") }
    }
}

struct NativeAppRecord {
    let handle: String
    let pid: pid_t?
    let name: String
    let bundleId: String?
    let path: String?
    let application: NSRunningApplication?
}

struct NativeWindow {
    let id: String
    let bounds: CGRect
    let json: JSON
}

final class NativeContext {
    let applications: NativeApplications
    let accessibility: Accessibility
    let inputs: NativeInputs
    let cancellation: Cancellation
    let limits: JSON

    init(applications: NativeApplications, accessibility: Accessibility, inputs: NativeInputs,
         cancellation: Cancellation = Cancellation(), limits: JSON) {
        self.applications = applications
        self.accessibility = accessibility
        self.inputs = inputs
        self.cancellation = cancellation
        self.limits = limits
    }
}

enum NativeOperation {
    static func dispatch(_ method: String, params: JSON, context: NativeContext) async throws -> Any? {
        try context.cancellation.check()
        switch method {
        case "getCapabilities", "permissionStatus", "requestPermission", "openPermissionSettings", "applicationIcons":
            return try Permissions.dispatch(method, params: params, context: context)
        case "listApps", "findApps", "getApp", "launchApp", "activate":
            return try await context.applications.dispatch(method, params: params, context: context)
        case "listWindows", "getState", "listActions", "getActionSchema", "invoke", "performAction", "setValue", "selectText", "show", "screenshot":
            if method == "screenshot" { return try await context.accessibility.capture(params: params, context: context) }
            return try context.accessibility.dispatch(method, params: params, context: context)
        case "getHeldInputs":
            return context.inputs.heldInputs()
        case "releaseHeldInputs":
            return context.inputs.releaseHeldInputs(context: context)
        case "takeWindowActivity":
            return []
        case "clearWindowActivity":
            return [:]
        case "typeText", "paste", "pressKey", "sendKeyEvent", "toggleMouse", "mouseMove", "click", "scroll", "drag":
            return try context.inputs.dispatch(method, params: params, context: context)
        default:
            throw NativeFailure("UNSUPPORTED", "Unsupported native operation: \(method).")
        }
    }
}
