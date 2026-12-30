import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import ComputerUse from '@deepseek-ai/dsh-computer-use'
import * as ToolCua from '@deepseek-ai/dsh-tool-cua'
import { CuaConfig, installCua } from '@deepseek-ai/dsh-cua'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { createMomoBackend } from '../src/host/computer/momo-provider.js'
import { cuaTree, identityElement } from '../src/host/workflows/computer-target.js'
import { installWorkflowComputerCapture } from '../src/host/workflows/computer-record.js'
import { createWorkflowExecutors } from '../src/host/workflows/replay.js'

function png(width, height) {
  const chunk = (kind, data) => {
    const body = Buffer.concat([Buffer.from(kind), data])
    const result = Buffer.alloc(body.length + 8)
    result.writeUInt32BE(data.length)
    body.copy(result, 4)
    result.writeUInt32BE(crc32(body), result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk('IEND', Buffer.alloc(0))]).toString('base64')
}

test('public CUA keeps MoMo AX focus and maps returned Retina pixels to native window points', async t => {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-observation-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = join(home, 'dsh-test')
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    await rm(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(root, { tools: { mode: 'native' } })
  await root.plugin(LocalAttachmentStore, { dshHome: join(home, 'dsh-test') })
  await root.plugin(ComputerUse)
  await root.plugin(UserQuestions)
  const harness = await mountAgentLoopTestHarness(root)
  const agent = await harness.create('momo-observation', {}, { cwd: home })
  const rt = { ctx: root, home, state: { prefs: {}, computer: { enabled: true } } }
  const recorder = installWorkflowComputerCapture(rt)
  root.on('user-questions/request', request => ({ answers: request.questions.map(question => ({ id: question.id, selected: ['Allow for this session'] })) }))
  const nativeCalls = []
  const win = { windowId: '42', appName: 'Fixture', title: 'Fixture', bounds: { x: 100, y: 50, width: 400, height: 300 }, isOnScreen: true, onCurrentSpace: true }
  let field = ''
  let focused = true
  const tree = () => `AX scope=window offsets=UTF-16\n- [e1] AXWindow "Fixture"\n  - [e2] AXTextField ${focused ? 'focused ' : ''}valueWritable=true "Message" = ${JSON.stringify(field)}`
  const handlers = {
    listApps: () => [{ pid: 99, name: 'Fixture', bundleId: 'org.momo.WorkflowFixture', identity: '/Applications/Fixture.app', isRunning: true }],
    getApp: () => ({ appHandle: 'fixture-app', name: 'Fixture', bundleId: 'org.momo.WorkflowFixture', running: true,
      authorization: { id: 'f'.repeat(64), name: 'Fixture', persistable: true } }),
    listWindows: () => [win],
    getState: () => ({ appHandle: 'fixture-app', windowId: '42', focusedWindowId: '42', snapshotId: 'snapshot', tree: tree(), elements: [{ elementId: 'e2', focused }], windows: [win], truncated: false }),
    screenshot: () => ({ mimeType: 'image/png', data: png(800, 600), pixelWidth: 800, pixelHeight: 600, windowId: '42', bounds: win.bounds, coordinateSpace: 'window-points' }),
    click: () => ({ dispatched: true }),
    typeText: args => { field += args.text; return { dispatched: true } },
    getHeldInputs: () => [],
    releaseHeldInputs: () => [],
  }
  const config = CuaConfig({ helperPath: join(home, 'MoMo Computer Use.app', 'Contents', 'MacOS', 'momo-computer-use'), agentPreset: false, screenshotTarget: { longEdge: 800, maxBytes: 500_000 } })
  const backend = createMomoBackend(config)
  backend.createChannel = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let buffered = ''
    let settle
    const done = new Promise(resolve => { settle = resolve })
    const close = () => { stdin.destroy(); stdout.end(); settle() }
    stdin.on('data', bytes => {
      buffered += bytes.toString()
      while (buffered.includes('\n')) {
        const end = buffered.indexOf('\n')
        const request = JSON.parse(buffered.slice(0, end))
        buffered = buffered.slice(end + 1)
        if (request.type === 'cancel') continue
        nativeCalls.push(request)
        const result = handlers[request.method]?.(request.params)
        stdout.write(`${JSON.stringify({ id: request.id, result })}\n`)
      }
    })
    return { stdin, stdout, done, close, waitForClose: async () => done }
  }
  installCua(root, config, backend)
  await root.plugin(ToolCua, { exposedTool: 'cua' })
  let seq = 0
  let lastCall
  const call = async (method, params) => {
    lastCall = { type: 'tool-call', id: `call-${++seq}`, name: 'cua', arguments: JSON.stringify({ method, params }) }
    const batch = await root.tools.execute({ agent, calls: [lastCall], signal: AbortSignal.timeout(10_000) })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result.error))
    return result.value
  }
  await call('getApp', { selector: 'org.momo.WorkflowFixture' })
  const state = await call('getState', { appHandle: 'fixture-app', windowId: '42' })
  assert.equal(state.elements, undefined, 'the public DSH observation strips provider-only element arrays')
  assert.deepEqual(identityElement(cuaTree(state), 'e2').identity, { role: 'AXTextField', label: 'Message', path: [] })
  assert.equal(cuaTree(state).find(element => element.element_token === 'e2').focused, true)
  await call('typeText', { appHandle: 'fixture-app', text: 'Hello fixture' })
  const layer = recorder.layer({ sessionId: agent.id }, { tool: { nativeName: 'cua', itemId: lastCall.id, input: lastCall.arguments } })
  assert.equal(layer.computer.actions[0].element.label, 'Message')
  const executors = createWorkflowExecutors(rt, { runId: 'momo-native-shape', resolveTarget: async () => ({ agent, sessionId: agent.id }), beforeDispatch() {}, noteReceipt() {}, stepId: () => 's1' })
  field = ''
  focused = false
  const refused = await executors.computer({ ...layer.computer, signal: AbortSignal.timeout(10_000) })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /focused/)
  assert.equal(field, '')
  focused = true
  const replayed = await executors.computer({ ...layer.computer, signal: AbortSignal.timeout(10_000) })
  assert.equal(replayed.ok, true, replayed.error)
  assert.equal(field, 'Hello fixture')
  const shot = await call('screenshot', { appHandle: 'fixture-app', windowId: '42' })
  assert.equal(shot.coordinateSpace, 'screenshot-pixels')
  assert.equal(shot.pixelWidth, 800)
  assert.equal(shot.pixelHeight, 600)
  await call('click', { appHandle: 'fixture-app', windowId: '42', x: 400, y: 300 })
  assert.equal(nativeCalls.at(-1).params.x, 200)
  assert.equal(nativeCalls.at(-1).params.y, 150)
  await call('click', { appHandle: 'fixture-app', windowId: '42', x: 500, y: 500, normalized: true })
  assert.equal(nativeCalls.at(-1).params.x, 200)
  assert.equal(nativeCalls.at(-1).params.y, 150)
  assert.equal(nativeCalls.at(-1).params.normalized, undefined, 'only DSH converts normalized coordinates before the native helper')
})
