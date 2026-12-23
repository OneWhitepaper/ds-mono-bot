// Target resolution and geometry checks adapted from OpenMausBot
// server/skill-burger/computer-step.ts and server/saved-steps/resolve.ts.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
// Every lookup and action uses the target Agent's public DSH tool pipeline.
import { workflowsEnabled } from '../../shared/workflows/feature.js'
import { computerActionProblem } from '../../shared/workflows/format.js'
import { appIdentity, computerIdentity, cuaTree, driverTree, elementTarget, plainField, safeComputerAction, sameApp } from './computer-target.js'
import { matchApp, matchWindow } from './computer-match.js'

const denied = error => ({ ok: false, error })
const only = (list, word) => list.length === 1 ? { ok: true, value: list[0] } : denied(list.length ? `More than one ${word} matches the recorded target.` : `The recorded ${word} is no longer available.`)
const focusedField = (elements, live, reported) => {
  const focused = elements.filter(element => element.focused === true && plainField(element.role))
  return (reported === undefined || reported === live.element_token) && focused.length <= 1 && focused.every(element => element.element_token === live.element_token) && (focused.length === 1 || reported === live.element_token)
}

export function workflowComputerReason(rt, step) {
  if (!workflowsEnabled(rt.state?.prefs)) return 'Workflows are turned off.'
  if ((rt.computerView?.().enabled ?? rt.state?.computer?.enabled) !== true) return 'Computer use is turned off.'
  if (step.on !== 'yourComputer') return 'This computer is not available through the current provider.'
  if (step.computerId !== computerIdentity(rt)) return 'This workflow was recorded on a different computer or profile.'
  return undefined
}

