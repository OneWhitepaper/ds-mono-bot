import { posix, win32 } from 'node:path'
import { redactSecretsForLog } from '../../shared/secret-mask.js'
import { resolveWorkflowContext, workflowDirectoryKey } from './context.js'

const MAX_PAGES = 16
const MAX_EVENTS = 12_000
const MAX_BYTES = 1024 * 1024
const MAX_TEXT = 64 * 1024
const TOOL_NAMES = { write: 'Write', edit: 'Edit', read: 'Read', bash: 'Bash', glob: 'Glob', grep: 'Grep', web_search: 'WebSearch', web_fetch: 'WebFetch' }
const SECRET_FIELD = /(?:password|passwd|secret|token|cookie|authorization|api[_-]?key|credential|private[_-]?key)/i
const error = (code, message) => Object.assign(new Error(message), { code: `workflow/${code}` })
const incomplete = () => error('incomplete-calls', 'The turn contains failed, missing or incomplete tool calls.')
const ownTool = name => /^(?:workflow(?:_|$)|save_workflow$)/.test(name)
const unsafeTool = name => /^(?:(?:request|read|write|list|delete|set|store|reveal|unlock|refresh)_secret(?:s|_|$)|secret(?:s|_|$)|api_(?:token|config)|(?:create|update|delete)_bot$|(?:create|update|delete)_group$|(?:set|grant|revoke)_(?:permission|credential)|capability_install|connector_(?:configure|authorize)|schedule_(?:create|edit|delete)|(?:install|remove)_plugin$)/i.test(name)
const replacement = event => event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : ''
const callIdOf = event => event.data?.callId ?? event.data?.message?.toolCallId ?? event.data?.message?.source?.callId

function sanitizer(rt) {
  let redacted = false
  const hidden = value => { redacted = true; return `«redacted ${String(value).length} chars»` }
  const string = value => {
    if (value.length > MAX_TEXT) throw error('capture-limit', 'A captured field exceeds the workflow capture limit.')
    let clean = typeof rt.redactSecrets === 'function' ? rt.redactSecrets(value) : value
    clean = redactSecretsForLog(clean)
    clean = clean.replace(/\b((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n]+/gi, (_match, prefix) => `${prefix}••••••`)
    clean = clean.replace(/\b((?:[\w.-]*(?:password|passwd|secret|token|api[_-]?key)[\w.-]*)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;]+)/gi, (_match, prefix) => `${prefix}••••••`)
    if (clean !== value) {
      redacted = true
      clean = clean.replace(/\[(?:hidden|redacted[^\]]*)\]/gi, '••••••')
      if (!clean.includes('••••••') && !clean.includes('«redacted ')) clean = hidden(clean)
    }
    return clean
  }
  const json = (value, depth = 0) => {
    if (depth > 16) throw error('capture-limit', 'Tool arguments are nested too deeply to capture safely.')
    if (typeof value === 'string') return string(value)
    if (Array.isArray(value)) return value.map(item => json(item, depth + 1))
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_FIELD.test(key) && item != null && item !== '' ? hidden(typeof item === 'object' ? JSON.stringify(item) : item) : json(item, depth + 1)]))
    return value
  }
  return { string, json, get redacted() { return redacted } }
}

function relativePath(path, context) {
  if (typeof path !== 'string' || path.includes('\0')) throw error('scope-changed', 'A tool path cannot be bound to the source working directory.')
  const api = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(context.cwd) ? win32 : posix
  // A path from a different OS or drive cannot become relative on this host.
  if (api === posix && win32.isAbsolute(path) && !posix.isAbsolute(path)) throw error('scope-changed', 'A tool path belongs to another workspace.')
  const target = api.resolve(context.cwd, path)
  const relative = api.relative(workflowDirectoryKey(context.cwd), workflowDirectoryKey(target))
  if (relative === '..' || relative.startsWith(`..${api.sep}`) || api.isAbsolute(relative)) throw error('scope-changed', 'A tool path leaves the source working directory.')
  return relative.replaceAll('\\', '/') || '.'
}

