import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

final class NativeCaptureSlot: @unchecked Sendable {
    private let lock = NSLock()
    private var active: UUID?

    func begin() throws -> UUID {
        lock.lock()
        defer { lock.unlock() }
        guard active == nil else { throw NativeFailure("CAPTURE_BUSY", "Another screenshot is still being captured.") }
        let generation = UUID()
        active = generation
        return generation
    }

    func finish(_ generation: UUID) {
        lock.lock()
        if active == generation { active = nil }
        lock.unlock()
    }
}

enum Capture {
    private static let slot = NativeCaptureSlot()

    static func capture(params: JSON, context: NativeContext) async throws -> JSON {
        let handle = try captureString(params, "appHandle")
        let windowId = try captureString(params, "windowId")
        guard let expectedWindowID = UInt32(windowId), expectedWindowID > 0 else {
            throw NativeFailure("INVALID_ARGUMENT", "windowId must be a positive macOS window number.")
        }
        let app = try context.applications.resolve(handle)
        guard let pid = app.pid, pid > 0, let running = app.application, !running.isTerminated,
              running.processIdentifier == pid else {
            throw NativeFailure("STALE_APP", "The selected application process is no longer running.")
        }
        guard CGPreflightScreenCaptureAccess() else {
            throw NativeFailure("PERMISSION_DENIED", "MoMo Computer Use needs Screen Recording permission in macOS System Settings.")
        }
        let before = try context.accessibility.windowRecord(id: windowId, pid: pid)
        let generation = try slot.begin()
        defer { slot.finish(generation) }
        try context.cancellation.check()

        let content: SCShareableContent
        do { content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) }
        catch { throw NativeFailure("WINDOW_UNAVAILABLE", "macOS could not inspect the selected window for capture.") }
        guard let nativeWindow = content.windows.first(where: { $0.windowID == expectedWindowID && $0.owningApplication?.processID == pid }) else {
            throw NativeFailure("WINDOW_UNAVAILABLE", "The selected window is no longer available for capture.")
        }
        try CaptureGeometry.validateIdentity(expectedId: windowId, expectedPID: pid,
            actualId: nativeWindow.windowID, actualPID: nativeWindow.owningApplication?.processID,
            expectedBounds: before.bounds, actualBounds: nativeWindow.frame)
        let filter = SCContentFilter(desktopIndependentWindow: nativeWindow)
        let configuration = SCStreamConfiguration()
        let nativeScale = CGFloat(filter.pointPixelScale)
        let scale = nativeScale.isFinite && nativeScale > 0 ? nativeScale : screenScale(for: before.bounds)
        configuration.width = max(1, Int((before.bounds.width * scale).rounded()))
        configuration.height = max(1, Int((before.bounds.height * scale).rounded()))
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        configuration.queueDepth = 3

        let image: CGImage
        do { image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) }
        catch { throw NativeFailure("NATIVE_ERROR", "macOS could not capture the selected window.") }
        try context.cancellation.check()
        guard !running.isTerminated, running.processIdentifier == pid else {
            throw NativeFailure("STALE_APP", "The selected application closed during the screenshot.")
        }
        let after = try context.accessibility.windowRecord(id: windowId, pid: pid)
        try CaptureGeometry.validate(before: before.bounds, after: after.bounds)
        guard image.width > 0, image.height > 0 else {
            throw NativeFailure("NATIVE_ERROR", "macOS returned an empty screenshot.")
        }
        guard let data = png(image) else { throw NativeFailure("NATIVE_ERROR", "macOS could not encode the screenshot as PNG.") }
        context.accessibility.recordScreenshotObservation(appHandle: handle, pid: pid, window: after)
        return [
            "mimeType": "image/png", "data": data.base64EncodedString(),
            "pixelWidth": image.width, "pixelHeight": image.height,
            "bounds": ["x": before.bounds.minX, "y": before.bounds.minY, "width": before.bounds.width, "height": before.bounds.height],
            "coordinateSpace": "window-points", "windowId": windowId,
        ]
    }

    private static func screenScale(for bounds: CGRect) -> CGFloat {
        var displayCount: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else { return 2 }
        var displays = Array(repeating: CGDirectDisplayID(), count: Int(displayCount))
        guard CGGetActiveDisplayList(displayCount, &displays, &displayCount) == .success else { return 2 }
        let screens = displays.map { id -> CaptureDisplayScale in
            let rect = CGDisplayBounds(id)
            let scale = rect.width > 0 ? CGFloat(CGDisplayPixelsWide(id)) / rect.width : 2
            return CaptureDisplayScale(id: id, bounds: rect, scale: scale)
        }
        return CaptureDisplayScale.select(windowBounds: bounds, displays: screens)?.scale ?? 2
    }

    private static func png(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }
}

enum CaptureGeometry {
    static func validateIdentity(expectedId: String, expectedPID: pid_t, actualId: UInt32,
                                 actualPID: pid_t?, expectedBounds: CGRect, actualBounds: CGRect) throws {
        guard String(actualId) == expectedId, actualPID == expectedPID,
              WindowIdentity.boundsEqual(expectedBounds, actualBounds) else {
            throw NativeFailure("WINDOW_CHANGED", "The selected window identity or geometry changed before capture. Read the window again before using coordinates.")
        }
    }

    static func validate(before: CGRect, after: CGRect) throws {
        guard WindowIdentity.boundsEqual(before, after) else {
            throw NativeFailure("WINDOW_CHANGED", "The window moved or resized during the screenshot. Capture it again before using coordinates.")
        }
    }
}

struct CaptureDisplayScale {
    let id: UInt32
    let bounds: CGRect
    let scale: CGFloat

    static func select(windowBounds: CGRect, displays: [CaptureDisplayScale]) -> CaptureDisplayScale? {
        guard !displays.isEmpty else { return nil }
        let center = CGPoint(x: windowBounds.midX, y: windowBounds.midY)
        let containing = displays.filter { $0.bounds.contains(center) }
        if let selected = containing.sorted(by: { $0.id < $1.id }).first { return selected }
        let intersecting = displays.filter { $0.bounds.intersects(windowBounds) }
        if let selected = intersecting.sorted(by: { lhs, rhs in
            let leftArea = lhs.bounds.intersection(windowBounds).width * lhs.bounds.intersection(windowBounds).height
            let rightArea = rhs.bounds.intersection(windowBounds).width * rhs.bounds.intersection(windowBounds).height
            if leftArea == rightArea { return lhs.id < rhs.id }
            return leftArea > rightArea
        }).first { return selected }
        return displays.sorted { $0.id < $1.id }.first
    }
}

private func captureString(_ params: JSON, _ key: String) throws -> String {
    guard let value = params[key] as? String, !value.isEmpty else {
        throw NativeFailure("INVALID_ARGUMENT", "\(key) must be a non-empty string.")
    }
    return value
}
