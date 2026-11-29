import AppKit
import CryptoKit
import Darwin
import Foundation

struct NativeServerOptions {
    let socketPath: String
    let runtimeKey: String

    static func parse(_ arguments: [String], executablePath: String) throws -> NativeServerOptions {
        guard arguments.count == 5, arguments[0] == "--momo-serve", arguments[1] == "--momo-socket",
              arguments[3] == "--momo-runtime-key" else {
            throw NativeFailure("INVALID_ARGUMENT", "Expected --momo-serve --momo-socket <path> --momo-runtime-key <sha256>.")
        }
        let socketPath = arguments[2]
        let runtimeKey = arguments[4]
        let expectedRoot = "/tmp/momo-cua-\(getuid())"
        guard runtimeKey.count == 64, runtimeKey.allSatisfy({ "0123456789abcdef".contains($0) }),
              socketPath == "\(expectedRoot)/\(getuid()).\(runtimeKey).sock", socketPath.utf8.count < 104 else {
            throw NativeFailure("INVALID_ARGUMENT", "MoMo Computer Use requires its private socket path and an executable SHA-256 identity.")
        }
        let actual = SHA256.hash(data: try Data(contentsOf: URL(fileURLWithPath: executablePath)))
            .map { String(format: "%02x", $0) }.joined()
        guard actual == runtimeKey else { throw NativeFailure("RUNTIME_MISMATCH", "The MoMo Computer Use runtime identity does not match this executable.") }
        return NativeServerOptions(socketPath: socketPath, runtimeKey: runtimeKey)
    }
}

enum NativeFrame {
    static let protocolVersion = 1
    static let handshakeBytes = 16_384

    static func hello(_ frame: JSON, runtimeKey: String) throws -> JSON {
        guard Set(frame.keys) == Set(["type", "protocol", "runtimeKey", "limits"]),
              frame["type"] as? String == "hello", let version = frame["protocol"] as? NSNumber,
              CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == Double(protocolVersion),
              frame["runtimeKey"] as? String == runtimeKey, let limits = frame["limits"] as? JSON else {
            throw NativeFailure("INVALID_REQUEST", "The MoMo Computer Use handshake or runtime identity is invalid.")
        }
        var bounded: JSON = [:]
        let allowed: [String: ClosedRange<Int>] = [
            "maxRequestBytes": 1024...Int.max, "maxResponseBytes": 1024...Int.max,
            "timeoutMs": 1...2_147_483_647, "axTimeoutMs": 1...2_147_483_647,
            "screenshotTimeoutMs": 1...2_147_483_647, "maxClickHoldMs": 0...2_147_483_647,
            "graceMs": 1...2_147_483_647, "maxAppMatches": 1...1000,
            "maxClipboardBytes": 1024...Int.max, "pasteReadTimeoutMs": 1...2_147_483_647,
            "dragDurationMs": 1...5000, "dragSteps": 1...240,
            "maxElements": 1...10000, "maxDepth": 1...100,
        ]
        for (name, value) in limits {
            if name == "textEventIntervalMs" {
                guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                      number.doubleValue.isFinite, (0...1000).contains(number.doubleValue) else {
                    throw NativeFailure("INVALID_ARGUMENT", "The text event interval is invalid.")
                }
                bounded[name] = number.doubleValue
            } else {
                guard let range = allowed[name], let number = value as? NSNumber,
                      CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue == Double(number.intValue),
                      range.contains(number.intValue) else {
                    throw NativeFailure("INVALID_ARGUMENT", "The MoMo Computer Use connection limit \(name) is invalid.")
                }
                bounded[name] = number.intValue
            }
        }
        return bounded
    }

    static func request(_ frame: JSON) throws -> (id: String, method: String, params: JSON) {
        guard Set(frame.keys) == Set(["id", "method", "params"]), let id = frame["id"] as? String,
              !id.isEmpty, id.utf8.count <= 512, let method = frame["method"] as? String,
              !method.isEmpty, let params = frame["params"] as? JSON else {
            throw NativeFailure("INVALID_REQUEST", "The request must contain only a string id, method and params object.")
        }
        return (id, method, params)
    }
}

final class NativeServer: @unchecked Sendable {
    private let options: NativeServerOptions
    private let instanceId = UUID().uuidString.lowercased()
    private var descriptor: Int32 = -1
    private var lockDescriptor: Int32 = -1
    private let lock = NSLock()
    private var clients: [UUID: NativeClient] = [:]
    private var stopping = false

    init(options: NativeServerOptions) { self.options = options }

