import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createComputerRecorder } from '../src/host/workflows/computer-record.js'

function nativeRecorder() {
  const recorder = createComputerRecorder({ home: '/isolated-fixture', state: { prefs: {} } })
  const record = (id, method, params, value) => recorder.record('fixture', id, 'cua', { method, params }, { isError: false, value })
  record('app', 'getApp', { selector: 'org.momo.WorkflowFixture' }, { appHandle: 'app', name: 'Fixture', bundleId: 'org.momo.WorkflowFixture', running: true })
  record('state', 'getState', { appHandle: 'app', windowId: 'win' }, {
    appHandle: 'app', windowId: 'win', focusedWindowId: 'win', snapshotId: 'snapshot', truncated: false,
    windows: [{ windowId: 'win', title: 'Fixture', bounds: { width: 400, height: 300 } }],
    tree: 'AX scope=window offsets=UTF-16\n- AXWindow "Fixture"\n  - [message] AXTextField focused valueWritable=true "Message" = ""\n  - [preview] AXButton "Preview"',
  })
  record('shot', 'screenshot', { appHandle: 'app', windowId: 'win' }, { windowId: 'win', pixelWidth: 800, pixelHeight: 600 })
  return {
    recorder, record,
    action(method, params) {
      record('action', method, params, { dispatched: true })
      return recorder.layer({ sessionId: 'fixture' }, { tool: { nativeName: 'cua', itemId: 'action', input: JSON.stringify({ method, params }) } })
    },
  }
}

test('CUA recorder preserves explicit system input mode without adding a default', () => {
  for (const method of ['click', 'pressKey']) for (const mode of [true, false, undefined]) {
    const f = nativeRecorder()
    const params = { appHandle: 'app', ...(method === 'click' ? { windowId: 'win', x: 340, y: 250 } : { key: 'a' }), ...(mode === undefined ? {} : { useSystemInput: mode }) }
    const layer = f.action(method, params)
    assert.ok(layer.computer, layer.reason)
    const action = layer.computer.actions[0]
    assert.equal(action.useSystemInput, mode)
    assert.equal(Object.hasOwn(action, 'useSystemInput'), mode !== undefined)
    assert.equal(action.tool, method === 'click' ? 'click' : 'press_key')
  }
})

test('CUA recorder refuses malformed and misplaced system input options', () => {
  for (const mode of [null, 0, 1, 'true', undefined]) {
    const layer = nativeRecorder().action('click', { appHandle: 'app', windowId: 'win', x: 340, y: 250, useSystemInput: mode })
    assert.equal(layer.computer, undefined)
    assert.match(layer.reason, /option|system input/i)
  }
  for (const method of ['invoke', 'typeText', 'setValue', 'scroll']) {
    const params = { appHandle: 'app', ...(method === 'typeText' ? { text: 'safe text' } : { windowId: 'win', snapshotId: 'snapshot', elementId: 'preview' }), ...(method === 'setValue' ? { value: 'safe text' } : {}), ...(method === 'scroll' ? { deltaLinesX: 0, deltaLinesY: 1 } : {}), useSystemInput: true }
    const layer = nativeRecorder().action(method, params)
    assert.equal(layer.computer, undefined)
    assert.match(layer.reason, /option|system input/i)
  }
})

test('driver recorder refuses the native system input option', () => {
  const recorder = createComputerRecorder({ home: '/isolated-fixture', state: { prefs: {} } })
  const params = { pid: 99, window_id: 7, x: 20, y: 20, useSystemInput: true }
  recorder.record('fixture', 'click', 'cua_driver_native__click', params, { isError: false, value: { dispatched: true } })
  const layer = recorder.layer({ sessionId: 'fixture' }, { tool: { nativeName: 'cua_driver_native__click', itemId: 'click', input: JSON.stringify(params) } })
  assert.equal(layer.computer, undefined)
  assert.match(layer.reason, /option|system input/i)
})

test('driver point recording uses scoped screenshot pixels and refuses unverified geometry', () => {
  for (const geometry of ['valid', 'wrong-window', 'missing-size', 'invalid-frame', 'missing-scale']) {
    const rt = { home: '/isolated-fixture', state: { prefs: {} } }
    const recorder = createComputerRecorder(rt)
    const record = (id, method, args, value) => recorder.record('fixture', id, `cua_driver_native__${method}`, args, { isError: false, value })
    record('apps', 'list_apps', {}, { apps: [{ pid: 99, name: 'Fixture', bundle_id: 'org.momo.WorkflowFixture' }] })
    record('windows', 'list_windows', { pid: 99 }, { windows: [{ pid: 99, window_id: 7, title: 'Fixture', bounds: { width: 400, height: 300 } }] })
    record('state', 'get_window_state', { pid: 99, window_id: 7 }, { pid: 99, window_id: geometry === 'wrong-window' ? 8 : 7, screenshot_frame_valid: geometry !== 'invalid-frame', window_bounds: { width: 400, height: 300 }, ...(geometry === 'missing-scale' ? {} : { screenshot_scale: 2 }), ...(geometry === 'missing-size' ? {} : { screenshot_width: 800, screenshot_height: 600 }) })
    const args = { pid: 99, window_id: 7, x: geometry === 'valid' ? 700 : 20, y: geometry === 'valid' ? 500 : 20 }
    record('click', 'click', args, { dispatched: true })
    const layer = recorder.layer({ sessionId: 'fixture' }, { tool: { nativeName: 'cua_driver_native__click', itemId: 'click', input: JSON.stringify(args) } })
    if (geometry === 'valid') {
      assert.deepEqual(layer.computer?.actions[0].screen, { width: 800, height: 600, scale: 2 })
      assert.deepEqual(layer.computer.actions[0].point, { x: 700, y: 500 })
    } else {
      assert.equal(layer.computer, undefined)
      assert.match(layer.reason, /screenshot geometry/)
    }
  }
})
