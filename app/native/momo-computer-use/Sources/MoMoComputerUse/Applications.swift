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

struct NativeInstalledApplication {
    let url: URL
    let name: String
    let bundleId: String?
    let executablePath: String

    static func read(_ url: URL) -> NativeInstalledApplication? {
        let canonical = url.resolvingSymlinksInPath().standardizedFileURL
        guard canonical.pathExtension.lowercased() == "app",
              let info = CFBundleCopyInfoDictionaryInDirectory(canonical as CFURL) as? JSON,
              let executableName = info["CFBundleExecutable"] as? String,
              !executableName.isEmpty, !executableName.contains("/"),
              let bundle = CFBundleCreate(nil, canonical as CFURL),
              let executable = CFBundleCopyAuxiliaryExecutableURL(bundle, executableName as CFString) else { return nil }
        let name = info["CFBundleDisplayName"] as? String ?? info["CFBundleName"] as? String ?? canonical.deletingPathExtension().lastPathComponent
        return NativeInstalledApplication(url: canonical, name: name, bundleId: info["CFBundleIdentifier"] as? String,
                                          executablePath: ApplicationIdentity.standardized((executable as URL).path))
    }

    func matches(_ query: String, exact: Bool = false) -> Bool {
        [name, url.deletingPathExtension().lastPathComponent, bundleId ?? "", url.path].contains { value in
            exact ? value.caseInsensitiveCompare(query) == .orderedSame : value.localizedCaseInsensitiveContains(query)
        }
    }

    func result(pid: pid_t?) -> JSON {
        var result: JSON = ["id": bundleId ?? url.path, "identity": url.path, "displayName": name, "isRunning": pid != nil]
        if let pid { result["pid"] = Int(pid) }
        return result
    }
}

