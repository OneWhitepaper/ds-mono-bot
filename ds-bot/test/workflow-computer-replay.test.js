import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkflowExecutors } from '../src/host/workflows/replay.js'
import { computerIdentity } from '../src/host/workflows/computer-target.js'
import { replayWorkflowComputer } from '../src/host/workflows/computer-replay.js'
import { workflowSchema } from '../src/shared/workflows/format.js'

function fixture(changes = {}) {
  const calls = []
  const rt = { home: '/isolated-fixture', state: { computer: { enabled: true }, prefs: {} } }
  let snapshot = 0
  let text = ''
  const win = { windowId: 'live-window', title: 'Fixture', appName: 'Fixture', bounds: { x: 0, y: 0, width: 400, height: 300 }, isOnScreen: true, onCurrentSpace: true }
  const handlers = {
    listApps: () => [{ id: 'org.momo.WorkflowFixture', identity: 'current-install', displayName: 'Fixture', isRunning: true, pid: 99 }],
    getApp: () => ({ appHandle: 'live-handle', bundleId: 'org.momo.WorkflowFixture', name: 'Fixture', running: true }),
    listWindows: () => [win],
    getState: () => ({ appHandle: 'live-handle', windowId: 'live-window', focusedWindowId: 'live-window', snapshotId: `fresh-${++snapshot}`, windows: [win], truncated: false, tree: `AX scope=window offsets=UTF-16\n- AXWindow "Fixture"\n  - [8] AXTextField focused valueWritable=true selectionWritable=true "Message" value=${JSON.stringify(text)}\n  - [9] AXButton "Preview"` }),
    click: () => ({ dispatched: true }),
    invoke: () => ({ dispatched: true }),
    typeText: args => { text += args.text; return { dispatched: true } },
    setValue: args => { text = args.value; return { dispatched: true } },
    pressKey: () => ({ dispatched: true }),
    screenshot: () => ({ windowId: 'live-window', pixelWidth: 400, pixelHeight: 300 }),
    scroll: () => ({ dispatched: true }),
    ...changes,
  }
  const agent = { id: 's', session: { id: 's' } }
  const tools = {
    get: name => name === 'cua' ? {} : undefined,
    async execute({ agent: actual, calls: batch }) {
      assert.equal(actual, agent)
      const call = batch[0]
      const args = JSON.parse(call.arguments)
      calls.push(args)
      let result
      try { result = { isError: false, value: await handlers[args.method](args.params) } } catch (error) { result = { isError: true, error: { message: error.message } } }
      return { results: [{ callId: call.id, result }] }
    },
  }
  agent.ctx = { get: name => name === 'tools' ? tools : undefined }
  const input = { on: 'yourComputer', provider: 'cua', computerId: computerIdentity(rt), actions: [{ tool: 'click', operation: 'click', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXButton', label: 'Preview', path: [] } }], signal: new AbortController().signal }
  const exec = createWorkflowExecutors(rt, { runId: 'r', resolveTarget: async () => ({ kind: 'bot', botId: 'b', agent, sessionId: 's' }), beforeDispatch() {}, noteReceipt() {}, stepId: () => 's1' })
  return { rt, input, calls, exec, handlers, text: () => text, win }
}

test('computer replay resolves fresh identifiers for every action and reports the completed count', async () => {
  const f = fixture()
  const out = await f.exec.computer(f.input)
  assert.deepEqual(out, { ok: true, output: { actions: 1 } })
  assert.deepEqual(f.calls.at(-1), { method: 'click', params: { appHandle: 'live-handle', windowId: 'live-window', snapshotId: 'fresh-1', elementId: '9' } })
})

test('native click preserves an explicit system input choice through the public tool pipeline', async () => {
  for (const useSystemInput of [true, false]) {
    for (const operation of [undefined, 'click']) {
      const f = fixture()
      f.input.actions[0] = { ...f.input.actions[0], useSystemInput }
      if (operation === undefined) delete f.input.actions[0].operation
      else f.input.actions[0].operation = operation
      assert.deepEqual(await f.exec.computer(f.input), { ok: true, output: { actions: 1 } })
      assert.deepEqual(f.calls.at(-1), { method: 'click', params: { appHandle: 'live-handle', windowId: 'live-window', snapshotId: 'fresh-1', elementId: '9', useSystemInput } })
      assert.equal(f.calls.some(call => call.method === 'activate'), false)
    }
  }
})

test('native press key preserves true and false without defaulting an omitted system input choice', async () => {
  for (const useSystemInput of [true, false, undefined]) {
    const f = fixture()
    f.input.actions = [{ tool: 'press_key', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXTextField', label: 'Message', path: [] }, key: 'left', ...(useSystemInput === undefined ? {} : { useSystemInput }) }]
    assert.deepEqual(await f.exec.computer(f.input), { ok: true, output: { actions: 1 } })
    assert.deepEqual(f.calls.at(-1), { method: 'pressKey', params: { appHandle: 'live-handle', key: 'left', ...(useSystemInput === undefined ? {} : { useSystemInput }) } })
    assert.equal(f.calls.some(call => call.method === 'activate'), false)
  }
})

test('system input replay stops on native refusal without activation or retry', async () => {
  const f = fixture({ click: () => { throw new Error('Foreground permission denied') } })
  f.input.actions[0].useSystemInput = true
  const result = await f.exec.computer(f.input)
  assert.equal(result.ok, false)
  assert.equal(result.done, 0)
  assert.match(result.error, /Foreground permission denied/)
  assert.equal(f.calls.filter(call => call.method === 'click').length, 1)
  assert.equal(f.calls.some(call => call.method === 'activate'), false)
})

test('system input replay still requires current pointer geometry and keyboard focus', async () => {
  const pointer = fixture({ screenshot: () => ({ windowId: 'live-window', pixelWidth: 800, pixelHeight: 600 }) })
  pointer.input.actions = [{ tool: 'click', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture', width: 400, height: 300 }, screen: { width: 400, height: 300 }, point: { x: 20, y: 20 }, useSystemInput: true }]
  assert.equal((await pointer.exec.computer(pointer.input)).ok, false)
  assert.equal(pointer.calls.some(call => call.method === 'click'), false)
  const keyboard = fixture()
  keyboard.input.actions = [{ tool: 'press_key', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXTextField', label: 'Message', path: [] }, key: 'left', useSystemInput: true }]
  const read = keyboard.handlers.getState
  keyboard.handlers.getState = () => ({ ...read(), focusedWindowId: 'another-window' })
  assert.equal((await keyboard.exec.computer(keyboard.input)).ok, false)
  assert.equal(keyboard.calls.some(call => call.method === 'pressKey'), false)
})

test('system input flags on unsupported native actions and driver actions refuse before any tool call', async () => {
  for (const useSystemInput of [true, false]) {
    for (const changes of [
      { operation: 'invoke' },
      { tool: 'type_text', operation: undefined, text: 'Hello', element: { role: 'AXTextField', label: 'Message', path: [] } },
      { tool: 'hotkey', operation: undefined, keys: ['shift', 'left'], element: { role: 'AXTextField', label: 'Message', path: [] } },
      { tool: 'double_click', operation: undefined },
      { tool: 'right_click', operation: undefined },
    ]) {
      const f = fixture()
      f.input.actions[0] = { ...f.input.actions[0], ...changes, useSystemInput }
      assert.equal((await f.exec.computer(f.input)).ok, false, `${changes.tool ?? changes.operation}: ${useSystemInput}`)
      assert.equal(f.calls.length, 0)
    }
    const f = driverFixture()
    f.input.actions[0].useSystemInput = useSystemInput
    assert.equal((await replayWorkflowComputer(f.rt, f.input, f.invoke)).ok, false)
    assert.equal(f.calls.length, 0)
  }
})

test('computer replay stops before dispatch for ambiguous, changed and unsafe targets', async () => {
  for (const change of [
    { listWindows: () => [] },
    { getApp: () => ({ appHandle: 'foreign', bundleId: 'org.foreign.App', running: true }) },
    { getState: () => ({ appHandle: 'foreign', windowId: 'live-window', truncated: false }) },
    { getState: () => ({ appHandle: 'live-handle', windowId: 'live-window', snapshotId: 'x', truncated: true }) },
  ]) {
    const f = fixture(change)
    const out = await f.exec.computer(f.input)
    assert.equal(out.ok, false)
    assert.equal(out.done, 0)
    assert.equal(f.calls.some(call => call.method === 'click'), false)
  }
  const f = fixture()
  f.input.actions[0].element.label = 'Send'
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.length, 0)
})

test('computer disablement and computer identity changes block future dispatch', async () => {
  const f = fixture()
  f.input.computerId = '0'.repeat(64)
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.length, 0)
  f.input.computerId = computerIdentity(f.rt)
  f.input.actions.push(structuredClone(f.input.actions[0]))
  f.handlers.click = () => { f.rt.state.prefs.workflows = false; return { dispatched: true } }
  const out = await f.exec.computer(f.input)
  assert.equal(out.ok, false)
  assert.equal(out.done, 1)
  assert.equal(f.calls.filter(call => call.method === 'click').length, 1)
})

test('pointer geometry changes and prefilled fields refuse input', async () => {
  const f = fixture()
  f.input.actions[0] = { tool: 'click', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture', width: 999, height: 300 }, point: { x: 20, y: 20 }, relative: true }
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.some(call => call.method === 'click'), false)
  const g = fixture({ getState: () => ({ appHandle: 'live-handle', windowId: 'live-window', focusedWindowId: 'live-window', snapshotId: 'x', truncated: false, windows: [], tree: 'AX scope=window offsets=UTF-16\n- AXWindow "Fixture"\n  - [4] AXTextField focused "Message" = "Keep this"' }) })
  g.input.actions[0] = { tool: 'set_value', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXTextField', label: 'Message', path: [] }, text: 'New text' }
  assert.equal((await g.exec.computer(g.input)).ok, false)
  assert.equal(g.calls.some(call => call.method === 'setValue'), false)
  g.input.actions[0].tool = 'type_text'
  assert.equal((await g.exec.computer(g.input)).ok, false)
  assert.equal(g.calls.some(call => call.method === 'typeText'), false)
})

test('published native app rows and blank window titles resolve through fresh full AX observations', async () => {
  const f = fixture({ listApps: () => [{ bundleId: 'org.momo.WorkflowFixture', identity: '/Applications/Fixture.app', name: 'Fixture', isRunning: true, pid: 99 }] })
  f.win.title = ''
  const result = await f.exec.computer(f.input)
  assert.deepEqual(result, { ok: true, output: { actions: 1 } })
  assert.equal(f.calls.at(-1).params.elementId, '9')
})

test('native invoke keeps its recorded operation and never changes into pointer click', async () => {
  const f = fixture()
  f.input.actions[0].operation = 'invoke'
  assert.equal((await f.exec.computer(f.input)).ok, true)
  assert.equal(f.calls.at(-1).method, 'invoke')
  assert.equal(f.calls.some(call => call.method === 'click'), false)
})

test('duplicate native window ids cannot identify one target even with different titles', async () => {
  const f = fixture()
  f.handlers.listWindows = () => [f.win, { ...f.win, title: 'Different document' }]
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.some(call => call.method === 'click'), false)
})

test('AX window titles must still match and untitled siblings cannot hide ambiguity', async () => {
  const f = fixture()
  const original = f.handlers.getState
  f.handlers.getState = () => { const state = original(); return { ...state, tree: state.tree.replace('AXWindow "Fixture"', 'AXWindow "Different document"') } }
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.some(call => call.method === 'click'), false)
  const g = fixture()
  g.handlers.listWindows = () => [g.win, { ...g.win, windowId: 'other-window', title: '' }]
  const state = g.handlers.getState
  g.handlers.getState = args => ({ ...state(), windowId: args.windowId })
  assert.equal((await g.exec.computer(g.input)).ok, false)
  assert.equal(g.calls.some(call => call.method === 'click'), false)
})

test('fresh focus mismatch and permission changes stop input before dispatch', async () => {
  const f = fixture()
  f.input.actions[0] = { ...f.input.actions[0], tool: 'type_text', element: { role: 'AXTextField', label: 'Message', path: [] }, text: 'Hello' }
  const original = f.handlers.getState
  f.handlers.getState = () => ({ ...original(), focusedWindowId: 'another-window' })
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.some(call => call.method === 'typeText'), false)
  f.handlers.getState = () => { f.rt.state.computer.enabled = false; return original() }
  assert.equal((await f.exec.computer(f.input)).ok, false)
  assert.equal(f.calls.some(call => call.method === 'typeText'), false)
})

test('driver name matching cannot replace a recorded stable executable identity', async () => {
  for (const path of ['/different/fixture', undefined, '/recorded/fixture']) {
    const f = fixture()
    f.input.provider = 'cua-driver'
    f.input.actions[0].app = { executablePath: '/recorded/fixture', name: 'Fixture' }
    const calls = []
    const result = await replayWorkflowComputer(f.rt, f.input, async name => {
      calls.push(name)
      const output = {
        cua_driver_native__list_apps: { apps: [{ pid: 99, name: 'Fixture', ...(path ? { path } : {}) }] },
        cua_driver_native__list_windows: { windows: [{ pid: 99, window_id: 7, title: 'Fixture' }] },
        cua_driver_native__get_window_state: { pid: 99, window_id: 7, elements_complete: true, elements: [{ element_index: 0, element_token: 'current', role: 'AXButton', label: 'Preview', depth: 0 }] },
        cua_driver_native__click: {},
      }[name]
      return { ok: true, output }
    })
    assert.equal(result.ok, path === '/recorded/fixture')
    assert.equal(calls.includes('cua_driver_native__click'), path === '/recorded/fixture')
  }
})

function driverFixture() {
  const f = fixture()
  const calls = []
  const element = { element_index: 0, element_token: 'current', role: 'AXTextField', label: 'Message', value: '', depth: 0, focused: true }
  const state = { pid: 99, window_id: 7, elements_complete: true, elements: [element], focused_element_token: 'current' }
  let screenshot = { pid: 99, window_id: 7, screenshot_width: 800, screenshot_height: 600, screenshot_scale: 2, screenshot_frame_valid: true, window_bounds: { width: 400, height: 300 } }
  const invoke = async (name, _signal, args) => {
    calls.push({ name, args })
    const output = {
      cua_driver_native__list_apps: { apps: [{ pid: 99, name: 'Fixture', bundle_id: 'org.momo.WorkflowFixture' }] },
      cua_driver_native__list_windows: { windows: [{ pid: 99, window_id: 7, title: 'Fixture', bounds: { width: 400, height: 300 } }] },
      cua_driver_native__get_window_state: args.include_accessibility_tree === false ? screenshot : state,
    }[name] ?? { dispatched: true }
    return { ok: true, output }
  }
  return { ...f, calls, state, element, invoke, setScreenshot(value) { screenshot = value }, input: { ...f.input, provider: 'cua-driver' } }
}

for (const provider of ['cua', 'cua-driver']) test(`${provider} refuses advanced keyboard actions without a verified field or its current focus`, async () => {
  for (const tool of ['type_text', 'press_key', 'hotkey']) {
    for (const target of ['missing', 'unfocused', 'not-a-field']) {
      const f = provider === 'cua' ? fixture() : driverFixture()
      const action = { ...f.input.actions[0], tool, ...(tool === 'type_text' ? { text: 'Hello' } : tool === 'press_key' ? { key: 'left' } : { keys: ['shift', 'left'] }) }
      if (target === 'missing') delete action.element
      else action.element = { role: target === 'not-a-field' ? 'AXButton' : 'AXTextField', label: target === 'not-a-field' ? 'Preview' : 'Message', path: [] }
      f.input.actions = [action]
      const parsed = workflowSchema.safeParse({ version: 1, summary: 'Advanced keyboard workflow', args: {}, steps: [{ on: f.input.on, provider: f.input.provider, computerId: f.input.computerId, actions: f.input.actions, id: 's1', kind: 'computer', label: 'Keyboard' }] })
      assert.equal(parsed.success, target !== 'missing')
      if (provider === 'cua') {
        const original = f.handlers.getState
        f.handlers.getState = () => { const state = original(); return { ...state, focusedWindowId: target === 'unfocused' ? 'other-window' : 'live-window', tree: target === 'not-a-field' ? state.tree.replace('AXTextField focused', 'AXTextField').replace('AXButton "Preview"', 'AXButton focused "Preview"') : state.tree } }
      } else if (target === 'unfocused') {
        f.element.focused = false
        f.state.focused_element_token = 'another-field'
      } else if (target === 'not-a-field') {
        f.state.elements = [{ ...f.element, role: 'AXButton', label: 'Preview' }]
      }
      const result = provider === 'cua' ? await f.exec.computer(f.input) : await replayWorkflowComputer(f.rt, f.input, f.invoke)
      assert.equal(result.ok, false, `${provider} ${tool} ${target}`)
      const operations = provider === 'cua' ? f.calls.filter(call => ['typeText', 'pressKey'].includes(call.method)) : f.calls.filter(call => /__(?:type_text|press_key|hotkey)$/.test(call.name))
      assert.deepEqual(operations, [])
    }
  }
})

test('driver pointer actions need the same verified screenshot scope and pixel extent', async () => {
  for (const change of [
    { pid: 100 }, { window_id: 8 }, { screenshot_width: 400 }, { screenshot_height: 300 }, { screenshot_width: undefined },
    { screenshot_frame_valid: false }, { screenshot_frame_valid: undefined }, { screenshot_scale: 1 }, { screenshot_scale: undefined }, { window_bounds: { width: 401, height: 300 } },
  ]) {
    const f = driverFixture()
    f.input.actions = [{ tool: 'click', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture', width: 400, height: 300 }, screen: { width: 800, height: 600, scale: 2 }, point: { x: 20, y: 20 } }]
    f.setScreenshot({ pid: 99, window_id: 7, screenshot_width: 800, screenshot_height: 600, screenshot_scale: 2, screenshot_frame_valid: true, window_bounds: { width: 400, height: 300 }, ...change })
    const result = await replayWorkflowComputer(f.rt, f.input, f.invoke)
    assert.equal(result.ok, false)
    assert.equal(f.calls.some(call => call.name === 'cua_driver_native__click'), false)
  }
  const f = driverFixture()
  f.input.actions = [{ tool: 'click', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture', width: 400, height: 300 }, screen: { width: 800, height: 600, scale: 2 }, point: { x: 700, y: 500 } }]
  assert.equal((await replayWorkflowComputer(f.rt, f.input, f.invoke)).ok, true)
  assert.deepEqual(f.calls.at(-1).args, { pid: 99, window_id: 7, x: 700, y: 500 })
})

test('keyboard focus reports must agree and identify only one field', async () => {
  const native = fixture()
  native.input.actions = [{ tool: 'press_key', app: { bundleId: 'org.momo.WorkflowFixture' }, window: { title: 'Fixture' }, element: { role: 'AXTextField', label: 'Message', path: [] }, key: 'left' }]
  const read = native.handlers.getState
  native.handlers.getState = () => { const state = read(); return { ...state, tree: `${state.tree}\n  - [10] AXTextField focused "Other" value=""` } }
  assert.equal((await native.exec.computer(native.input)).ok, false)
  assert.equal(native.calls.some(call => call.method === 'pressKey'), false)
  for (const conflict of ['token', 'multiple', 'window']) {
    const f = driverFixture()
    f.input.actions = [{ ...native.input.actions[0] }]
    if (conflict === 'token') f.state.focused_element_token = 'different'
    if (conflict === 'multiple') f.state.elements.push({ ...f.element, element_index: 1, element_token: 'another', label: 'Other' })
    if (conflict === 'window') f.state.focused_window_id = 8
    assert.equal((await replayWorkflowComputer(f.rt, f.input, f.invoke)).ok, false)
    assert.equal(f.calls.some(call => call.name === 'cua_driver_native__press_key'), false)
  }
})