    func start() throws {
        let root = URL(fileURLWithPath: options.socketPath).deletingLastPathComponent().path
        var info = stat()
        guard lstat(root, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid(),
              (info.st_mode & 0o077) == 0 else {
            throw NativeFailure("SOCKET_UNSAFE", "The MoMo Computer Use socket directory must be private and owned by the current user.")
        }
        lockDescriptor = Darwin.open(options.socketPath + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lockDescriptor >= 0, flock(lockDescriptor, LOCK_EX | LOCK_NB) == 0 else {
            throw NativeFailure("SERVICE_RUNNING", "This MoMo Computer Use executable already has a running service.")
        }
        guard fstat(lockDescriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == getuid(),
              (info.st_mode & 0o077) == 0 else { throw NativeFailure("SOCKET_UNSAFE", "The service lock is not a private file owned by the current user.") }
        if lstat(options.socketPath, &info) == 0 {
            guard (info.st_mode & S_IFMT) == S_IFSOCK, info.st_uid == getuid() else { throw NativeFailure("SOCKET_UNSAFE", "Another object occupies the helper socket path.") }
            guard unlink(options.socketPath) == 0 else { throw NativeFailure("SOCKET_UNAVAILABLE", "Could not remove the old helper socket.") }
        } else if errno != ENOENT { throw NativeFailure("SOCKET_UNAVAILABLE", "Could not inspect the helper socket path.") }
        descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw NativeFailure("SOCKET_UNAVAILABLE", "Could not create the helper socket.") }
        var noSignal: Int32 = 1
        _ = setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal)))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { bytes in
            bytes.initializeMemory(as: UInt8.self, repeating: 0)
            options.socketPath.utf8CString.withUnsafeBytes { bytes.copyBytes(from: $0) }
        }
        let result = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard result == 0, chmod(options.socketPath, 0o600) == 0, listen(descriptor, 16) == 0 else {
            throw NativeFailure("SOCKET_UNAVAILABLE", "Could not listen on the private helper socket.")
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in self?.acceptClients() }
    }

    func stop() {
        lock.lock()
        if stopping { lock.unlock(); return }
        stopping = true
        let open = Array(clients.values)
        clients.removeAll()
        let listener = descriptor
        descriptor = -1
        lock.unlock()
        if listener >= 0 { shutdown(listener, SHUT_RDWR); Darwin.close(listener) }
        for client in open { client.close() }
        for client in open { client.waitForCleanup() }
        _ = unlink(options.socketPath)
        if lockDescriptor >= 0 { flock(lockDescriptor, LOCK_UN); Darwin.close(lockDescriptor); lockDescriptor = -1 }
    }

    private func acceptClients() {
        while true {
            lock.lock(); let listener = descriptor; let stopped = stopping; lock.unlock()
            if stopped || listener < 0 { return }
            let socket = accept(listener, nil, nil)
            if socket < 0 { if errno == EINTR { continue }; return }
            var uid: uid_t = 0
            var gid: gid_t = 0
            guard getpeereid(socket, &uid, &gid) == 0, uid == getuid() else { Darwin.close(socket); continue }
            let id = UUID()
            let client = NativeClient(descriptor: socket, options: options, instanceId: instanceId) { [weak self] in
                guard let self else { return }
                self.lock.lock(); self.clients.removeValue(forKey: id); self.lock.unlock()
            }
            lock.lock()
            if stopping { lock.unlock(); Darwin.close(socket); return }
            clients[id] = client
            lock.unlock()
            DispatchQueue.global(qos: .userInitiated).async { client.run() }
        }
    }
}

private final class NativeClient: @unchecked Sendable {
    private let descriptor: Int32
    private let options: NativeServerOptions
    private let instanceId: String
    private let onClose: () -> Void
    private let state = NSLock()
    private let writer = NSLock()
    private let cleanup = DispatchGroup()
    private var closed = false
    private var buffered = Data()
    private var active: (id: String, cancellation: Cancellation)?
    private var base: NativeContext?