enum NativeApplicationDiscovery {
    static func query(_ raw: Any?) throws -> String {
        if raw is NSNull { return "" }
        guard let value = raw as? String,
              value.isEmpty || !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeFailure("INVALID_ARGUMENT", "The application query must be a string or null and cannot contain only whitespace.")
        }
        return value
    }

    static func installed(query: String, exact: Bool = false, maximum: Int, roots: [URL]? = nil,
                          cancellation: Cancellation) throws -> [NativeInstalledApplication] {
        try cancellation.check()
        if query.hasPrefix("/") { return NativeInstalledApplication.read(URL(fileURLWithPath: query)).map { [$0] } ?? [] }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let directories = roots ?? [URL(fileURLWithPath: "/Applications"), URL(fileURLWithPath: "/System/Applications"), home.appendingPathComponent("Applications")]
        let listAll = !exact && query.isEmpty
        var matches: [String: NativeInstalledApplication] = [:]
        for directory in directories {
            guard let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isDirectoryKey],
                                                                   options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { continue }
            for case let url as URL in enumerator {
                try cancellation.check()
                guard url.pathExtension.lowercased() == "app" else { continue }
                enumerator.skipDescendants()
                guard let app = NativeInstalledApplication.read(url), listAll || app.matches(query, exact: exact) else { continue }
                matches[app.url.path] = app
                if !listAll && matches.count > maximum {
                    throw NativeFailure("AMBIGUOUS_APP", "Too many applications match. Use a more specific name, bundle identifier, or path.")
                }
            }
        }
        if matches.isEmpty, exact, roots == nil, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: query),
           let app = NativeInstalledApplication.read(url), app.matches(query, exact: true) { matches[app.url.path] = app }
        return matches.values.sorted { $0.url.path < $1.url.path }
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

    func dispatch(_ method: String, params: JSON, context: NativeContext) async throws -> Any? {
        try context.cancellation.check()
        switch method {
        case "listApps": return try listApps()
        case "findApps": return try findApps(params, context: context)
        case "getApp": return try getApp(params, context: context)
        case "launchApp": return try await launchApp(params, context: context)
        case "activate": return try activate(params, context: context)
        default: throw NativeFailure("UNSUPPORTED", "Unsupported application operation: \(method).")
        }
    }

    private func listApps() throws -> [JSON] {
        NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular && !$0.isTerminated }
            .sorted { ($0.localizedName ?? "").localizedStandardCompare($1.localizedName ?? "") == .orderedAscending }
            .map { app in
                var result: JSON = ["pid": Int(app.processIdentifier), "name": app.localizedName ?? app.bundleIdentifier ?? "Application",
                                    "isRunning": true, "identity": app.bundleURL.map { ApplicationIdentity.standardized($0.path) } as Any? ?? NSNull()]
                if let bundleId = app.bundleIdentifier { result["bundleId"] = bundleId }
                return result
            }
    }

    private func findApps(_ params: JSON, context: NativeContext) throws -> [JSON] {
        let query = try NativeApplicationDiscovery.query(params["query"])
        let maximum = min(max(1, (params["maxAppMatches"] ?? context.limits["maxAppMatches"]) as? Int ?? 20), 1000)
        let installed = try NativeApplicationDiscovery.installed(query: query, maximum: maximum, cancellation: context.cancellation)
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
        return installed.map { installed in
            let runningApp = running.first { app in
                guard let path = app.executableURL?.path else { return false }
                return ApplicationIdentity.standardized(path) == installed.executablePath
            }
            return installed.result(pid: runningApp?.processIdentifier)
        }
    }

    private func getApp(_ params: JSON, context: NativeContext) throws -> JSON {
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
            return try record(app: app)
        }
        guard Int32(selector) == nil,
              let installed = try NativeApplicationDiscovery.installed(query: selector, exact: true, maximum: 1, cancellation: context.cancellation).first else {
            throw NativeFailure("APP_UNAVAILABLE", "The selected application bundle is not installed at that path.")
        }
        let byPath = running.filter { $0.executableURL.map { ApplicationIdentity.standardized($0.path) == installed.executablePath } == true }
        guard byPath.count < 2 else { throw NativeFailure("AMBIGUOUS_APP", "More than one instance matches this installation. Select a PID from listApps.") }
        if let app = byPath.first { return try record(app: app) }
        let grant = try ApplicationIdentity.grant(bundleId: installed.bundleId, path: installed.executablePath, name: installed.name)
        lock.lock(); defer { lock.unlock() }
        let previous = records.values.filter { $0.pid == nil && launches[$0.handle]?.url == installed.url }
        if let same = previous.first(where: { $0.bundleId == installed.bundleId && $0.path == installed.executablePath && $0.name == installed.name }) {
            return same.result(authorization: grant)
        }
        for old in previous { records.removeValue(forKey: old.handle); launches.removeValue(forKey: old.handle) }
        let handle = UUID().uuidString.lowercased()
        let record = NativeAppRecord(handle: handle, pid: nil, name: installed.name, bundleId: installed.bundleId, path: installed.executablePath, application: nil)
        records[handle] = record; launches[handle] = (installed.url, installed.bundleId, installed.name)
        return record.result(authorization: grant)
    }

    private func record(app: NSRunningApplication, pendingHandle: String? = nil) throws -> JSON {
        let path = app.executableURL?.path
        let name = app.localizedName ?? app.bundleIdentifier ?? path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "Application"
        let grant = try ApplicationIdentity.grant(bundleId: app.bundleIdentifier, path: path, name: name)
        lock.lock()
        let existing = records.values.first { old in
            old.application.map { sameInstance($0, app) } == true && !app.isTerminated
        }
        lock.unlock()
        if let existing {
            if let pendingHandle, pendingHandle != existing.handle { throw NativeFailure("STALE_APP", "This process was already selected through another handle. Select the running process again.") }
            return existing.result(authorization: grant)
        }
        let handle = pendingHandle ?? UUID().uuidString.lowercased()
        let record = NativeAppRecord(handle: handle, pid: app.processIdentifier, name: name, bundleId: app.bundleIdentifier, path: path, application: app)
        lock.lock(); records[handle] = record; launches.removeValue(forKey: handle); lock.unlock()
        return record.result(authorization: grant)
    }

    private func launchApp(_ params: JSON, context: NativeContext) async throws -> JSON {
        guard let handle = params["appHandle"] as? String else { throw NativeFailure("INVALID_ARGUMENT", "An application handle is required.") }
        let (old, target) = selected(handle)
        guard let record = old else { throw NativeFailure("STALE_APP", "The application selection expired. Select it again.") }
        let alreadyRunning = record.pid != nil
        let url = alreadyRunning ? try resolve(handle).application?.bundleURL : target?.url
        guard let url, let installed = NativeInstalledApplication.read(url), installed.bundleId == record.bundleId,
              installed.executablePath == record.path.map(ApplicationIdentity.standardized) else {
            if !alreadyRunning { forget(handle) }
            throw NativeFailure("STALE_APP", "The selected application changed. Select it again before launching.")
        }
        var completed = false
        defer { if !alreadyRunning && !completed { forget(handle) } }
        if !alreadyRunning {
            let matches = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && $0.executableURL.map { ApplicationIdentity.standardized($0.path) == installed.executablePath } == true }
            guard matches.count < 2 else { throw NativeFailure("AMBIGUOUS_APP", "Multiple running copies now match. Select a PID from listApps.") }
            if let app = matches.first {
                guard app.bundleIdentifier == record.bundleId else { throw NativeFailure("STALE_APP", "The running process no longer matches the selected application.") }
                let result = try self.record(app: app, pendingHandle: handle); completed = true; return result
            }
        }
        let launched = try await open(installed, newInstance: alreadyRunning, context: context)
        try context.cancellation.check()
        guard let fresh = NativeInstalledApplication.read(installed.url), fresh.bundleId == installed.bundleId,
              fresh.executablePath == installed.executablePath, let actualPath = launched.executableURL?.path,
              ApplicationIdentity.standardized(actualPath) == installed.executablePath, launched.bundleIdentifier == record.bundleId else {
            throw NativeFailure("STALE_APP", "The launched process does not match the selected application. Select it again.")
        }
        if alreadyRunning {
            _ = try resolve(handle)
            return ["dispatched": true]
        }
        let (pending, selection) = selected(handle)
        guard pending?.pid == nil, pending?.path == record.path, pending?.bundleId == record.bundleId, selection?.url == installed.url else {
            throw NativeFailure("STALE_APP", "The application selection changed during launch. Select it again.")
        }
        guard !NSWorkspace.shared.runningApplications.contains(where: {
            !$0.isTerminated && $0.processIdentifier != launched.processIdentifier
                && $0.executableURL.map { ApplicationIdentity.standardized($0.path) == installed.executablePath } == true
        }) else { throw NativeFailure("AMBIGUOUS_APP", "Multiple copies started during launch. Select a PID from listApps.") }
        let result = try self.record(app: launched, pendingHandle: handle)
        completed = true
        return result
    }

    private func forget(_ handle: String) {
        lock.lock(); records.removeValue(forKey: handle); launches.removeValue(forKey: handle); lock.unlock()
    }

    private func selected(_ handle: String) -> (NativeAppRecord?, (url: URL, bundleId: String?, name: String)?) {
        lock.lock(); defer { lock.unlock() }
        return (records[handle], launches[handle])
    }

    private func open(_ app: NativeInstalledApplication, newInstance: Bool, context: NativeContext) async throws -> NSRunningApplication {
        try context.cancellation.check()
        let launched: NSRunningApplication = try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.main.async {
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.activates = false
                configuration.addsToRecentItems = false
                configuration.allowsRunningApplicationSubstitution = false
                configuration.createsNewApplicationInstance = newInstance
                NSWorkspace.shared.openApplication(at: app.url, configuration: configuration) { application, error in
                    if let application { continuation.resume(returning: application) }
                    else { continuation.resume(throwing: NativeFailure("APP_UNAVAILABLE", "Could not launch the selected application: \(error?.localizedDescription ?? "macOS returned no running process")")) }
                }
            }
        }
        while !launched.isFinishedLaunching {
            try context.cancellation.check()
            guard !launched.isTerminated else { throw NativeFailure("APP_UNAVAILABLE", "The application exited during launch.") }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        try context.cancellation.check()
        guard !launched.isTerminated else { throw NativeFailure("APP_UNAVAILABLE", "The application exited during launch.") }
        return launched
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
