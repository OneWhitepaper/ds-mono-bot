// Which computer tools exist and how much each call can touch. `kind` maps onto the
// Bot levels: view allows observe, background adds background, foreground adds
// foreground. A call nothing recognizes counts as foreground: better refused than
// silently let through.
export const PROVIDERS = { cua: 'cua', driver: 'cua-driver' }
export const KINDS = ['observe', 'background', 'foreground']

// The macOS provider's single `cua` tool dispatches on params.method. Pure reads and
// consent-gated selection need no lease. Explicit system input, activation, hover,
// the legacy system-pointer mouseMove and permission UI use the user's foreground.
// Other known input retains its application-directed classification.
const CUA_OBSERVE = new Set([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions',
  'screenshot', 'permissionStatus', 'applicationIcons',
])
const CUA_FOREGROUND = new Set(['activate', 'hover', 'requestPermission', 'openPermissionSettings'])
const CUA_SYSTEM_INPUT = new Set(['click', 'pressKey', 'sendKeyEvent', 'drag', 'mouseMove', 'toggleMouse'])
const CUA_BACKGROUND = new Set([
  'click', 'scroll', 'drag', 'setValue', 'selectText', 'invoke', 'performAction',
  'performSecondaryAction', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'show', 'launchApp',
])

// The Cua Driver provider serves one tool per method as `cua_driver_native__<name>`.
export const DRIVER_PREFIX = 'cua_driver_native__'
const DRIVER_OBSERVE = new Set([
  'list_apps', 'list_windows', 'get_window_state', 'get_accessibility_tree', 'verify_state',
  'parse_visual_regions', 'get_desktop_state', 'get_screen_size', 'get_cursor_position', 'zoom',
  'debug_window_info', 'get_browser_state', 'get_session', 'list_sessions', 'get_session_state',
  'get_agent_cursor_state', 'get_recording_state', 'get_config', 'check_permissions', 'health_report',
])
// Tools that exist to bring a window to the user or to take over the visible pointer.

// Raising windows and moving the visible cursor are foreground; so is session
// escalation. Anything the driver adds that MoMo bot does not know fails closed to
// foreground — never silently allowed.
const DRIVER_BACKGROUND = new Set([
  'launch_app', 'kill_app', 'set_window_frame', 'invoke_menu', 'click', 'double_click',
  'right_click', 'drag', 'type_text', 'press_key', 'hotkey', 'set_value', 'scroll',
  'clipboard_read', 'clipboard_write', 'page', 'browser_prepare', 'browser_navigate',
  'browser_click', 'browser_type', 'browser_dialog', 'browser_set_input_files',
  'browser_download', 'browser_pointer', 'start_recording', 'stop_recording',
  'replay_trajectory', 'install_ffmpeg', 'start_session', 'end_session', 'set_config',
])

// Classify one call. Returns undefined for a tool computer use does not own.
// `args` is the parsed tool-call arguments object (cua: {method, params}).
export function classify(name, args = {}) {
  if (name === 'cua') {
    const method = typeof args?.method === 'string' ? args.method : ''
    const kind = CUA_SYSTEM_INPUT.has(method) && args?.params?.useSystemInput === true ? 'foreground'
      : method === 'mouseMove'
      ? (args?.params?.useSystemPointer === true ? 'foreground' : 'background')
      : CUA_OBSERVE.has(method) ? 'observe'
        : CUA_FOREGROUND.has(method) ? 'foreground'
          : CUA_BACKGROUND.has(method) ? 'background' : 'foreground'
    return { provider: PROVIDERS.cua, kind, method }
  }
  if (typeof name === 'string' && name.startsWith(DRIVER_PREFIX)) {
    const method = name.slice(DRIVER_PREFIX.length)
    const kind = DRIVER_OBSERVE.has(method) ? 'observe'
      : args?.foreground === true || !DRIVER_BACKGROUND.has(method) ? 'foreground' : 'background'
    return { provider: PROVIDERS.driver, kind, method }
  }
  return undefined
}

// Whether a tool name belongs to a computer-use provider at all.
export const isComputerTool = name => classify(name, {}) !== undefined

// Driver calls these without an app target: lists and the agent's own
// session/config. Everything else must resolve the app it acts on; a call that
// cannot is refused before it can reach the desktop.
export const DRIVER_GLOBAL = new Set([
  'list_apps', 'list_windows', 'get_screen_size', 'get_cursor_position',
  'get_config', 'set_config', 'check_permissions', 'health_report',
  'get_session', 'list_sessions', 'get_session_state', 'get_recording_state',
  'get_agent_cursor_state',
  'start_session', 'end_session',
])

// Global listings that only return window metadata, so a pid filter needs no consent.
export const DRIVER_LISTINGS = new Set(['list_apps', 'list_windows'])

// Refused at every level: a Bot must not reconfigure the driver, and whole-screen
// capture/replay bypasses per-app consent and the protected list. The session
// lifecycle and the list/permission/health tools stay.
export const DRIVER_REFUSED = new Set([
  'set_config', 'start_recording', 'stop_recording', 'replay_trajectory', 'install_ffmpeg',
  'set_agent_cursor_enabled', 'set_agent_cursor_motion', 'set_agent_cursor_theme',
])

// A PTC root exposes only its program entry. Deny accepts future tool names, so
// these known provider bindings can be masked before that root publishes its SDK.
export const COMPUTER_TOOL_NAMES = Object.freeze(['cua', ...[...new Set([
  ...DRIVER_OBSERVE, ...DRIVER_BACKGROUND, ...DRIVER_REFUSED,
  'bring_to_front', 'move_cursor', 'escalate_session',
])].map(name => `${DRIVER_PREFIX}${name}`)])

// The kind a level admits. 'off' sees nothing; 'full' matches foreground and
// skips per-app prompts for non-protected apps.
export const LEVELS = ['off', 'view', 'background', 'foreground', 'full']
export function levelAllows(level, kind) {
  if (kind === 'observe') return LEVELS.indexOf(level) >= 1
  if (kind === 'background') return LEVELS.indexOf(level) >= 2
  return LEVELS.indexOf(level) >= 3
}
