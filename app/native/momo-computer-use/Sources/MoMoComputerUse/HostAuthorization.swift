import AppKit
import Darwin
import Foundation
import Security

struct NativeHostCode {
    let identifier: String
    let team: String
    let executable: String
}

struct NativeHostProcess: Equatable {
    let pid: pid_t
    let parentPID: pid_t
    let startSeconds: UInt64
    let startMicroseconds: UInt64
}

enum NativeHostPolicy {
    static let bundleId = "io.github.onewhitepaper.momobot"
    static let teamId = "7H3BA9HTRK"
    static let rejection = "MoMo Computer Use requires the signed packaged MoMo bot desktop. Start the packaged application; npm start and standalone Node clients cannot use this helper."

    static func check(peer: NativeHostCode, parent: NativeHostCode, peerParentPID: pid_t,
                      parentPID: pid_t, parentBundleId: String?, parentIsRegularGUI: Bool,
                      parentExecutable: String?) throws {
        guard peerParentPID == parentPID, parentPID > 1, parentIsRegularGUI,
              parentBundleId == bundleId, peer.identifier == bundleId, parent.identifier == bundleId,
              peer.team == teamId, parent.team == teamId,
              peer.executable == parent.executable, parentExecutable == parent.executable else {
            throw NativeFailure("UNAUTHORIZED_HOST", rejection)
        }
    }

    static func checkLifetime(peer: NativeHostProcess, parent: NativeHostProcess,
                              currentPeer: NativeHostProcess, currentParent: NativeHostProcess) throws {
        guard peer == currentPeer, parent == currentParent, peer.parentPID == parent.pid,
              peer.pid > 1, parent.pid > 1, peer.startSeconds > 0, parent.startSeconds > 0 else {
            throw NativeFailure("UNAUTHORIZED_HOST", rejection)
        }
    }
}

enum NativeHostAuthorization {
    static func check(socket: Int32) throws {
        do {
            var token = audit_token_t()
            var tokenSize = socklen_t(MemoryLayout.size(ofValue: token))
            guard getsockopt(socket, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &tokenSize) == 0,
                  tokenSize == MemoryLayout.size(ofValue: token) else { throw denied() }
            var peerPID: pid_t = 0
            var pidSize = socklen_t(MemoryLayout.size(ofValue: peerPID))
            guard getsockopt(socket, SOL_LOCAL, LOCAL_PEERPID, &peerPID, &pidSize) == 0,
                  pidSize == MemoryLayout.size(ofValue: peerPID), peerPID > 1 else { throw denied() }
            let audit = withUnsafeBytes(of: token) { Data($0) }
            let peer = try code(attributes: [kSecGuestAttributeAudit as String: audit])
            let peerProcess = try process(peerPID)
            let parentPID = peerProcess.parentPID
            let parentProcess = try process(parentPID)
            guard let before = NSRunningApplication(processIdentifier: parentPID), !before.isTerminated,
                  let executable = before.executableURL else { throw denied() }
            let parent = try code(attributes: [kSecGuestAttributePid as String: parentPID])
            try NativeHostPolicy.check(peer: identity(peer), parent: identity(parent), peerParentPID: parentPID,
                parentPID: before.processIdentifier, parentBundleId: before.bundleIdentifier,
                parentIsRegularGUI: before.activationPolicy == .regular,
                parentExecutable: canonical(executable))
            // Directly launched GUI apps may have no AppKit launchDate. Kernel
            // birth times retain the PID-reuse check independently of that metadata.
            try NativeHostPolicy.checkLifetime(peer: peerProcess, parent: parentProcess,
                currentPeer: process(peerPID), currentParent: process(parentPID))
            guard let after = NSRunningApplication(processIdentifier: parentPID), !after.isTerminated,
                  after.executableURL == before.executableURL,
                  after.activationPolicy == .regular,
                  SecCodeCheckValidity(peer, [], nil) == errSecSuccess,
                  SecCodeCheckValidity(parent, [], nil) == errSecSuccess else { throw denied() }
        } catch {
            throw denied()
        }
    }

    private static func code(attributes: JSON) throws -> SecCode {
        var code: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess,
              let code else { throw denied() }
        let requirement = "anchor apple generic and identifier \"\(NativeHostPolicy.bundleId)\" and certificate leaf[subject.OU] = \"\(NativeHostPolicy.teamId)\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
        var expected: SecRequirement?
        guard SecRequirementCreateWithString(requirement as CFString, [], &expected) == errSecSuccess,
              let expected, SecCodeCheckValidity(code, [], expected) == errSecSuccess else { throw denied() }
        return code
    }

    private static func identity(_ code: SecCode) throws -> NativeHostCode {
        var staticCode: SecStaticCode?
        var raw: CFDictionary?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
              SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &raw) == errSecSuccess,
              let info = raw as? [String: Any], let identifier = info[kSecCodeInfoIdentifier as String] as? String,
              let team = info[kSecCodeInfoTeamIdentifier as String] as? String,
              let executable = info[kSecCodeInfoMainExecutable as String] as? URL else { throw denied() }
        return NativeHostCode(identifier: identifier, team: team, executable: canonical(executable))
    }

    private static func process(_ pid: pid_t) throws -> NativeHostProcess {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard pid > 1, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              info.pbi_pid == UInt32(pid), info.pbi_start_tvsec > 0,
              info.pbi_start_tvusec < 1_000_000 else { throw denied() }
        return NativeHostProcess(pid: pid, parentPID: pid_t(info.pbi_ppid),
            startSeconds: info.pbi_start_tvsec, startMicroseconds: info.pbi_start_tvusec)
    }

    private static func canonical(_ url: URL) -> String {
        url.resolvingSymlinksInPath().standardizedFileURL.path
    }

    private static func denied() -> NativeFailure { NativeFailure("UNAUTHORIZED_HOST", NativeHostPolicy.rejection) }
}
