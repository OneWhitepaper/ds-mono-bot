import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum Permissions {
    static func dispatch(_ method: String, params: JSON, context: NativeContext) throws -> Any? {
        try context.cancellation.check()
        switch method {
        case "getCapabilities": return capabilities()
        case "permissionStatus": return try status()
        case "requestPermission":
            let permission = try permissionName(params)
            try openSettings(permission)
            let message = (params["instruction"] as? String ?? "Grant the requested access to {application} in System Settings.")
                .replacingOccurrences(of: "{application}", with: "MoMo Computer Use")
            showGuide(permission: permission, message: message)
            return try status()
        case "openPermissionSettings":
            try openSettings(permissionName(params))
            return ["opened": true]
        case "applicationIcons": return applicationIcons(params)
        default: throw NativeFailure("UNSUPPORTED", "Unsupported permission operation: \(method).")
        }
    }

    private static func capabilities() -> JSON {
        ["permissions": ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()], "sessionLocked": NSNull()]
    }

    private static func status() throws -> JSON {
        let helperPath = Bundle.main.bundleURL.path
        let helperName = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "MoMo Computer Use"
        let parentPID = getppid()
        let parentApp = NSRunningApplication(processIdentifier: parentPID)
        var parent: JSON = ["pid": Int(parentPID)]
        if let path = parentApp?.bundleURL?.path { parent["path"] = path }
        if let name = parentApp?.localizedName { parent["name"] = name }
        var state: JSON = [
            "platform": "darwin",
            "accessibility": AXIsProcessTrusted(),
            "screenRecording": CGPreflightScreenCaptureAccess(),
            "helper": ["pid": Int(getpid()), "path": helperPath, "name": helperName],
            "parent": parent,
        ]
        // Launch Services starts this independent bundle, so the privacy owner
        // is the helper itself; the parent process is diagnostic information.
        var launch: JSON = ["name": helperName, "path": helperPath]
        if let icon = pngIcon(path: helperPath) { launch["icon"] = icon }
        state["launchApplication"] = launch
        return state
    }

    private static func permissionName(_ params: JSON) throws -> String {
        guard let value = params["permission"] as? String, ["accessibility", "screenRecording"].contains(value) else {
            throw NativeFailure("INVALID_ARGUMENT", "Permission must be accessibility or screenRecording.")
        }
        return value
    }

    static func openSettings(_ permission: String) throws {
        let pane = permission == "accessibility" ? "Privacy_Accessibility" : "Privacy_ScreenCapture"
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else {
            throw NativeFailure("SETTINGS_UNAVAILABLE", "The macOS privacy settings address is invalid.")
        }
        var error: NSError?
        let opened = NSWorkspace.shared.open(url)
        guard opened else {
            error = NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError)
            throw NativeFailure("SETTINGS_UNAVAILABLE", "macOS could not open the selected privacy pane. Open System Settings → Privacy & Security and choose \(permission == "accessibility" ? "Accessibility" : "Screen & System Audio Recording"). \(error?.localizedDescription ?? "")")
        }
    }

    private static func showGuide(permission: String, message: String) {
        runOnMain {
            PermissionGuide.show(permission: permission, message: message)
        }
    }

    private static func applicationIcons(_ params: JSON) -> JSON {
        guard let paths = params["paths"] as? [String] else { return [:] }
        var icons: JSON = [:]
        for path in paths.prefix(100) {
            guard path.hasPrefix("/"), FileManager.default.fileExists(atPath: path), let data = pngIcon(path: path) else { continue }
            icons[path] = data
        }
        return icons
    }

    private static func pngIcon(path: String) -> String? {
        var icon: String?
        runOnMain { icon = pngIcon(image: NSWorkspace.shared.icon(forFile: path)) }
        return icon
    }

    static func pngIcon(image: NSImage) -> String? {
        // DSH's public ApplicationIcon accepts a PNG data URL of at most 65,536
        // characters. Rasterize explicitly so Retina/source dimensions cannot
        // inflate a permission-status response beyond that contract.
        let side = 64
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: side * 4, bitsPerPixel: 32),
            let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = graphics
        image.draw(in: NSRect(x: 0, y: 0, width: side, height: side), from: .zero,
            operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        let value = "data:image/png;base64," + png.base64EncodedString()
        return value.count <= 65_536 ? value : nil
    }

    private static func runOnMain(_ action: @escaping () -> Void) {
        if Thread.isMainThread { action() } else { DispatchQueue.main.sync(execute: action) }
    }
}

private final class PermissionGuide: NSObject, NSWindowDelegate {
    private static var current: PermissionGuide?
    private let window: NSPanel
    private let permission: String

    private init(permission: String, message: String) {
        self.permission = permission
        self.window = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 440, height: 210),
                              styleMask: [.titled, .closable, .utilityWindow], backing: .buffered, defer: false)
        super.init()
        let name = permission == "accessibility" ? "Accessibility" : "Screen Recording"
        window.title = "MoMo Computer Use · \(name)"
        window.isReleasedWhenClosed = false
        window.level = .floating
        window.delegate = self
        window.contentView = content(message: message, name: name)
    }

    static func show(permission: String, message: String) {
        current?.window.close()
        let guide = PermissionGuide(permission: permission, message: message)
        current = guide
        guide.window.center()
        guide.window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func content(message: String, name: String) -> NSView {
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 440, height: 210))
        let icon = NSImageView(frame: NSRect(x: 24, y: 150, width: 40, height: 40))
        icon.image = NSWorkspace.shared.icon(forFile: Bundle.main.bundleURL.path)
        icon.imageScaling = .scaleProportionallyUpOrDown
        view.addSubview(icon)

        let title = NSTextField(labelWithString: "Allow MoMo Computer Use")
        title.font = .boldSystemFont(ofSize: 17)
        title.frame = NSRect(x: 76, y: 159, width: 330, height: 25)
        view.addSubview(title)
        let explanation = NSTextField(wrappingLabelWithString: message.isEmpty ? "In System Settings, enable MoMo Computer Use under \(name)." : message)
        explanation.frame = NSRect(x: 24, y: 61, width: 392, height: 82)
        view.addSubview(explanation)

        let open = NSButton(title: "Open System Settings", target: self, action: #selector(openSettingsAgain))
        open.bezelStyle = .rounded
        open.keyEquivalent = "\r"
        open.frame = NSRect(x: 250, y: 18, width: 166, height: 32)
        view.addSubview(open)
        let close = NSButton(title: "Close", target: self, action: #selector(closeGuide))
        close.bezelStyle = .rounded
        close.frame = NSRect(x: 166, y: 18, width: 76, height: 32)
        view.addSubview(close)
        return view
    }

    @objc private func openSettingsAgain() { try? Permissions.openSettings(permission) }
    @objc private func closeGuide() { window.close() }
    func windowWillClose(_ notification: Notification) { if Self.current === self { Self.current = nil } }
}
