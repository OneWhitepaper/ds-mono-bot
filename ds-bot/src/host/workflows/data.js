import { posix, win32 } from 'node:path'
import { WORKFLOW_MAX_BYTES, workflowSchema } from '../../shared/workflows/format.js'
import { redactSecretsInText } from '../../shared/workflows/redact.js'
import { isScriptWorkflow, scriptDefinitionSchema } from '../../shared/workflows/script-definition.js'

export const workflowError = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })

const MASK = '••••••'
const SECRET_KEY = /^(?:authorization|proxy[-_]?authorization|(?:set[-_]?)?cookie|credentials?|(?:access|refresh|auth|id)[-_]?token|token|api[-_]?key|client[-_]?secret|password|passphrase|private[-_]?key|secret)$/i
const SECRET_PATH = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.dsh(?:-[^\\/]*)?|\.netrc|\.npmrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)(?:[\\/]|$)/i
const UNSAFE_KEY = new Set(['__proto__', 'constructor', 'prototype'])
const REDACTED = /••••••|«redacted \d+ chars»/u

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) ?? 'null')

export function portableWorkflowShell(command) {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return false
  if (/\b(?:file|sqlite):\//i.test(command)) return false
  // Check local operands without treating the slash in a URL as a file path.
  // This is a portability filter, not a shell parser or a sandbox replacement.
  const local = command.replace(/(["'])[a-z][a-z0-9+.-]*:\/\/[^"'`\r\n]*\1/gi, '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>|;&()]+/gi, '')
  // Shell joins adjacent quoted and unquoted fragments into one operand.
  // Normalize only the inspection copy; saved and dispatched commands stay intact.
  const literal = local.replace(/\\([/ "'])/g, '$1').replaceAll('${PWD}', '$PWD').replace(/["']/g, '')
  if (/\b(?:file|sqlite):\//i.test(literal)) return false
  if (/(?:^|[\s"'`=<>|&;(),[\]{}])(?:[a-z]:[\\/]|\\\\)/i.test(literal)
    || /(?:^|[\s"'`])-[a-z](?:\/|[a-z]:[\\/]|\\\\)/i.test(literal)) return false
  if (/(?:^|[\s"'`=<>|&;(),[\]{}])\/[^\s"'`<>|&;(),[\]{}]/.test(literal)
    || /(?:^|[\s"'`=<>|&;(),[\]{}\\/])\.\.(?=$|[\s"'`=<>|&;(),[\]{}\\/])/.test(literal)
    || /(?:^|[\s"'`=<>|&;(),[\]{}])~[\w.-]*(?=$|[\\/\s"'`])/.test(literal)
    || /\$(?:\{(?:HOME|OLDPWD|USERPROFILE|HOMEDRIVE|HOMEPATH)\}|(?:HOME|OLDPWD|USERPROFILE|HOMEDRIVE|HOMEPATH)\b)/.test(literal)) return false
  for (const match of literal.matchAll(/(?:^|[;&|\n(])\s*(?:(?:then|do|else|builtin|command)\s+)*(?:cd|pushd)(?=$|[\s;|&)])([^;&|\n)]*)/g)) {
    const target = match[1].trim().replace(/^(?:(?:--|-L|-P)\s+)+/, '').replace(/^["']|["']$/g, '')
    if (!target || target.startsWith('-') || target.startsWith('/') || target.includes('`') || /\$(?!PWD\b|\{PWD\})/.test(target)) return false
  }
  return true
}

function redactText(rt, value) {
  const text = rt.redactSecrets?.(value) ?? value
  return redactSecretsInText(text)
    .replace(/([?&](?:access_token|refresh_token|token|api[_-]?key|password|signature|sig|x-amz-signature|x-amz-credential)=)[^&#\s"'<>]+/gi, `$1${MASK}`)
    .replace(/secret-ref:[0-9a-f]{32}/gi, MASK)
    .replace(/(\b(?:Cookie|Set-Cookie):[ \t]*)[^\r\n]+/gi, `$1${MASK}`)
}

export function workflowData(rt, value, { rejectSecrets = true, maxBytes = WORKFLOW_MAX_BYTES, redact = false } = {}) {
  let budget = 24_000
  function walk(node, level) {
    if (level > 32 || --budget < 0) throw workflowError('invalid', 'Workflow data is too deeply nested or contains too many values.')
    if (typeof node === 'string') {
      if (Buffer.byteLength(node) > maxBytes) throw workflowError('invalid', 'A workflow value is too large.')
      const clean = redactText(rt, node)
      if (rejectSecrets && (clean !== node || REDACTED.test(node))) throw workflowError('invalid', 'Remove credentials and redacted secrets from this workflow.')
      return redact ? clean : node
    }
    if (node === null || typeof node === 'boolean' || (typeof node === 'number' && Number.isFinite(node)) || node === undefined) return node
    if (Array.isArray(node)) return node.map(next => walk(next, level + 1))
    if (isRecord(node)) {
      const out = {}
      for (const [key, entry] of Object.entries(node)) {
        if (key.length > 240 || UNSAFE_KEY.has(key)) throw workflowError('invalid', 'A workflow contains an unsupported field name.')
        if (SECRET_KEY.test(key) && entry != null && entry !== '') {
          if (rejectSecrets) throw workflowError('invalid', 'Credentials cannot be saved in workflows.')
          if (redact) continue
        }
        const cleanKey = redactText(rt, key)
        if (cleanKey !== key) {
          if (rejectSecrets) throw workflowError('invalid', 'Credentials cannot be saved in workflow fields.')
          if (redact) continue
        }
        const clean = walk(entry, level + 1)
        if (clean !== undefined) out[key] = clean
      }
      return out
    }
    throw workflowError('invalid', 'Workflow values must be JSON.')
  }
  const clean = walk(value, 0)
  if (jsonBytes(clean) > maxBytes) throw workflowError('invalid', 'Workflow data is too large.')
  return clean
}

export function parseWorkflow(rt, value) {
  const clean = workflowData(rt, value)
  const parsed = (isScriptWorkflow(clean) ? scriptDefinitionSchema : workflowSchema).safeParse(clean)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw workflowError('invalid', `Invalid workflow${issue?.path?.length ? ` at ${issue.path.join('.')}` : ''}: ${issue?.message ?? 'check the steps and inputs.'}`)
  }
  const workflow = parsed.data
  if (isScriptWorkflow(workflow)) return workflow
  const knownSteps = new Set()
  function checkRefs(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(checkRefs)
    if (Object.hasOwn(node, '$arg') && !Object.hasOwn(workflow.args, node.$arg)) throw workflowError('invalid', 'A workflow step refers to an undefined input.')
    if (Object.hasOwn(node, '$step') && !knownSteps.has(node.$step)) throw workflowError('invalid', 'A workflow step refers to itself, an unknown step, or a later step.')
    if (typeof node.path === 'string' && node.path.split('.').some(part => UNSAFE_KEY.has(part))) throw workflowError('invalid', 'A workflow result reference uses an unsupported path.')
    Object.values(node).forEach(checkRefs)
  }
  for (const step of workflow.steps) {
    const reserved = step.kind === 'delegate' && step.tasks.find(task => UNSAFE_KEY.has(task.bot.name))
    if (reserved) throw workflowError('invalid', `The teammate name "${reserved.bot.name}" is reserved and cannot be saved in a workflow. Rename the teammate first.`)
    if (step.kind === 'shell' && (!portableWorkflowShell(step.run)
      || (step.cwd !== undefined && relativeWorkflowPath('/', step.cwd, { allowRoot: true }) === undefined))) {
      throw workflowError('invalid', 'Use relative workspace paths in a replayable shell step; keep other commands as a manual step.')
    }
    checkRefs(step)
    knownSteps.add(step.id)
  }
  return workflow
}

export function relativeWorkflowPath(cwd, path, { allowRoot = false, capture = false } = {}) {
  if (typeof cwd !== 'string' || !cwd || typeof path !== 'string' || !path.trim() || path.includes('\0') || SECRET_PATH.test(path) || /^~(?:[\\/]|$)/.test(path)) return undefined
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(cwd)
  const api = windows ? win32 : posix
  if (!api.isAbsolute(cwd) || cwd.includes('\0')) return undefined
  if (/^[a-z]:(?![\\/])/i.test(path)) return undefined
  if ((!windows && win32.isAbsolute(path) && !posix.isAbsolute(path))
    || (windows && win32.isAbsolute(path) && !/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path))) return undefined
  const absolute = api.isAbsolute(path)
  if (absolute && !capture) return undefined
  const rel = api.relative(cwd, api.resolve(cwd, path))
  if (!rel) return allowRoot ? '.' : undefined
  if (rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel) || SECRET_PATH.test(rel)) return undefined
  // File paths are passed back to the target Agent; never resolve them from the plugin process.
  return windows ? rel.replaceAll('\\', '/') : rel
}

export const safeWorkflowText = (rt, value, max = 400) => redactText(rt, String(value ?? '')).slice(0, max)
export const hasWorkflowSecret = (rt, text) => REDACTED.test(text) || redactText(rt, text) !== text
