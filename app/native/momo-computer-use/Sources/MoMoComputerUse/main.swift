import AppKit
import Darwin
import Foundation

final class MoMoApplicationDelegate: NSObject, NSApplicationDelegate {
    private var server: NativeServer?
    private var signals: [DispatchSourceSignal] = []
    private var terminating = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard !arguments.isEmpty else {
            let alert = NSAlert()
            alert.messageText = "MoMo Computer Use"
            alert.informativeText = "This helper provides computer controls for MoMo bot. Start a computer task in MoMo bot to connect it. Enable Accessibility and Screen Recording for MoMo Computer Use when prompted."
            alert.addButton(withTitle: "Close")
            alert.runModal()
            NSApp.terminate(nil)
            return
        }
        do {
            let executable = Bundle.main.executableURL?.path ?? CommandLine.arguments[0]
            let options = try NativeServerOptions.parse(arguments, executablePath: executable)
            let server = NativeServer(options: options)
            try server.start()
            self.server = server
            for number in [SIGTERM, SIGINT] {
                signal(number, SIG_IGN)
                let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
                source.setEventHandler { NSApp.terminate(nil) }
                source.resume()
                signals.append(source)
            }
        } catch {
            let failure = error as? NativeFailure ?? NativeFailure("NATIVE_ERROR", error.localizedDescription)
            if let data = try? JSONSerialization.data(withJSONObject: ["error": ["code": failure.code, "message": failure.message]]) {
                FileHandle.standardError.write(data)
                FileHandle.standardError.write(Data([10]))
            }
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        for source in signals { source.cancel() }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let server else { return .terminateNow }
        if terminating { return .terminateLater }
        terminating = true
        DispatchQueue.global(qos: .userInitiated).async {
            server.stop()
            // terminateLater runs a nested AppKit loop inside the signal's main
            // dispatch handler, so another main-queue block cannot run there.
            RunLoop.main.perform(inModes: [.common]) { sender.reply(toApplicationShouldTerminate: true) }
        }
        return .terminateLater
    }
}

let application = NSApplication.shared
let applicationDelegate = MoMoApplicationDelegate()
application.delegate = applicationDelegate
application.run()
