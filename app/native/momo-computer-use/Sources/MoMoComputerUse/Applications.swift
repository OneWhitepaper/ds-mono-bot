import AppKit
import CryptoKit
import Foundation

extension NativeAppRecord {
    func result(authorization: JSON) -> JSON {
        var result: JSON = ["appHandle": handle, "name": name, "running": pid != nil, "authorization": authorization]
        if let pid { result["pid"] = Int(pid) }
        if let bundleId { result["bundleId"] = bundleId }
        return result
    }
}

enum ApplicationIdentity {
    static func grant(bundleId: String?, path: String?, name: String) throws -> JSON {
        let identity: String
        var grant: JSON = ["name": name, "persistable": true]
        if let bundleId, !bundleId.isEmpty {
            identity = "macos:bundle-id:\(bundleId)"
            if let path { grant["executablePath"] = standardized(path) }
        } else if let path, !path.isEmpty {
            let canonical = standardized(path)
            identity = "macos:executable-path:\(canonical)"
            grant["executablePath"] = canonical
        } else {
            throw NativeFailure("APP_PATH_UNAVAILABLE", "macOS did not provide an application identifier or executable path.")
        }
        grant["id"] = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        return grant
    }

    static func standardized(_ path: String) -> String {
        URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }

    static func matchesSelector(_ selector: String, bundlePath: String?, executablePath: String?) -> Bool {
        guard selector.hasPrefix("/") else { return false }
        let selected = standardized(selector)
        return [bundlePath, executablePath].compactMap { $0 }.contains { standardized($0) == selected }
    }
}

final class NativeApplications {
    private let lock = NSRecursiveLock()
    private var records: [String: NativeAppRecord] = [:]
    private var launches: [String: (url: URL, bundleId: String?, name: String)] = [:]

    func resolve(_ handle: String) throws -> NativeAppRecord {
        lock.lock(); defer { lock.unlock() }
        guard let record = records[handle] else { throw NativeFailure("APP_UNAVAILABLE", "The application handle is missing or expired. Select the application again.") }
        guard let pid = record.pid, let expected = record.application else {
            throw NativeFailure("APP_UNAVAILABLE", "The application has not been launched. Obtain user consent, then launch it.")
        }
        guard let current = NSRunningApplication(processIdentifier: pid), sameInstance(expected, current), !current.isTerminated else {
            records.removeValue(forKey: handle)
            throw NativeFailure("STALE_APP", "The selected application process has exited or changed. Select it again.")
        }
        let currentPath = current.executableURL?.path
        if expected.launchDate == nil || current.launchDate == nil {
            records.removeValue(forKey: handle)
            throw NativeFailure("STALE_APP", "macOS could not verify that the selected application process is still the same instance. Select it again.")
        }
        if let expectedPath = record.path, let currentPath, ApplicationIdentity.standardized(expectedPath) != ApplicationIdentity.standardized(currentPath) {
            records.removeValue(forKey: handle)
            throw NativeFailure("STALE_APP", "The selected application executable changed. Select it again.")
        }
        return record
    }

    func dispatch(_ method: String, params: JSON, context: NativeContext) throws -> Any? {
        try context.cancellation.check()
        switch method {
        case "listApps": return try listApps()
        case "findApps": return try findApps(params, context: context)
        case "getApp": return try getApp(params)
        case "launchApp": return try launchApp(params, context: context)
        case "activate": return try activate(params, context: context)
        default: throw NativeFailure("UNSUPPORTED", "Unsupported application operation: \(method).")
        }
    }