function argumentsOf(call, context) {
  let args
  try { args = typeof call.args === 'string' ? JSON.parse(call.args) : structuredClone(call.args) } catch { throw incomplete() }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw incomplete()
  for (const field of ['sandbox_permissions', 'sandboxPermissions', 'prefix_rule', 'prefixRule', 'justification']) delete args[field]
  if (['write', 'read', 'edit'].includes(call.name)) {
    for (const field of ['path', 'file_path', 'filePath']) if (args[field] !== undefined) args[field] = relativePath(args[field], context)
    if (call.name === 'write' && args.file_path === undefined && typeof args.path === 'string') args.file_path = args.path
  }
  if (call.name === 'bash') {
    const cwd = args.workdir ?? args.cwd ?? context.cwd
    args.cwd = relativePath(cwd, context)
    if (args.workdir !== undefined) args.workdir = args.cwd
  }
  return args
}

async function readTurn(rt, sessionId, requestedTurn, signal) {
  if (requestedTurn !== undefined && requestedTurn !== 'latest' && (!Number.isSafeInteger(requestedTurn) || requestedTurn < 1)) throw error('invalid-turn', 'Choose a positive completed turn number.')
  if (typeof rt.sessionEndpoint !== 'function') throw error('capture-unsupported', 'Public session history is unavailable on this host.')
  let beforeSeq
  let throughSeq
  let collected = []
  let count = 0
  let bytes = 0
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    signal?.throwIfAborted()
    const page = await rt.sessionEndpoint('page', { sessionId, maxMessages: 100, ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(throughSeq === undefined ? {} : { throughSeq }) }, signal)
    throughSeq ??= page?.cursor
    if (!Number.isSafeInteger(throughSeq) || !Array.isArray(page?.records)) throw error('history-gap', 'The source history has no reliable event boundary.')
    const events = page.records.map(record => record.event)
    if (beforeSeq === undefined && events.length > 0 && events.at(-1)?.seq !== throughSeq) throw error('history-gap', 'The latest history page does not reach its committed boundary.')
    if (events.length === 0 && page.hasMore) throw error('history-gap', 'The source history stopped before the selected turn.')
    count += events.length
    bytes += Buffer.byteLength(JSON.stringify(events))
    if (count > MAX_EVENTS || bytes > MAX_BYTES) throw error('capture-limit', 'The source turn is too large to capture safely.')
    for (let i = 0; i < events.length; i++) {
      if (!Number.isSafeInteger(events[i]?.seq) || events[i].seq > throughSeq || (beforeSeq !== undefined && events[i].seq >= beforeSeq)
        || (i > 0 && events[i].seq !== events[i - 1].seq + 1)) throw error('history-gap', 'The source history has missing or reordered events.')
    }
    if (events.length > 0 && collected.length > 0 && events.at(-1).seq + 1 !== collected[0].seq) throw error('history-gap', 'The source history has a gap between pages.')
    collected = [...events, ...collected]
    const ending = collected.findLast(item => item.type === 'turn/end' && (requestedTurn === undefined || requestedTurn === 'latest' || item.data?.turn === requestedTurn))
    if (ending !== undefined) {
      if (ending.data?.reason?.kind !== 'completed') throw error('incomplete-turn', 'Only a successfully completed turn can become a workflow.')
      const turnNumber = ending.data?.turn
      if (!Number.isSafeInteger(turnNumber) || turnNumber < 1) throw error('incomplete-turn', 'The completed turn has no reliable identity.')
      const from = collected.findLastIndex(item => item.type === 'turn/start' && item.data?.turn === turnNumber && item.seq < ending.seq)
      if (from !== -1) {
        const selected = collected.filter(item => item.seq >= collected[from].seq && item.seq <= ending.seq)
        if (selected.slice(1, -1).some(item => item.type === 'turn/start' || item.type === 'turn/end')) throw error('incomplete-turn', 'The selected turn boundaries are inconsistent.')
        if (collected.some(item => item.seq >= selected[0].seq && item.type === 'working-directory/change')) throw error('scope-changed', 'The working directory changed during or after this turn.')
        return { events: selected, turn: turnNumber }
      }
    }
    if (!page.hasMore || events.length === 0) throw error('incomplete-turn', 'The full completed turn could not be found in session history.')
    beforeSeq = events[0].seq
  }
  throw error('capture-limit', 'The selected turn exceeds the workflow history page limit.')
}