    init(descriptor: Int32, options: NativeServerOptions, instanceId: String, onClose: @escaping () -> Void) {
        self.descriptor = descriptor
        self.options = options
        self.instanceId = instanceId
        self.onClose = onClose
        var noSignal: Int32 = 1
        _ = setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal)))
        var writeTimeout = timeval(tv_sec: 10, tv_usec: 0)
        _ = setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &writeTimeout, socklen_t(MemoryLayout.size(ofValue: writeTimeout)))
    }

    func run() {
        defer { close() }
        do {
            var timeout = timeval(tv_sec: 10, tv_usec: 0)
            _ = setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
            try NativeHostAuthorization.check(socket: descriptor)
            guard let hello = try readFrame(maxBytes: NativeFrame.handshakeBytes) else { return }
            let limits = try NativeFrame.hello(hello, runtimeKey: options.runtimeKey)
            let context = NativeContext(applications: NativeApplications(), accessibility: Accessibility(), inputs: NativeInputs(), limits: limits)
            state.lock(); base = context; let disconnected = closed; state.unlock()
            if disconnected { return }
            try write(["type": "ready", "protocol": NativeFrame.protocolVersion, "runtimeKey": options.runtimeKey,
                       "pid": Int(getpid()), "instanceId": instanceId], maxBytes: NativeFrame.handshakeBytes)
            timeout = timeval(tv_sec: 0, tv_usec: 0)
            _ = setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
            while let frame = try readFrame(maxBytes: limits["maxRequestBytes"] as? Int ?? 1_048_576) {
                if frame["type"] as? String == "cancel" {
                    guard Set(frame.keys) == Set(["type", "id"]), let id = frame["id"] as? String else {
                        try writeError(id: nil, NativeFailure("INVALID_REQUEST", "A cancel frame requires only its type and request id.")); continue
                    }
                    state.lock(); let cancellation = active?.id == id ? active?.cancellation : nil; state.unlock()
                    cancellation?.cancel()
                    continue
                }
                let request: (id: String, method: String, params: JSON)
                do { request = try NativeFrame.request(frame) }
                catch { try writeError(id: nil, error); continue }
                state.lock()
                if active != nil { state.unlock(); try writeError(id: request.id, NativeFailure("INPUT_BUSY", "This connection already has a native operation in progress.")); continue }
                let cancellation = Cancellation()
                active = (request.id, cancellation)
                state.unlock()
                let operation = NativeContext(applications: context.applications, accessibility: context.accessibility,
                                              inputs: context.inputs, cancellation: cancellation, limits: limits)
                Task.detached { [self] in
                    let reply: JSON
                    do {
                        let result = try await NativeOperation.dispatch(request.method, params: request.params, context: operation)
                        try operation.cancellation.check()
                        reply = ["id": request.id, "result": result ?? NSNull()]
                    } catch {
                        _ = operation.inputs.releaseHeldInputs(context: operation)
                        let failure = error as? NativeFailure ?? NativeFailure("NATIVE_ERROR", error.localizedDescription)
                        reply = ["id": request.id, "error": ["code": failure.code, "message": failure.message]]
                    }
                    let disconnected = finishOperation()
                    if disconnected { _ = operation.inputs.releaseHeldInputs(context: operation) }
                    else {
                        do { try write(reply, maxBytes: limits["maxResponseBytes"] as? Int ?? 16_777_216) }
                        catch { try? writeError(id: request.id, error) }
                    }
                }
            }
        } catch {
            if (error as? NativeFailure)?.code == "UNAUTHORIZED_HOST" {
                try? write(["type": "rejected", "code": "UNAUTHORIZED_HOST"], maxBytes: NativeFrame.handshakeBytes)
            } else { try? writeError(id: nil, error) }
        }
    }

    func close() {
        state.lock()
        if closed { state.unlock(); return }
        closed = true
        let running = active
        let context = base
        if context != nil { cleanup.enter() }
        state.unlock()
        running?.cancellation.cancel()
        if let context {
            DispatchQueue.global(qos: .userInitiated).async { [self] in
                _ = context.inputs.releaseHeldInputs(context: context)
                cleanup.leave()
                onClose()
            }
        }
        writer.lock()
        shutdown(descriptor, SHUT_RDWR)
        Darwin.close(descriptor)
        writer.unlock()
        if context == nil { onClose() }
    }

    func waitForCleanup() {
        _ = cleanup.wait(timeout: .now() + .seconds(10))
    }

    private func finishOperation() -> Bool {
        state.lock(); defer { state.unlock() }
        active = nil
        return closed
    }

    private func readFrame(maxBytes: Int) throws -> JSON? {
        while true {
            if let end = buffered.firstIndex(of: 10) {
                let line = buffered.prefix(upTo: end)
                buffered.removeSubrange(...end)
                guard line.count <= maxBytes, let decoded = try? JSONSerialization.jsonObject(with: line), let frame = decoded as? JSON else {
                    throw NativeFailure("INVALID_REQUEST", "The native protocol frame must be a JSON object within the byte limit.")
                }
                return frame
            }
            guard buffered.count <= maxBytes else { throw NativeFailure("REQUEST_TOO_LARGE", "The native protocol frame exceeds the connection byte limit.") }
            var bytes = [UInt8](repeating: 0, count: 8192)
            let count = recv(descriptor, &bytes, bytes.count, 0)
            if count == 0 { return nil }
            if count < 0 {
                if errno == EINTR { continue }
                throw NativeFailure("CONNECTION_CLOSED", "The native protocol connection closed or timed out.")
            }
            buffered.append(contentsOf: bytes.prefix(count))
        }
    }

    private func writeError(id: String?, _ error: Error) throws {
        let failure = error as? NativeFailure ?? NativeFailure("NATIVE_ERROR", error.localizedDescription)
        try write(["id": id as Any? ?? NSNull(), "error": ["code": failure.code, "message": failure.message]], maxBytes: 16_384)
    }

    private func write(_ frame: JSON, maxBytes: Int) throws {
        var data = try JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys])
        guard data.count <= maxBytes else { throw NativeFailure("RESPONSE_TOO_LARGE", "The native operation response exceeds the connection byte limit.") }
        data.append(10)
        writer.lock(); defer { writer.unlock() }
        state.lock(); let disconnected = closed; state.unlock()
        guard !disconnected else { throw NativeFailure("CONNECTION_CLOSED", "The native protocol connection is closed.") }
        try data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.send(descriptor, bytes.baseAddress!.advanced(by: offset), bytes.count - offset, 0)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { throw NativeFailure("CONNECTION_CLOSED", "Could not write to the native protocol connection.") }
                offset += count
            }
        }
    }
}