    private func listApps() throws -> [JSON] {
        NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular && !$0.isTerminated }
            .sorted { ($0.localizedName ?? "").localizedStandardCompare($1.localizedName ?? "") == .orderedAscending }
            .map { app in
                ["pid": Int(app.processIdentifier), "name": app.localizedName ?? app.bundleIdentifier ?? "Application", "bundleId": app.bundleIdentifier ?? ""]
            }
    }

    private struct InstalledApp {
        let url: URL
        let name: String
        let bundleId: String?
        let running: NSRunningApplication?
    }

    private func findApps(_ params: JSON, context: NativeContext) throws -> [JSON] {
        guard let query = params["query"] as? String, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeFailure("INVALID_ARGUMENT", "A non-empty application query is required.")
        }
        let maximum = min(max(1, (params["maxAppMatches"] ?? context.limits["maxAppMatches"]) as? Int ?? 20), 1000)
        let input = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let urls: [URL]
        if input.hasPrefix("/") {
            let candidate = URL(fileURLWithPath: input).standardizedFileURL
            urls = candidate.pathExtension.lowercased() == "app" && FileManager.default.fileExists(atPath: candidate.path) ? [candidate] : []
        } else {
            let home = FileManager.default.homeDirectoryForCurrentUser
            let roots = [URL(fileURLWithPath: "/Applications"), URL(fileURLWithPath: "/System/Applications"), home.appendingPathComponent("Applications")]
            urls = roots.flatMap { root -> [URL] in
                guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return [] }
                return enumerator.compactMap { $0 as? URL }.filter { $0.pathExtension.lowercased() == "app" }
            }
        }
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
        var results: [JSON] = []
        var seen = Set<String>()
        for url in urls.sorted(by: { $0.path.localizedStandardCompare($1.path) == .orderedAscending }) {
            guard let bundle = Bundle(url: url),
                  let executable = bundle.executableURL,
                  let values = try? url.resourceValues(forKeys: [.isDirectoryKey]), values.isDirectory == true else { continue }
            let bundleId = bundle.bundleIdentifier
            let name = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
                ?? bundle.object(forInfoDictionaryKey: "CFBundleName") as? String
                ?? url.deletingPathExtension().lastPathComponent
            let matches = name.localizedCaseInsensitiveContains(input) || (bundleId?.localizedCaseInsensitiveContains(input) ?? false) || url.path.localizedCaseInsensitiveContains(input)
            guard matches else { continue }
            let canonical = ApplicationIdentity.standardized(executable.path)
            let bundlePath = ApplicationIdentity.standardized(url.path)
            guard seen.insert(bundlePath).inserted else { continue }
            let runningApp = running.first { app in
                guard let path = app.executableURL?.path else { return false }
                return ApplicationIdentity.standardized(path) == canonical
            }
            var result: JSON = ["id": bundlePath, "displayName": name, "path": bundlePath, "executablePath": canonical, "isRunning": runningApp != nil]
            if let runningApp { result["pid"] = Int(runningApp.processIdentifier) }
            results.append(result)
            if results.count >= maximum { break }
        }
        return results
    }

    private func getApp(_ params: JSON) throws -> JSON {
        guard let selector = params["selector"] as? String, !selector.isEmpty else { throw NativeFailure("INVALID_ARGUMENT", "An application selector is required.") }
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
        let candidates: [NSRunningApplication]
        if let pid = Int32(selector) {
            candidates = running.filter { $0.processIdentifier == pid }
        } else if selector.hasPrefix("/") {
            candidates = running.filter { app in
                ApplicationIdentity.matchesSelector(selector, bundlePath: app.bundleURL?.path, executablePath: app.executableURL?.path)
            }
        } else {
            candidates = running.filter { $0.bundleIdentifier == selector || ($0.localizedName?.localizedCaseInsensitiveCompare(selector) == .orderedSame) }
        }
        guard candidates.count < 2 else { throw NativeFailure("AMBIGUOUS_APP", "More than one running process matches. Select a PID from listApps.") }
        if let app = candidates.first {
            return try record(app: app, pending: false)
        }
        guard selector.hasPrefix("/") else { throw NativeFailure("APP_UNAVAILABLE", "No running application matches. Use findApps to select an installed application before launching it.") }
        let url = URL(fileURLWithPath: selector).standardizedFileURL
        guard url.pathExtension.lowercased() == "app", FileManager.default.fileExists(atPath: url.path), let bundle = Bundle(url: url) else {
            throw NativeFailure("APP_UNAVAILABLE", "The selected application bundle is not installed at that path.")
        }
        let bundleId = bundle.bundleIdentifier
        let name = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? bundle.object(forInfoDictionaryKey: "CFBundleName") as? String ?? url.deletingPathExtension().lastPathComponent
        let executable = bundle.executableURL?.path
        let grant = try ApplicationIdentity.grant(bundleId: bundleId, path: executable, name: name)
        let handle = UUID().uuidString.lowercased()
        let record = NativeAppRecord(handle: handle, pid: nil, name: name, bundleId: bundleId, path: executable, application: nil)
        lock.lock(); records[handle] = record; launches[handle] = (url, bundleId, name); lock.unlock()
        return record.result(authorization: grant)
    }

    private func record(app: NSRunningApplication, pending: Bool) throws -> JSON {
        guard let path = app.executableURL?.path else { throw NativeFailure("APP_PATH_UNAVAILABLE", "macOS did not provide the application's executable path.") }
        let name = app.localizedName ?? app.bundleIdentifier ?? URL(fileURLWithPath: path).lastPathComponent
        let grant = try ApplicationIdentity.grant(bundleId: app.bundleIdentifier, path: path, name: name)
        lock.lock()
        let existing = records.values.first { old in
            old.application.map { sameInstance($0, app) } == true && !app.isTerminated
        }
        lock.unlock()
        if let existing { return existing.result(authorization: grant) }
        let handle = UUID().uuidString.lowercased()
        let record = NativeAppRecord(handle: handle, pid: app.processIdentifier, name: name, bundleId: app.bundleIdentifier, path: path, application: app)
        lock.lock(); records[handle] = record; if pending { launches[handle] = (app.bundleURL ?? URL(fileURLWithPath: path).deletingLastPathComponent(), app.bundleIdentifier, name) }; lock.unlock()
        return record.result(authorization: grant)
    }

    private func launchApp(_ params: JSON, context: NativeContext) throws -> JSON {
        guard let handle = params["appHandle"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "An application handle is required.") }
        lock.lock(); let old = records[handle]; let target = launches[handle]; lock.unlock()
        guard let record = old, record.pid == nil, let target else { throw NativeFailure("STALE_APP", "This application is not waiting for launch or consent. Select it again.") }
        // A launch handle is single-use, even if launch or its identity check fails.
        lock.lock(); records.removeValue(forKey: handle); launches.removeValue(forKey: handle); lock.unlock()
        guard let bundle = Bundle(url: target.url), let executable = bundle.executableURL?.path,
              bundle.bundleIdentifier == record.bundleId, executable == record.path else {
            throw NativeFailure("APP_UNAVAILABLE", "The selected application changed after it was selected. Select it again before launching.")
        }
        let matching = NSWorkspace.shared.runningApplications.filter { app in
            !app.isTerminated && app.executableURL.map { ApplicationIdentity.standardized($0.path) == ApplicationIdentity.standardized(executable) } == true
        }
        guard matching.count < 2 else { throw NativeFailure("AMBIGUOUS_APP", "Multiple running copies now match the selected application. Select a PID from listApps.") }
        if let app = matching.first { return try self.record(app: app, pending: false) }
        // Launch options deliberately omit activation: selecting an app does not steal focus.
        let launched: NSRunningApplication
        do { launched = try NSWorkspace.shared.launchApplication(at: target.url, options: [.withoutActivation], configuration: [:]) }
        catch { throw NativeFailure("APP_UNAVAILABLE", "Could not launch the selected application: \(error.localizedDescription)") }
        try context.cancellation.check()
        guard let actualPath = launched.executableURL?.path,
              ApplicationIdentity.standardized(actualPath) == ApplicationIdentity.standardized(executable),
              launched.bundleIdentifier == record.bundleId else {
            throw NativeFailure("STALE_APP", "The launched process does not match the selected application. Select it again.")
        }
        let resolved = try self.record(app: launched, pending: false)
        return resolved
    }

    private func activate(_ params: JSON, context: NativeContext) throws -> JSON {
        guard let handle = params["appHandle"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "An application handle is required.") }
        let record = try resolve(handle)
        guard let app = record.application else { throw NativeFailure("APP_UNAVAILABLE", "The selected application is not running.") }
        try context.cancellation.check()
        let before = NSWorkspace.shared.frontmostApplication
        let dispatched = app.activate(options: [.activateIgnoringOtherApps])
        let after = NSWorkspace.shared.frontmostApplication
        let changed: Any = {
            guard let before, let after else { return NSNull() }
            return before.processIdentifier != after.processIdentifier
        }()
        return ["dispatched": dispatched, "foregroundChanged": changed]
    }

    private func sameInstance(_ expected: NSRunningApplication, _ current: NSRunningApplication) -> Bool {
        expected.processIdentifier == current.processIdentifier
            && expected.launchDate == current.launchDate
            && expected.bundleIdentifier == current.bundleIdentifier
            && expected.executableURL?.path == current.executableURL?.path
    }
}