function messagesOf(events, context, clean) {
  const messages = []
  const calls = new Map()
  const children = new Map()
  let userCount = 0
  for (const event of events) {
    if (replacement(event)) continue
    const data = event.data ?? {}
    if ((event.type === 'request/context' && (data.provider ?? '').startsWith('local-'))
      || (event.type === 'assistant/message' && (data.message?.source?.provider ?? '').startsWith('local-'))) throw error('capture-unsupported', 'This turn used a local Agent whose tool details cannot be fully captured.')
    if (event.type === 'user/message' && data.source?.kind === 'user') {
      const value = textOf(data.content)
      if (value.trim()) { messages.push({ id: `${context.sessionId}:${event.seq}`, role: 'user', kind: 'text', text: clean.string(value) }); userCount++ }
    } else if (event.type === 'assistant/message') {
      const value = textOf(data.message?.content)
      if (value.trim()) messages.push({ id: `${context.sessionId}:${event.seq}`, role: 'bot', kind: 'text', text: clean.string(value) })
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const ptc = event.type === 'tool/ptc-dispatch-start'
      const id = ptc ? data.subCallId : data.callId
      if (typeof id !== 'string' || !id || typeof data.name !== 'string' || calls.has(id)) throw incomplete()
      if (unsafeTool(data.name)) throw error('unsafe-tool', 'This turn includes account, credential or team administration that cannot become a workflow.')
      const parentId = ptc ? data.parentCallId ?? data.rootCallId : undefined
      if (ptc && (typeof parentId !== 'string' || !calls.has(parentId))) throw incomplete()
      const entry = { id, name: data.name, args: data.arguments ?? {}, ptc, parentId, seq: event.seq, result: undefined }
      calls.set(id, entry)
      if (parentId) children.set(parentId, (children.get(parentId) ?? 0) + 1)
      if (!ownTool(entry.name) && entry.name !== 'run_code') {
        const tool = { name: TOOL_NAMES[entry.name] ?? entry.name, nativeName: entry.name, itemId: id, input: JSON.stringify(clean.json(argumentsOf(entry, context))) }
        entry.message = { id: `${context.sessionId}:${event.seq}`, role: 'bot', kind: 'activity', tool }
        messages.push(entry.message)
      }
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const ptc = event.type === 'tool/ptc-dispatch'
      const id = ptc ? data.subCallId : callIdOf(event)
      const entry = calls.get(id)
      if (!entry || entry.ptc !== ptc || entry.result !== undefined || data.isError === true || data.ok === false || data.error !== undefined || data.message?.isError === true) throw incomplete()
      if (ptc && data.parentCallId !== undefined && data.parentCallId !== entry.parentId) throw incomplete()
      entry.result = event.seq
      if (entry.message) {
        const output = textOf(data.message?.content ?? data.content)
        entry.message.tool.output = clean.string(output)
        entry.message.tool.ok = true
      }
    }
  }
  if ([...calls.values()].some(call => call.result === undefined || (call.name === 'run_code' && !children.has(call.id)))) throw incomplete()
  if (!userCount || !messages.some(message => message.tool)) throw error('no-actions', 'This turn has no complete user-requested tool actions to capture.')
  return messages
}

export async function captureWorkflowTurn(rt, context, { turn, signal } = {}) {
  signal ??= AbortSignal.timeout(30_000)
  const current = await resolveWorkflowContext(rt, context?.sessionId, { signal })
  const check = verified => {
    if (verified.ownerKey !== context.ownerKey || verified.scopeKey !== context.scopeKey || verified.logicalAddress !== context.logicalAddress) throw error('stale-context', 'The source session ownership or working directory changed.')
    if (!verified.captureSupported || context.captureSupported === false) throw error('capture-unsupported', 'This local Agent does not expose complete tool-call details for workflow capture.')
  }
  check(current)
  if (rt.readOnly?.() !== undefined) throw error('read-only', 'Workflow capture is unavailable in a read-only host.')
  const captured = await readTurn(rt, current.sessionId, turn, signal)
  const clean = sanitizer(rt)
  const messages = messagesOf(captured.events, current, clean)
  check(await resolveWorkflowContext(rt, current.sessionId, { signal }))
  signal?.throwIfAborted()
  return {
    sessionId: current.sessionId, ownerKey: current.ownerKey, logicalAddress: current.logicalAddress,
    scopeKey: current.scopeKey, cwd: current.cwd, turn: captured.turn, messages, redacted: clean.redacted,
    startedAt: captured.events[0].time, finishedAt: captured.events.at(-1).time,
    firstSeq: captured.events[0].seq, lastSeq: captured.events.at(-1).seq,
  }
}
