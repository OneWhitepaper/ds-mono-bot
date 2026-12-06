import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { SystemInputRequest } from '@deepseek-ai/dsh-cua/protocol'
import { installWorkflowComputerCapture } from '../src/host/workflows/computer-record.js'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'
import { createWorkflowExecutors } from '../src/host/workflows/replay.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'momo-computer-pipeline-'))
  const root = new Context()
  t.after(async () => { await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(root, { tools: { mode: 'native' } })
  await root.plugin(ApprovalService)
  const session = await createLiveSession(root, { id: SessionId('computer-pipeline'), meta: { cwd: home } })
  session.append('turn/start', { turn: 1 })
  const agent = { id: session.id, session }
  const scope = createScope(root, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const rt = { ctx: root, home, state: { prefs: {}, computer: { enabled: true } } }
  const recorder = installWorkflowComputerCapture(rt)
  const rows = []
  const sent = []
  let generation = 'recorded'
  let field = ''
  let focus = '0'
  let n = 0
  const win = { windowId: 'win', title: 'Workflow Fixture', appName: 'Workflow Fixture', bounds: { x: 0, y: 0, width: 400, height: 300 }, isOnScreen: true, onCurrentSpace: true }
  const handlers = {
    listApps: () => [{ id: 'org.momo.WorkflowFixture', identity: 'fixture-app', displayName: 'Workflow Fixture', isRunning: true }],
    getApp: () => ({ appHandle: `${generation}-app`, bundleId: 'org.momo.WorkflowFixture', name: 'Workflow Fixture', running: true }),
    listWindows: () => [win],
    getState: () => ({ appHandle: `${generation}-app`, windowId: 'win', focusedWindowId: 'win', snapshotId: `${generation}-snapshot`, windows: [win], truncated: false, tree: `AX scope=window offsets=UTF-16\n- AXWindow "Workflow Fixture"\n  - [0] AXTextField ${focus === '0' ? 'focused ' : ''}valueWritable=true "Message" value=${JSON.stringify(field)}\n  - [1] AXButton "Preview"\n  - [2] AXSecureTextField "Password"` }),
    click: args => { focus = args.elementId; return { dispatched: true } },
    typeText: args => { field += args.text; return { dispatched: true } },
    pressKey: () => ({ dispatched: true }),
    scroll: () => ({ dispatched: true }),
  }
  root.tools.register(defineTool({ name: 'cua', description: 'Harmless public CUA protocol fixture', parameters: {}, output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, async execute(raw, exec) {
    const args = SystemInputRequest.parse(raw)
    sent.push({ ...args, agent: exec.agent })
    return handlers[args.method](args.params)
  } }))
  const call = async (method, params = {}) => {
    const id = `record-call-${++n}`
    const args = { method, params }
    const batch = await root.tools.execute({ agent, calls: [{ type: 'tool-call', id, name: 'cua', arguments: JSON.stringify(args) }], signal: new AbortController().signal })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result.error))
    rows.push({ id, role: 'bot', kind: 'activity', tool: { nativeName: 'cua', name: 'cua', itemId: id, input: JSON.stringify(args), ok: true } })
    return result.value
  }
  const context = { kind: 'bot', botId: 'b', agent, sessionId: session.id, cwd: home }
  const captured = () => draftCapturedWorkflow(rt, context, { messages: [{ id: 'ask', role: 'user', kind: 'text', text: 'Type "Hello fixture" into Message and Preview it' }, ...rows] })
  const exec = createWorkflowExecutors(rt, { runId: 'r', resolveTarget: async () => context, beforeDispatch() {}, noteReceipt() {}, stepId: () => 's1' })
  return { rt, root, scope, agent, recorder, rows, call, captured, sent, exec, handlers, reset() { generation = 'replay'; field = ''; focus = '0' }, field: () => field }
}

async function observe(f) {
  await f.call('getApp', { selector: 'org.momo.WorkflowFixture' })
  await f.call('getState', { appHandle: 'recorded-app', windowId: 'win' })
}

test('real public DSH approval pipeline records CUA actions, parameters and fresh replay', async t => {
  const f = await fixture(t)
  await observe(f)
  await f.call('typeText', { appHandle: 'recorded-app', text: 'Hello fixture' })
  const { workflow, draft } = f.captured()
  assert.equal(workflow.steps.length, 1)
  assert.equal(workflow.steps[0].kind, 'computer')
  assert.equal(draft.steps[0].exact, true)
  assert.equal(draft.steps[0].actions[0].input, 'text')
  assert.deepEqual(workflow.steps[0].actions[0].text, { $arg: 'text' })
  assert.equal(JSON.stringify(workflow).includes('recorded-app'), false)
  f.reset()
  let asked = 0
  f.root.on('tools/pre-execute', (exec, next) => exec.name === 'cua' && exec.arguments.method === 'typeText' ? { kind: 'ask', reason: 'Fixture text input' } : next())
  f.scope.ctx.on('approval/request', () => { asked++; return 'allowed-once' })
  const result = await f.exec.computer({ ...workflow.steps[0], actions: workflow.steps[0].actions.map(action => ({ ...action, text: workflow.args.text.default })), signal: new AbortController().signal })
  assert.deepEqual(result, { ok: true, output: { actions: 1 } })
  assert.equal(asked, 1)
  assert.equal(f.field(), 'Hello fixture')
  assert.equal(f.sent.at(-1).params.appHandle, 'replay-app')
  assert.equal(f.sent.at(-1).agent, f.agent)
})

