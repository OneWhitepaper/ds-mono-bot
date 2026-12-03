// DSH's public CUA observations are text trees. Keep only identities and safety
// flags; field values and native references never enter a saved workflow.
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { namesFinalAction, namesSecret } from './computer-words.js'
import { elementPath, treeElements, treeDegraded, wholeTree } from './computer-wire.js'
import { matchElement } from './computer-match.js'
import { hasWorkflowSecret, isRecord } from './data.js'

export const computerIdentity = rt => createHash('sha256').update(JSON.stringify([process.platform, hostname(), rt.home ?? 'momo'])).digest('hex')
export const computerName = name => name === 'cua' || name?.startsWith('cua_driver_native__')
export const plainField = role => /text ?field|text ?area|combo ?box|search ?field|^text$|^entry$/i.test(role) && !/secure|password/i.test(role)
const ROOT_ROLES = new Set(['AXWindow', 'AXApplication'])
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"'
const labelPattern = new RegExp(`(?:^| )(${QUOTED})(?= |$)`)
const fieldPattern = name => new RegExp(`(?:^| )${name}=(${QUOTED}|unavailable)(?= |$)`)
const valuePattern = new RegExp(` = (${QUOTED})(?= |$)`)
const decode = value => { try { return JSON.parse(value) } catch { return undefined } }

export function cuaTree(state) {
  if (!isRecord(state) || state.truncated !== false || state.hasUnreadableElements === true || typeof state.tree !== 'string' || state.tree.length > 256_000 || !state.tree.startsWith('AX scope=')) return undefined
  const rows = []
  const stack = []
  let ordinal = 0
  for (const line of state.tree.split('\n').slice(1)) {
    const row = /^( *)- (?:\[([^\]\s]{1,200})\] )?(AX\w+)(.*)$/.exec(line)
    if (!row) {
      if (!line.trim() || line.startsWith('The focused UI element is ') || line.startsWith('The selected text is ') || /Menu contents omitted/.test(line)) continue
      return undefined
    }
    if (row[1].length % 2) return undefined
    const depth = row[1].length / 2
    if (depth > stack.length) return undefined
    stack.length = depth
    const rest = row[4]
    const quote = rest.indexOf('"')
    const metadata = quote === -1 ? rest : rest.slice(0, quote)
    const labelled = labelPattern.exec(rest)
    const title = labelled && !/= *$/.test(rest.slice(0, labelled.index)) ? decode(labelled[1]) : undefined
    const label = title ?? decode(fieldPattern('description').exec(rest)?.[1]) ?? ''
    const value = fieldPattern('value').exec(rest)?.[1] ?? valuePattern.exec(rest)?.[1]
    const element = { element_index: ordinal++, ...(row[2] === undefined ? {} : { element_token: row[2] }), role: row[3], label, depth, ...(stack.at(-1) ? { parent_index: stack.at(-1).element_index } : {}), focused: /(?:^| )focused(?: |$)/.test(metadata), disabled: /(?:^| )disabled(?: |$)/.test(metadata), empty: value === '""', valueReadable: value !== undefined && value !== 'unavailable' }
    rows.push(element)
    if (rows.length > 1500) return undefined
    stack.push(element)
  }
  if (new Set(rows.map(row => row.element_token).filter(value => value !== undefined)).size !== rows.filter(row => row.element_token !== undefined).length) return undefined
  return rows
}

export function driverTree(state) {
  if (treeDegraded(state) || !wholeTree(state)) return undefined
  const elements = treeElements(state)
  if (!Array.isArray(elements) || elements.length > 1500) return undefined
  return elements.map(({ value, ...element }) => ({ ...element, empty: value === '', valueReadable: typeof value === 'string' }))
}

export function identityElement(elements, token) {
  const element = elements?.find(item => item.element_token === token)
  if (!element || !element.label || element.disabled) return undefined
  const path = elementPath(elements, element)
  if (!path) return undefined
  const identity = { role: element.role, label: element.label, path }
  const unique = matchElement(elements, identity)
  return unique.ok && unique.value.element_index === element.element_index ? { identity, live: element } : undefined
}

