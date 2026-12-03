// Optional macOS integration check. Uses a fresh temporary app and public DSH
// services only. It never selects an existing application or changes permissions.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import ComputerUse from '@deepseek-ai/dsh-computer-use'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as MacProvider from '@deepseek-ai/dsh-cua-macos'
import { installWorkflowComputerCapture } from '../src/host/workflows/computer-record.js'
import { captureWorkflowTurn } from '../src/host/workflows/transcript.js'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'
import { createWorkflowExecutors } from '../src/host/workflows/replay.js'

const run = promisify(execFile)
const dir = await mkdtemp(join(tmpdir(), 'momo-workflow-native-'))
const root = new Context()
let fixturePid
let fixtureBinary
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = join(dir, 'dsh-test')
try {
  await mountAgentLoopTestDependencies(root, { tools: { mode: 'native' } })
  await root.plugin(LocalSubprocess)
  await root.plugin(ComputerUse)
  await root.plugin(UserQuestions)
  const harness = await mountAgentLoopTestHarness(root)
  const events = []
  root.on('session/event', (_session, event) => events.push(event))
  const agent = await harness.create('momo-workflow-native-fixture', {}, { cwd: dir })
  let currentTurn = 1
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Fill Message with "Hello fixture", preview it and scroll' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  await root.plugin(MacProvider, { agentPreset: false, recentActivityWindowMs: 'off', screenshotTarget: { longEdge: 800, maxBytes: 500000 } })
  const rt = { ctx: root, home: dir, state: { prefs: {}, computer: { enabled: true }, bots: { fixture: { id: 'fixture', name: 'Fixture', sessionId: agent.id } } }, sessionEndpoint: async (_action, body) => { const through = body.throughSeq ?? events.at(-1).seq; const page = events.filter(event => event.seq <= through && (body.beforeSeq === undefined || event.seq < body.beforeSeq)); const records = page.slice(-100); return { cursor: through, records: records.map(event => ({ event })), hasMore: page.length > records.length } } }
  installWorkflowComputerCapture(rt)
  let seq = 0
  const signal = AbortSignal.timeout(60_000)
  const call = async (method, params = {}) => {
    const id = `native-fixture-${++seq}`
    const args = { method, params }
    const batch = await root.tools.execute({ agent, calls: [{ type: 'tool-call', id, name: 'cua', arguments: JSON.stringify(args) }], log: { turn: currentTurn, step: seq }, signal })
    const result = batch.results[0].result
    if (result.isError) throw new Error(`${method}: ${result.error?.message ?? 'failed'}`)
    return result.value
  }
  const capabilities = await call('getCapabilities')
  console.log(JSON.stringify({ stage: 'public-native-capabilities', permissions: capabilities.permissions, sessionLocked: capabilities.sessionLocked }))
  if (!capabilities.permissions?.accessibility || capabilities.sessionLocked !== false) throw new Error('BLOCKED: The published DSH native helper lacks Accessibility permission or the macOS session is locked. No permission request was made.')
  const app = join(dir, 'MoMo Workflow Fixture.app')
  const binary = join(app, 'Contents', 'MacOS', 'workflow-fixture')
  fixtureBinary = binary
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>workflow-fixture</string><key>CFBundleIdentifier</key><string>org.momo.WorkflowFixture.${process.pid}</string><key>CFBundleName</key><string>MoMo Workflow Fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`)
  const source = join(dir, 'fixture.swift')
  await writeFile(source, String.raw`import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
final class Fixture: NSObject, NSApplicationDelegate {
 var window: NSWindow!
 let status = NSTextField(labelWithString: "Ready")
 func applicationDidFinishLaunching(_ notification: Notification) {
  window = NSWindow(contentRect: NSRect(x: 50, y: 50, width: 420, height: 280), styleMask: [.titled, .closable], backing: .buffered, defer: false)
  window.title = "MoMo Workflow Fixture"
  let field = NSTextField(frame: NSRect(x: 20, y: 180, width: 370, height: 30)); field.setAccessibilityLabel("Message"); field.stringValue = ""
  let button = NSButton(title: "Preview", target: self, action: #selector(preview)); button.frame = NSRect(x: 20, y: 120, width: 120, height: 30)
  status.frame = NSRect(x: 160, y: 120, width: 180, height: 30); status.setAccessibilityLabel("Preview status")
  let scroll = NSScrollView(frame: NSRect(x: 20, y: 20, width: 370, height: 80)); scroll.hasVerticalScroller = true
  let content = NSTextView(frame: NSRect(x: 0, y: 0, width: 350, height: 2000)); content.string = (1...100).map { "Fixture line \($0)" }.joined(separator: "\n"); content.isEditable = false; scroll.documentView = content
  window.contentView!.addSubview(field); window.contentView!.addSubview(button); window.contentView!.addSubview(status); window.contentView!.addSubview(scroll)
  window.makeKeyAndOrderFront(nil); window.makeFirstResponder(field)
  app.activate(ignoringOtherApps: true)
 }
 @objc func preview() { status.stringValue = "Previewed" }
}
let fixture = Fixture(); app.delegate = fixture; app.run()
`)
  await run('/usr/bin/swiftc', [source, '-o', binary], { timeout: 120_000 })
  await run('/usr/bin/open', ['-g', '-n', app])
  const bundleId = `org.momo.WorkflowFixture.${process.pid}`
  let listed
  for (let i = 0; i < 30; i++) { listed = await call('listApps'); const found = listed.find(item => (item.id ?? item.bundleId) === bundleId); if (found) { fixturePid = found.pid; break } await new Promise(resolve => setTimeout(resolve, 100)) }
  root.on('user-questions/request', request => ({ answers: request.questions.map(question => ({ id: question.id, selected: ['Allow for this session'] })) }))
  const selected = await call('getApp', { selector: bundleId })
  let win
  for (let i = 0; i < 30; i++) { const windows = await call('listWindows', { appHandle: selected.appHandle }); win = windows.find(item => item.title === 'MoMo Workflow Fixture') ?? (windows.filter(item => item.isOnScreen).length === 1 ? windows.find(item => item.isOnScreen) : undefined); if (win) break; if (i === 29) console.log(JSON.stringify({ stage: 'fixture-windows', windows })); await new Promise(resolve => setTimeout(resolve, 100)) }
  assert.ok(win)
  const state = await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  const field = /\[(\d+)\] AXTextField[^\n]*"Message"/.exec(state.tree)
  assert.ok(field, 'Fixture Message field was not exposed')
  await call('click', { appHandle: selected.appHandle, windowId: win.windowId, snapshotId: state.snapshotId, elementId: field[1] })
  await call('typeText', { appHandle: selected.appHandle, text: 'Hello fixture' })
  const typed = await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  assert.match(typed.tree, /Hello fixture/)
  await call('pressKey', { appHandle: selected.appHandle, key: 'left' })
  await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  await call('scroll', { appHandle: selected.appHandle, windowId: win.windowId, relative: true, x: 500, y: 850, deltaLinesX: 0, deltaLinesY: 1 })
  const scrolled = await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  const button = /\[(\d+)\] AXButton[^\n]*"Preview"/.exec(scrolled.tree)
  assert.ok(button)
  await call('invoke', { appHandle: selected.appHandle, windowId: win.windowId, snapshotId: scrolled.snapshotId, elementId: button[1] })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const context = await resolveWorkflowContext(rt, agent.session.id)
  const captured = await captureWorkflowTurn(rt, context)
  const workflow = draftCapturedWorkflow(rt, context, captured).workflow
  currentTurn = 2
  agent.session.append('turn/start', { turn: 2 })
  assert.deepEqual(workflow.steps.map(step => step.kind), ['computer', 'computer', 'computer', 'computer', 'computer'])
  const fresh = await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  const resetField = /\[(\d+)\] AXTextField[^\n]*"Message"/.exec(fresh.tree)
  await call('setValue', { appHandle: selected.appHandle, windowId: win.windowId, snapshotId: fresh.snapshotId, elementId: resetField[1], value: '' })
  const executors = createWorkflowExecutors(rt, { runId: 'native-check', resolveTarget: async () => context, beforeDispatch() {}, noteReceipt() {}, stepId: () => 's1' })
  for (const step of workflow.steps) {
    const output = await executors.computer({ ...step, actions: step.actions.map(action => ({ ...action, ...(action.text === undefined ? {} : { text: typeof action.text === 'string' ? action.text : workflow.args[action.text.$arg].default }) })), signal })
    assert.equal(output.ok, true, output.error)
  }
  const after = await call('getState', { appHandle: selected.appHandle, windowId: win.windowId })
  assert.match(after.tree, /Hello fixture/)
  assert.match(after.tree, /Previewed/)
  console.log(JSON.stringify({ stage: 'native-record-replay', ok: true, actions: workflow.steps.length, tools: workflow.steps.map(step => step.actions[0].tool), verifiedText: 'Hello fixture' }))
} finally {
  // Only the disposable fixture app is terminated; the shared public native
  // provider owns and releases its own connection through normal disposal.
  if (!fixturePid && fixtureBinary) {
    const processes = await run('/bin/ps', ['-ax', '-o', 'pid=,comm='])
    fixturePid = Number(processes.stdout.split('\n').map(line => /^\s*(\d+) (.*)$/.exec(line)).find(match => match?.[2] === fixtureBinary)?.[1])
  }
  if (fixturePid) { try { process.kill(fixturePid, 'SIGTERM') } catch {} }
  await root.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(dir, { recursive: true, force: true })
}