async function nativeTarget(action, call, signal) {
  const apps = await call('cua', { method: 'listApps', params: {} }, signal)
  if (!apps.ok) return apps
  if (!Array.isArray(apps.output) || apps.output.some(app => !app || (typeof app.id !== 'string' && typeof app.bundleId !== 'string' && typeof app.identity !== 'string') || (typeof app.displayName !== 'string' && typeof app.name !== 'string') || typeof app.isRunning !== 'boolean')) return denied('The computer returned an unreadable application list.')
  const matching = apps.output.filter(app => app.isRunning && (action.app.bundleId ? (app.id ?? app.bundleId) === action.app.bundleId : app.identity === action.app.executablePath))
  const selected = only(matching, 'application')
  if (!selected.ok) return selected
  const selector = selected.value.identity ?? selected.value.id ?? selected.value.bundleId
  if (typeof selector !== 'string' || !selector) return denied('The current application has no selector.')
  const opened = await call('cua', { method: 'getApp', params: { selector } }, signal)
  if (!opened.ok) return opened
  const app = opened.output
  if (!sameApp(appIdentity(app), action.app) || typeof app.appHandle !== 'string' || app.running !== true) return denied('The selected application identity changed.')
  const windows = await call('cua', { method: 'listWindows', params: { appHandle: app.appHandle } }, signal)
  if (!windows.ok) return windows
  if (!Array.isArray(windows.output) || windows.output.some(win => !win || typeof win.windowId !== 'string' || typeof win.title !== 'string')) return denied('The computer returned an unreadable window list.')
  if (new Set(windows.output.map(win => win.windowId)).size !== windows.output.length) return denied('The computer returned duplicate window identifiers.')
  const candidates = windows.output.filter(win => win.title && win.title === action.window?.title)
  const observed = new Map()
  // macOS with Accessibility but no Screen Recording supplies blank CG titles.
  // Read every visible untitled candidate through the same public app scope.
  {
    const unknown = windows.output.filter(win => !win.title && win.isOnScreen === true)
    if (unknown.length > 20) return denied('Too many untitled windows need to be checked. Select the target yourself.')
    for (const candidate of unknown) {
      const read = await call('cua', { method: 'getState', params: { appHandle: app.appHandle, windowId: candidate.windowId } }, signal)
      if (!read.ok) return read
      if (read.output?.appHandle !== app.appHandle || read.output.windowId !== candidate.windowId) return denied('The computer answered for a different window.')
      const tree = cuaTree(read.output)
      if (!tree) return denied('A candidate window could not be read completely and reliably.')
      const roots = tree.filter(item => item.role === 'AXWindow')
      if (roots.length === 1 && roots[0].label === action.window?.title) { candidates.push(candidate); observed.set(candidate.windowId, read.output) }
    }
  }
  const window = only(candidates, 'window')
  if (!window.ok) return window
  const win = window.value
  const params = { appHandle: app.appHandle, windowId: win.windowId }
  const observation = observed.has(win.windowId) ? { ok: true, output: observed.get(win.windowId) } : await call('cua', { method: 'getState', params }, signal)
  if (!observation.ok) return observation
  const state = observation.output
  if (state?.appHandle !== app.appHandle || state.windowId !== win.windowId || typeof state.snapshotId !== 'string') return denied('The computer answered for a different application or window.')
  const elements = cuaTree(state)
  if (!elements) return denied('The window could not be read completely and reliably.')
  const roots = elements.filter(item => item.role === 'AXWindow')
  if (roots.length !== 1 || roots[0].label !== action.window?.title) return denied('The observed window title no longer matches the recorded target.')
  let target
  if (action.element) {
    target = elementTarget(elements, action.element)
    if (!target.ok) return target
    if (['set_value', 'type_text'].includes(action.tool) && (!target.live.valueReadable || !target.live.empty)) return denied('The field already holds text or its current contents cannot be checked. Check it yourself before replacing it.')
    if (['type_text', 'press_key', 'hotkey'].includes(action.tool) && (!focusedField(elements, target.live) || state.focusedWindowId !== win.windowId)) return denied('The recorded field is no longer focused. Check the screen before typing.')
  }
  if (action.point) {
    const size = win.bounds
    if (!size || Math.round(size.width) !== action.window.width || Math.round(size.height) !== action.window.height) return denied('The target window size changed, so the recorded pointer location would land elsewhere.')
    if (action.relative !== true) {
      const screenshot = await call('cua', { method: 'screenshot', params }, signal)
      if (!screenshot.ok) return screenshot
      if (screenshot.output?.windowId !== win.windowId || screenshot.output.pixelWidth !== action.screen?.width || screenshot.output.pixelHeight !== action.screen?.height) return denied('The screenshot geometry changed, so the recorded pointer location cannot be trusted.')
    }
    const extent = action.relative === true ? { width: 1000, height: 1000 } : action.screen
    if (!extent || action.point.x < 0 || action.point.y < 0 || action.point.x >= extent.width || action.point.y >= extent.height) return denied('The pointer location is outside the observed window.')
  }
  const element = target ? { snapshotId: state.snapshotId, elementId: target.live.element_token } : {}
  const point = action.point ? { x: action.point.x, y: action.point.y, ...(action.relative ? { normalized: true } : {}) } : {}
  const pointer = { ...(action.button ? { mouseButton: action.button } : {}), ...(action.count ? { clickCount: action.count } : {}), ...(action.modifiers?.length ? { modifiers: action.modifiers } : {}) }
  const systemInput = typeof action.useSystemInput === 'boolean' ? { useSystemInput: action.useSystemInput } : {}
  // Native keyboards operate at app scope. The focused window and field above
  // are checked immediately before dispatch; no stale element is sent as input.
  const keyboard = { appHandle: app.appHandle }
  switch (action.tool) {
    case 'click': return { ok: true, tool: 'cua', args: { method: action.operation ?? 'click', params: { ...params, ...element, ...point, ...(action.operation === 'invoke' ? {} : { ...pointer, ...systemInput }) } } }
    case 'double_click': return { ok: true, tool: 'cua', args: { method: 'click', params: { ...params, ...element, ...point, ...pointer, clickCount: 2 } } }
    case 'right_click': return { ok: true, tool: 'cua', args: { method: 'click', params: { ...params, ...element, ...point, ...pointer, mouseButton: 'right' } } }
    case 'set_value': return { ok: true, tool: 'cua', args: { method: 'setValue', params: { ...params, ...element, value: action.text } } }
    case 'type_text': return { ok: true, tool: 'cua', args: { method: 'typeText', params: { ...keyboard, text: action.text } } }
    case 'press_key': return { ok: true, tool: 'cua', args: { method: 'pressKey', params: { ...keyboard, key: action.key, ...(action.modifiers ? { modifiers: action.modifiers } : {}), ...systemInput } } }
    case 'hotkey': return { ok: true, tool: 'cua', args: { method: 'pressKey', params: { ...keyboard, key: action.keys.at(-1), modifiers: action.keys.slice(0, -1) } } }
    case 'scroll': return { ok: true, tool: 'cua', args: { method: 'scroll', params: { ...params, ...point, deltaLinesX: ['left', 'right'].includes(action.direction) ? (action.direction === 'left' ? -1 : 1) * (action.amount ?? 1) : 0, deltaLinesY: ['up', 'down'].includes(action.direction) ? (action.direction === 'up' ? -1 : 1) * (action.amount ?? 1) : 0 } } }
    default: return denied('The current computer provider cannot repeat this operation.')
  }
}