// Adapted from OpenMausBot saved-steps/rules.ts unsafeStep/flipsToggle.
export function unsafeComputerAction(action) {
  const element = action.element
  if (element && (/secure|password/i.test(element.role) || namesSecret(element.label) || element.path.some(part => namesSecret(part.slice(part.indexOf(':') + 1))))) return 'This action touches a password or other secret field, so its input is not saved.'
  const labels = [element?.label, action.window?.title, ...(element?.path ?? []).map(part => part.slice(part.indexOf(':') + 1))]
  if (['click', 'double_click', 'right_click', 'invoke_menu'].includes(action.tool) && [...labels, ...(action.menuPath ?? [])].some(namesFinalAction)) return 'This is a final action such as sending, payment or deletion. Complete it yourself after checking the screen.'
  if (['click', 'double_click', 'press_key'].includes(action.tool) && /check ?box|switch|toggle|radio|disclosure/i.test(element?.role ?? '')) return 'The recorded action toggles an unknown current state. Check it yourself.'
  const keys = (action.keys ?? [...(action.modifiers ?? []), ...(action.key ? action.key.split('+') : [])]).map(key => key.toLowerCase())
  if (keys.some(key => ['return', 'enter', 'kp_enter', 'keypad_enter', 'numpad_enter', 'delete', 'backspace', 'forwarddelete', 'forward_delete', 'del'].includes(key))) return 'This key can submit or delete content. Check and complete it yourself.'
  return undefined
}

export function safeComputerAction(rt, action) {
  const unsafe = unsafeComputerAction(action)
  if (unsafe) return unsafe
  if (hasWorkflowSecret(rt, JSON.stringify(action))) return 'The action includes a secret, so its input is not saved.'
  if (action.text !== undefined && (typeof action.text !== 'string' || action.text.length > 4_000 || /[\r\n\t]/.test(action.text))) return 'The typed input cannot be safely repeated as one plain field action.'
  if (action.text !== undefined && !plainField(action.element?.role ?? '')) return 'The input field could not be identified as a plain text field.'
  if (['type_text', 'press_key', 'hotkey'].includes(action.tool) && !plainField(action.element?.role ?? '')) return 'The keyboard target could not be identified as a plain text field.'
  if (!action.app?.bundleId && !action.app?.executablePath) return 'The provider did not identify a stable application.'
  return undefined
}

export function appIdentity(app) {
  if (!isRecord(app)) return undefined
  const bundleId = app.bundleId ?? app.bundle_id ?? app.id ?? app.authorization?.id
  const executablePath = app.authorization?.executablePath ?? app.executablePath ?? app.path
  if (!(typeof bundleId === 'string' && bundleId.trim()) && !(typeof executablePath === 'string' && executablePath.startsWith('/'))) return undefined
  return { ...(typeof bundleId === 'string' && bundleId.trim() ? { bundleId } : { executablePath }), ...(typeof (app.name ?? app.displayName ?? app.app_name) === 'string' ? { name: app.name ?? app.displayName ?? app.app_name } : {}) }
}

export function sameApp(left, right) {
  return Boolean(left && right && (left.bundleId ? left.bundleId === right.bundleId : !right.bundleId && left.executablePath === right.executablePath))
}

export function elementTarget(elements, identity) {
  const found = matchElement(elements, identity)
  if (!found.ok) return { ok: false, error: found.reason === 'ambiguous' ? 'More than one control matches the recorded target.' : 'The recorded control is no longer present.' }
  const live = elements.find(item => item.element_index === found.value.element_index)
  if (!live?.element_token || live.disabled) return { ok: false, error: 'The current control cannot be acted on.' }
  return { ok: true, live }
}

export const parentPath = (elements, element) => elementPath(elements, element)?.filter(part => !ROOT_ROLES.has(part.split(':', 1)[0]))
