// Recorder adapted from OpenMausBot server/skill-burger/desk.ts and desk-record.ts.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// DSH's public tool middleware supplies the actual approved call and result.
import { createHash } from 'node:crypto'
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { computerLabel } from '../../shared/workflows/computer.js'
import { classify } from '../computer/catalog.js'
import { appIdentity, computerIdentity, computerName, cuaTree, driverTree, identityElement, plainField, safeComputerAction } from './computer-target.js'
import { isRecord } from './data.js'

const LIMIT = 4 * 1024 * 1024
const canonical = value => Array.isArray(value) ? value.map(canonical) : isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
const fingerprint = args => createHash('sha256').update(JSON.stringify(canonical(args))).digest('hex')
const READER = Symbol('workflow-computer-recorder')
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const pos = value => number(value) > 0 ? value : undefined
const APP = new Set(['appHandle', 'windowId', 'snapshotId', 'elementId'])
const CUA_ARGS = {
  click: ['mouseButton', 'clickCount', 'modifiers', 'x', 'y', 'relative', 'normalized', 'useSystemInput'], invoke: [], setValue: ['value'],
  typeText: ['text'], pressKey: ['key', 'modifiers', 'useSystemInput'], scroll: ['x', 'y', 'relative', 'normalized', 'deltaLinesX', 'deltaLinesY'],
}
const DRIVER_ARGS = {
  click: ['button', 'count', 'modifier', 'x', 'y'], double_click: [], right_click: ['modifier'],
  set_value: ['value'], type_text: ['text'], press_key: ['key', 'modifiers'], hotkey: ['keys'], scroll: ['x', 'y', 'direction', 'amount', 'by'],
}