async function driverTarget(action, call, signal) {
  const invoke = (method, args) => call(`cua_driver_native__${method}`, args, signal)
  const apps = await invoke('list_apps', {})
  if (!apps.ok) return apps
  const app = matchApp(apps.output?.apps, action.app)
  if (!app.ok) return denied(app.reason === 'ambiguous' ? 'More than one application matches the target.' : 'The recorded application is not running.')
  if (!sameApp(appIdentity(apps.output.apps.find(item => item.pid === app.value)), action.app)) return denied('The selected application identity changed.')
  const windows = await invoke('list_windows', { pid: app.value, on_screen_only: false })
  if (!windows.ok) return windows
  const window = matchWindow(windows.output?.windows, app.value, action.window)
  if (!window.ok) return denied(window.reason === 'ambiguous' ? 'More than one window matches the target.' : 'The recorded window is no longer available.')
  const args = { pid: app.value, window_id: window.value }
  const state = await invoke('get_window_state', { ...args, include_screenshot: false, tree_format: 'elements' })
  if (!state.ok) return state
  if (state.output?.pid !== app.value || state.output?.window_id !== window.value) return denied('The computer answered for a different window.')
  const elements = driverTree(state.output)
  if (!elements) return denied('The window could not be read completely and reliably.')
  if (action.element) {
    const element = elementTarget(elements, action.element)
    if (!element.ok) return element
    args.element_token = element.live.element_token
    if (['set_value', 'type_text'].includes(action.tool) && (!element.live.valueReadable || !element.live.empty)) return denied('The field already holds text or cannot be checked. Check it yourself before replacing it.')
    if (['type_text', 'press_key', 'hotkey'].includes(action.tool) && (!focusedField(elements, element.live, state.output.focused_element_token) || (state.output.focused_window_id !== undefined && state.output.focused_window_id !== window.value))) return denied('The recorded field is no longer focused. Check the screen before typing.')
  }
  if (action.point) {
    const win = windows.output.windows.find(item => item.window_id === window.value)
    if (action.relative || !action.screen || !(action.screen.scale > 0)) return denied('The recorded driver pointer location has no verified screenshot geometry.')
    if (Math.round(win.bounds?.width) !== action.window.width || Math.round(win.bounds?.height) !== action.window.height) return denied('The recorded pointer location no longer matches the window geometry.')
    const screenshot = await invoke('get_window_state', { ...args, include_accessibility_tree: false })
    if (!screenshot.ok) return screenshot
    const frame = screenshot.output
    if (frame?.pid !== app.value || frame.window_id !== window.value || frame.screenshot_frame_valid !== true || frame.screenshot_width !== action.screen.width || frame.screenshot_height !== action.screen.height || frame.screenshot_scale !== action.screen.scale || Math.round(frame.window_bounds?.width) !== action.window.width || Math.round(frame.window_bounds?.height) !== action.window.height) return denied('The screenshot scope or geometry changed, so the recorded pointer location cannot be trusted.')
    if (action.point.x < 0 || action.point.y < 0 || action.point.x >= action.screen.width || action.point.y >= action.screen.height) return denied('The pointer location is outside the observed window.')
    Object.assign(args, action.point)
  }
  switch (action.tool) {
    case 'click': Object.assign(args, action.button ? { button: action.button } : {}, action.count ? { count: action.count } : {}, action.modifiers ? { modifier: action.modifiers } : {}); break
    case 'double_click': case 'right_click': break
    case 'set_value': args.value = action.text; break
    case 'type_text': args.text = action.text; break
    case 'press_key': Object.assign(args, { key: action.key }, action.modifiers ? { modifiers: action.modifiers } : {}); break
    case 'hotkey': args.keys = action.keys; break
    case 'scroll': Object.assign(args, { direction: action.direction, amount: action.amount ?? 1 }, action.by ? { by: action.by } : {}); break
    default: return denied('The current computer provider cannot repeat this operation.')
  }
  return { ok: true, tool: `cua_driver_native__${action.tool}`, args }
}

export async function replayWorkflowComputer(rt, input, invoke) {
  const stop = (done, error) => ({ ok: false, done, error })
  const call = async (name, args, signal) => {
    const reason = workflowComputerReason(rt, input)
    if (reason || signal?.aborted) return denied(reason ?? 'The run was stopped.')
    return invoke(name, signal, args)
  }
  for (const [index, action] of input.actions.entries()) {
    const reason = workflowComputerReason(rt, input) ?? computerActionProblem(action, input.on, input.provider) ?? safeComputerAction(rt, action)
    if (reason) return stop(index, reason)
    const target = await (input.provider === 'cua' ? nativeTarget : driverTarget)(action, call, input.signal)
    if (!target.ok) return stop(index, target.error)
    const result = await call(target.tool, target.args, input.signal)
    if (!result.ok) return stop(index, result.error)
    if (result.output?.dispatched === false || result.output?.refusal) return stop(index, 'The computer refused or did not dispatch this action. Verify its outcome before continuing.')
    input.completed?.(index + 1)
  }
  return { ok: true, output: { actions: input.actions.length } }
}