test('actual recorder rejects stale snapshots, unknown focus and secret fields without saved text', async t => {
  for (const method of ['stale', 'unknown', 'secret']) {
    const f = await fixture(t)
    await observe(f)
    if (method === 'stale') await f.call('click', { appHandle: 'recorded-app', windowId: 'win', snapshotId: 'old', elementId: '1' })
    if (method === 'unknown') { await f.call('click', { appHandle: 'recorded-app', windowId: 'win', snapshotId: 'recorded-snapshot', elementId: '1' }); await f.call('typeText', { appHandle: 'recorded-app', text: 'never-keep-this' }) }
    if (method === 'secret') { await f.call('click', { appHandle: 'recorded-app', windowId: 'win', snapshotId: 'recorded-snapshot', elementId: '2' }); await f.call('typeText', { appHandle: 'recorded-app', text: 'never-keep-this' }) }
    const draft = f.captured()
    assert.equal(draft.workflow.steps.at(-1).kind, 'ai')
    assert.equal(JSON.stringify(draft).includes('never-keep-this'), false)
    assert.match(draft.draft.steps.at(-1).manualReason, /observation|focused|secret|window/i)
  }
})

test('real DSH rejection prevents a replay action and records no successful action', async t => {
  const f = await fixture(t)
  await observe(f)
  await f.call('click', { appHandle: 'recorded-app', windowId: 'win', snapshotId: 'recorded-snapshot', elementId: '1', useSystemInput: true })
  const workflow = f.captured().workflow
  f.reset()
  const before = f.sent.filter(call => call.method === 'click').length
  f.root.on('tools/pre-execute', (exec, next) => exec.name === 'cua' && exec.arguments.method === 'click' ? { kind: 'ask', reason: 'Fixture click approval' } : next())
  f.scope.ctx.on('approval/request', () => 'rejected')
  const out = await f.exec.computer({ ...workflow.steps[0], signal: new AbortController().signal })
  assert.equal(out.ok, false)
  assert.equal(out.done, 0)
  assert.equal(f.sent.filter(call => call.method === 'click').length, before)
})

test('public CUA capture, saved workflow and replay retain explicit true and false modes', async t => {
  for (const method of ['click', 'pressKey']) for (const mode of [true, false, undefined]) {
    const f = await fixture(t)
    await observe(f)
    await f.call(method, { appHandle: 'recorded-app', ...(method === 'click' ? { windowId: 'win', snapshotId: 'recorded-snapshot', elementId: '0' } : { key: 'a' }), ...(mode === undefined ? {} : { useSystemInput: mode }) })
    const captured = f.captured().workflow
    assert.equal(captured.steps[0].kind, 'computer')
    assert.equal(captured.steps[0].actions[0].useSystemInput, mode)
    assert.equal(Object.hasOwn(captured.steps[0].actions[0], 'useSystemInput'), mode !== undefined)
    const store = createWorkflowStore(f.rt.home, () => undefined)
    const id = randomUUID()
    store.write('items', { id, version: 1, updatedAt: Date.now(), workflow: captured }, { create: true })
    const workflow = store.read('items', id).workflow
    assert.equal(Object.hasOwn(workflow.steps[0].actions[0], 'useSystemInput'), mode !== undefined)
    f.reset()
    let asked = 0
    f.root.on('tools/pre-execute', (exec, next) => exec.name === 'cua' && exec.arguments.method === method && exec.arguments.params.useSystemInput === true ? { kind: 'ask', reason: 'Fixture system input' } : next())
    f.scope.ctx.on('approval/request', () => { asked++; return 'allowed-once' })
    const result = await f.exec.computer({ ...workflow.steps[0], signal: new AbortController().signal })
    assert.deepEqual(result, { ok: true, output: { actions: 1 } })
    assert.equal(asked, mode === true ? 1 : 0)
    const dispatched = f.sent.at(-1)
    assert.equal(dispatched.method, method)
    assert.equal(dispatched.params.useSystemInput, mode)
    assert.equal(Object.hasOwn(dispatched.params, 'useSystemInput'), mode !== undefined)
    assert.equal(dispatched.params.appHandle, 'replay-app')
    assert.equal(dispatched.agent, f.agent)
    assert.equal(f.sent.some(call => call.method === 'activate'), false)
  }
})