export function createComputerRecorder(rt) {
  const sessions = new Map()
  const entries = new Map()
  let bytes = 0
  const key = (sessionId, callId) => `${sessionId}\0${callId}`
  const enabled = () => workflowsEnabled(rt.state?.prefs)
  const clear = () => { sessions.clear(); entries.clear(); bytes = 0 }
  const session = id => {
    let value = sessions.get(id)
    if (!value) value = { apps: new Map(), windows: new Map(), trees: new Map(), shots: new Map(), focus: undefined }
    sessions.delete(id)
    sessions.set(id, value)
    while (sessions.size > 16) sessions.delete(sessions.keys().next().value)
    return value
  }
  const remember = (id, callId, value) => {
    const entryKey = key(id, callId)
    const old = entries.get(entryKey)
    if (old) bytes -= old.bytes
    entries.delete(entryKey)
    const size = Buffer.byteLength(JSON.stringify(value))
    if (size > 96_000) return
    entries.set(entryKey, { ...value, bytes: size })
    bytes += size
    while (bytes > LIMIT || entries.size > 2_000) {
      const oldest = entries.keys().next().value
      bytes -= entries.get(oldest).bytes
      entries.delete(oldest)
    }
  }
  function observe(memory, provider, method, args, value) {
    if (provider === 'cua') {
      if (method === 'getApp' && typeof value?.appHandle === 'string') memory.apps.set(value.appHandle, appIdentity(value))
      const handle = args.appHandle
      const windows = Array.isArray(value) && method === 'listWindows' ? value : value?.windows
      if (typeof handle === 'string' && Array.isArray(windows)) for (const win of windows) {
        if (typeof win?.windowId === 'string' && typeof win.title === 'string') memory.windows.set(`${handle}|${win.windowId}`, win)
      }
      if (method === 'getState') {
        memory.trees.delete(handle)
        if (value?.appHandle === handle && value.windowId === (args.windowId ?? null)) {
          const elements = cuaTree(value)
          if (elements) {
            memory.trees.set(handle, { ...value, tree: undefined, elements })
            const title = elements.find(item => item.role === 'AXWindow')?.label
            const win = memory.windows.get(`${handle}|${value.windowId}`)
            if (win && title) memory.windows.set(`${handle}|${value.windowId}`, { ...win, title })
          }
        }
      }
      if (method === 'screenshot' && value?.windowId === args.windowId && pos(value.pixelWidth) && pos(value.pixelHeight)) memory.shots.set(`${handle}|${args.windowId}`, { width: value.pixelWidth, height: value.pixelHeight })
      return
    }
    if (Array.isArray(value?.apps)) for (const app of value.apps) if (pos(app.pid)) memory.apps.set(app.pid, appIdentity(app))
    if (Array.isArray(value?.windows)) for (const win of value.windows) if (pos(win.window_id) && typeof win.title === 'string') memory.windows.set(win.window_id, win)
    if (method === 'get_window_state') {
      memory.trees.delete(args.window_id)
      const shotKey = `driver|${args.pid}|${args.window_id}`
      memory.shots.delete(shotKey)
      if (value?.pid === args.pid && value?.window_id === args.window_id) {
        const elements = driverTree(value)
        if (elements) memory.trees.set(args.window_id, { pid: value.pid, windowId: value.window_id, elements })
        const win = memory.windows.get(args.window_id)
        if (value.screenshot_frame_valid === true && pos(value.screenshot_width) && pos(value.screenshot_height) && pos(value.screenshot_scale) && win?.pid === args.pid && Math.round(value.window_bounds?.width) === Math.round(win.bounds?.width) && Math.round(value.window_bounds?.height) === Math.round(win.bounds?.height)) memory.shots.set(shotKey, { width: value.screenshot_width, height: value.screenshot_height, scale: value.screenshot_scale })
      }
    }
  }
  function actionOf(memory, provider, method, args) {
    const native = provider === 'cua'
    const kept = (native ? CUA_ARGS : DRIVER_ARGS)[method]
    const addressing = native ? APP : new Set(['pid', 'window_id', 'element_token', 'session', 'ui_tree_revision'])
    if (!kept || Object.keys(args).some(key => !addressing.has(key) && !kept.includes(key))) return { reason: 'This computer operation or one of its options cannot be repeated safely.' }
    if (Object.hasOwn(args, 'useSystemInput') && typeof args.useSystemInput !== 'boolean') return { reason: 'The recorded system input option must be a boolean.' }
    const handle = native ? args.appHandle : args.pid
    const tree = memory.trees.get(native ? handle : args.window_id)
    const windowId = native ? args.windowId ?? tree?.focusedWindowId ?? (memory.focus?.handle === handle ? memory.focus.windowId : undefined) : args.window_id
    const win = memory.windows.get(native ? `${handle}|${windowId}` : windowId)
    if (!win || (native && typeof windowId !== 'string') || (!native && win.pid !== args.pid)) return { reason: 'The action has no verified application window.' }
    const app = memory.apps.get(handle)
    const window = { title: win.title, ...(pos(win.bounds?.width) && pos(win.bounds?.height) ? { width: Math.round(win.bounds.width), height: Math.round(win.bounds.height) } : {}) }
    let target
    const token = native ? args.elementId : args.element_token
    if (token !== undefined) {
      if (typeof token !== 'string' || !tree || (native && (tree.snapshotId !== args.snapshotId || (tree.windowId !== null && tree.windowId !== windowId)))) return { reason: 'The action used an expired or different accessibility observation.' }
      target = identityElement(tree.elements, token)
      if (!target) return { reason: 'The recorded control is missing, unlabelled or ambiguous.' }
    }
    const keyboard = ['typeText', 'pressKey', 'type_text', 'press_key', 'hotkey'].includes(method)
    if (keyboard && !target) {
      const focused = tree?.elements?.filter(item => item.focused && plainField(item.role)) ?? []
      target = focused.length === 1 ? identityElement(tree.elements, focused[0].element_token) : memory.focus?.handle === handle && memory.focus?.windowId === windowId ? memory.focus.target : undefined
      if (!target) return { reason: 'The focused plain text field was not identified. Its typed input is not saved.' }
    }
    let tool = native ? ({ click: 'click', invoke: 'click', setValue: 'set_value', typeText: 'type_text', pressKey: 'press_key', scroll: 'scroll' })[method] : method
    const base = { tool, app, window, ...(native && ['click', 'invoke'].includes(method) ? { operation: method } : {}), ...(target ? { element: target.identity } : {}), ...(typeof args.useSystemInput === 'boolean' ? { useSystemInput: args.useSystemInput } : {}) }
    let action
    if (['click', 'double_click', 'right_click'].includes(tool)) {
      action = { ...base, ...(args.mouseButton ?? args.button ? { button: args.mouseButton ?? args.button } : {}), ...(args.clickCount ?? args.count ? { count: args.clickCount ?? args.count } : {}), ...(args.modifiers ?? args.modifier ? { modifiers: args.modifiers ?? args.modifier } : {}) }
    } else if (tool === 'set_value' || tool === 'type_text') action = { ...base, text: tool === 'set_value' ? args.value : args.text }
    else if (tool === 'press_key') action = { ...base, key: args.key, ...(args.modifiers ? { modifiers: args.modifiers } : {}) }
    else if (tool === 'hotkey') action = { ...base, keys: args.keys }
    else if (tool === 'scroll') {
      if (native && ((args.deltaLinesX !== 0 && args.deltaLinesY !== 0) || !number(args.deltaLinesX) && !number(args.deltaLinesY))) return { reason: 'Only one scroll direction can be repeated in a workflow action.' }
      action = { ...base, direction: native ? args.deltaLinesY ? args.deltaLinesY > 0 ? 'down' : 'up' : args.deltaLinesX > 0 ? 'right' : 'left' : args.direction, amount: native ? Math.abs(args.deltaLinesY || args.deltaLinesX) : args.amount ?? 1, ...(args.by ? { by: args.by } : {}) }
    }
    if (!action) return { reason: 'This computer operation cannot be repeated safely.' }
    if (args.x !== undefined || args.y !== undefined) {
      if (target || number(args.x) === undefined || number(args.y) === undefined || !window.width || !window.height) return { reason: 'The recorded pointer location has no reliable window geometry.' }
      const normalized = args.normalized === true || args.relative === true
      const screen = normalized ? undefined : memory.shots.get(native ? `${handle}|${windowId}` : `driver|${handle}|${windowId}`)
      if (!normalized && !screen) return { reason: 'The pointer location has no successful screenshot geometry.' }
      const size = normalized ? { width: 1000, height: 1000 } : screen
      if (args.x < 0 || args.y < 0 || args.x >= size.width || args.y >= size.height) return { reason: 'The recorded pointer location is outside the observed window.' }
      action = { ...action, point: { x: args.x, y: args.y }, ...(normalized ? { relative: true } : {}), ...(screen ? { screen } : {}) }
    }
    if (!target && !action.point) return { reason: 'The computer action has no stable element or checked pointer location.' }
    const reason = safeComputerAction(rt, action)
    if (reason) return { reason }
    memory.focus = ['click', 'double_click'].includes(tool) && plainField(target?.identity.role ?? '') ? { handle, windowId, target } : undefined
    return { action }
  }
  return {
    clear,
    begin(sessionId) { if (!enabled()) return clear(); sessions.delete(sessionId) },
    record(sessionId, callId, name, raw, result) {
      if (!enabled()) return clear()
      if (typeof sessionId !== 'string' || typeof callId !== 'string' || !computerName(name) || !isRecord(raw)) return
      const call = classify(name, raw)
      const args = call.provider === 'cua' ? raw.params : raw
      if (!isRecord(args)) return
      const memory = session(sessionId)
      const header = { name, fingerprint: fingerprint(raw), provider: call.provider, computerId: computerIdentity(rt) }
      if (result?.isError !== false) { memory.focus = undefined; remember(sessionId, callId, { ...header, reason: 'The computer call did not complete successfully.' }); return }
      const value = result.value
      if (call.kind === 'observe' || call.method === 'getApp') {
        observe(memory, call.provider, call.method, args, value)
        remember(sessionId, callId, { ...header, read: true })
      } else {
        const recorded = value?.dispatched === false || value?.refusal ? { reason: 'The computer refused or did not dispatch this action.' } : actionOf(memory, call.provider, call.method, args)
        remember(sessionId, callId, { ...header, ...recorded })
        memory.trees.delete(call.provider === 'cua' ? args.appHandle : args.window_id)
        if (!recorded.action) memory.focus = undefined
      }
    },
    layer(context, message) {
      const tool = message.tool
      if (!computerName(tool?.nativeName ?? tool?.name)) return undefined
      let args
      try { args = JSON.parse(tool.input) } catch { return { reason: 'The recorded computer arguments are unavailable.' } }
      const entry = entries.get(key(context.sessionId, tool.itemId))
      if (!entry || entry.name !== (tool.nativeName ?? tool.name) || entry.fingerprint !== fingerprint(args)) return { reason: 'The complete computer recording is unavailable. Perform this step yourself after checking the screen.' }
      if (entry.read) return { read: true }
      if (!entry.action) return { reason: entry.reason }
      const computer = { provider: entry.provider, computerId: entry.computerId, on: 'yourComputer', actions: [structuredClone(entry.action)] }
      return { computer, words: computerLabel(computer.actions, computer.on) }
    },
  }
}

export function installWorkflowComputerCapture(rt) {
  if (rt[READER]) return rt[READER]
  const recorder = createComputerRecorder(rt)
  rt[READER] = recorder
  rt.workflowComputerRecording = (context, message) => recorder.layer(context, message)
  rt.ctx.on('session/event', (session, event) => { if (event?.type === 'turn/start') recorder.begin(session.id) })
  rt.ctx.on('tools/execute', async function workflowComputerRecord(exec, next) {
    const result = await next()
    if (!exec.callId?.startsWith('momo-workflow-')) recorder.record(exec.agent?.session?.id ?? exec.agent?.id, exec.callId, exec.name, exec.arguments, result)
    return result
  })
  rt.ctx.on('dispose', () => recorder.clear())
  return recorder
}
