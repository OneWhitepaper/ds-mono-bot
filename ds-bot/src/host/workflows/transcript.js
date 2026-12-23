import { posix, win32 } from 'node:path'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { redactSecretsForLog } from '../../shared/secret-mask.js'
import { rootedAccessPath } from '../safe-file.js'
import { resolveWorkflowContext, workflowDirectoryKey } from './context.js'

const MAX_PAGES = 16
const MAX_EVENTS = 12_000
const MAX_BYTES = 1024 * 1024
const MAX_TEXT = 64 * 1024
const TOOL_NAMES = { write: 'Write', edit: 'Edit', read: 'Read', bash: 'Bash', glob: 'Glob', grep: 'Grep', web_search: 'WebSearch', web_fetch: 'WebFetch' }
const SECRET_FIELD = /(?:password|passwd|secret|token|cookie|authorization|api[_-]?key|credential|private[_-]?key)/i
const error = (code, message) => Object.assign(new Error(message), { code: `workflow/${code}` })
const incomplete = () => error('incomplete-calls', 'The turn contains failed, missing or incomplete tool calls.')
const ownTool = name => /(?:^|__)(?:workflow(?:_|$)|(?:save|run|read)_workflow$|list_workflows$)/.test(name)
const unsafeTool = name => /^(?:(?:request|read|write|list|delete|set|store|reveal|unlock|refresh)_secret(?:s|_|$)|secret(?:s|_|$)|api_(?:token|config)|(?:create|update|delete)_bot$|(?:create|update|delete)_group$|delete_section$|(?:set|grant|revoke)_(?:permission|credential)|capability_install|connector_(?:configure|authorize)|(?:group_)?schedule_(?:create|edit|delete)|(?:install|remove)_plugin$)/i.test(name)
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

const leavesRoot = (api, path) => path === '..' || path.startsWith(`..${api.sep}`) || api.isAbsolute(path)

async function checkPathSegments(root, relative, api) {
  let at = root
  const segments = relative.split(api.sep).filter(part => part && part !== '.')
  for (let index = 0; index < segments.length; index++) {
    at = api.join(at, segments[index])
    let info
    try { info = await lstat(at) } catch (failure) {
      // Deleted outputs and not-yet-created suffixes remain portable; existing
      // links below the authorized root must never be resolved into another path.
      if (failure.code === 'ENOENT') return
      throw error('scope-changed', 'A tool path cannot be verified inside the source working directory.')
    }
    const linked = info.isSymbolicLink() || (process.platform === 'win32' && await readlink(at).then(() => true, () => false))
    if (linked || (index < segments.length - 1 && !info.isDirectory())) throw error('scope-changed', 'A tool path leaves the source working directory.')
  }
}

async function relativePath(path, context) {
  if (typeof path !== 'string' || path.includes('\0')) throw error('scope-changed', 'A tool path cannot be bound to the source working directory.')
  const api = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(context.cwd) ? win32 : posix
  // A path from a different OS or drive cannot become relative on this host.
  if (api === posix && win32.isAbsolute(path) && !posix.isAbsolute(path)) throw error('scope-changed', 'A tool path belongs to another workspace.')
  const target = api.resolve(context.cwd, path)
  let root = context.cwd
  let relative = api.relative(workflowDirectoryKey(root), workflowDirectoryKey(target))
  const native = api === (process.platform === 'win32' ? win32 : posix)
  if (leavesRoot(api, relative)) {
    if (!native) throw error('scope-changed', 'A tool path leaves the source working directory.')
    const realRoot = await realpath(root).catch(() => undefined)
    if (realRoot === undefined || workflowDirectoryKey(realRoot) !== context.directoryKey) throw error('scope-changed', 'A tool path leaves the source working directory.')
    // Only an alias of the workspace root is accepted. Keep the suffix intact
    // so a link below that root cannot silently become a different saved action.
    const mapped = await rootedAccessPath(target, root, realRoot)
      ?? (await realpath(target).catch(() => undefined) === realRoot ? realRoot : undefined)
    if (mapped === undefined) throw error('scope-changed', 'A tool path leaves the source working directory.')
    root = realRoot
    relative = api.relative(workflowDirectoryKey(root), workflowDirectoryKey(mapped))
    if (leavesRoot(api, relative)) throw error('scope-changed', 'A tool path leaves the source working directory.')
  }
  if (native) await checkPathSegments(root, relative, api)
  return relative.replaceAll('\\', '/') || '.'
}

async function argumentsOf(call, context) {
  let args
  try { args = typeof call.args === 'string' ? JSON.parse(call.args) : structuredClone(call.args) } catch { throw incomplete() }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw incomplete()
  for (const field of ['sandbox_permissions', 'sandboxPermissions', 'prefix_rule', 'prefixRule', 'justification']) delete args[field]
  if (['write', 'read', 'edit'].includes(call.name)) {
    for (const field of ['path', 'file_path', 'filePath']) if (args[field] !== undefined) args[field] = await relativePath(args[field], context)
    if (call.name === 'write' && args.file_path === undefined && typeof args.path === 'string') args.file_path = args.path
  }
  if (call.name === 'bash') {
    const cwd = args.workdir ?? args.cwd ?? context.cwd
    args.cwd = await relativePath(cwd, context)
    if (args.workdir !== undefined) args.workdir = args.cwd
  }
  return args
}

async function readTurn(rt, sessionId, requestedTurn, signal, { startedAfter, finishedBefore, fromSeq, toSeq } = {}) {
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
    const bounded = startedAfter !== undefined || finishedBefore !== undefined
    const endings = collected.filter(item => item.type === 'turn/end' && (requestedTurn === undefined || requestedTurn === 'latest' || item.data?.turn === requestedTurn)
      && (!bounded || (item.data?.reason?.kind === 'completed' && (finishedBefore === undefined || item.time <= finishedBefore))))
    for (const ending of endings.reverse()) {
      if (fromSeq !== undefined && ending.seq < fromSeq) continue
      if (fromSeq !== undefined && ending.data?.reason?.kind !== 'completed') continue
      if (ending.data?.reason?.kind !== 'completed') throw error('incomplete-turn', 'Only a successfully completed turn can become a workflow.')
      const turnNumber = ending.data?.turn
      if (!Number.isSafeInteger(turnNumber) || turnNumber < 1) throw error('incomplete-turn', 'The completed turn has no reliable identity.')
      const from = collected.findLastIndex(item => item.type === 'turn/start' && item.data?.turn === turnNumber && item.seq < ending.seq)
      if (from !== -1) {
        const selected = collected.filter(item => item.seq >= collected[from].seq && item.seq <= ending.seq)
        if (toSeq !== undefined && selected[0].seq >= toSeq) continue
        if (fromSeq !== undefined && (requestedTurn === undefined || requestedTurn === 'latest') && !selected.some(item => item.seq >= fromSeq
          && (toSeq === undefined || item.seq < toSeq) && ['tool/call', 'tool/ptc-dispatch-start'].includes(item.type)
          && !ownTool(item.data?.name ?? '') && item.data?.name !== 'run_code')) continue
        if (startedAfter !== undefined && selected[0].time <= startedAfter) throw error('incomplete-turn', 'No completed correction turn was recorded after this workflow stopped.')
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

function fragmentEvents(events, fromSeq, toSeq) {
  const calls = new Map()
  const results = new Map()
  for (const event of events) {
    if (replacement(event)) continue
    const data = event.data ?? {}
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const ptc = event.type === 'tool/ptc-dispatch-start'
      const id = ptc ? data.subCallId : data.callId
      if (typeof id !== 'string' || !id || calls.has(id)) throw incomplete()
      calls.set(id, { event, parent: ptc ? data.parentCallId ?? data.rootCallId : undefined, name: data.name })
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const id = event.type === 'tool/ptc-dispatch' ? data.subCallId : callIdOf(event)
      results.set(id, [...(results.get(id) ?? []), event])
    }
  }
  const within = event => event.seq >= fromSeq && (toSeq === undefined || event.seq < toSeq)
  const selected = new Set()
  const add = (id, leaf, visiting = new Set()) => {
    const call = calls.get(id)
    const ended = results.get(id)
    if (!call || visiting.has(id) || ended?.length !== 1 || (leaf && !within(ended[0]))) throw incomplete()
    visiting.add(id)
    if (call.parent) add(call.parent, false, visiting)
    selected.add(call.event.seq)
    selected.add(ended[0].seq)
  }
  let actions = 0
  for (const [id, call] of calls) {
    if (!within(call.event) || ownTool(call.name ?? '') || call.name === 'run_code') continue
    add(id, true)
    actions++
  }
  if (!actions) throw error('no-actions', 'No complete corrective tool actions were recorded between this workflow stopping and continuing.')
  return events.filter(event => selected.has(event.seq) || ['turn/start', 'turn/end', 'user/message', 'request/context'].includes(event.type)
    || (event.type === 'assistant/message' && within(event)))
}

async function messagesOf(events, context, clean, { correction = false } = {}) {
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
        const args = await argumentsOf(entry, context)
        entry.localRead = entry.name === 'read' && ['path', 'file_path', 'filePath'].some(field => typeof args[field] === 'string')
        const tool = { name: TOOL_NAMES[entry.name] ?? entry.name, nativeName: entry.name, itemId: id, input: JSON.stringify(clean.json(args)) }
        entry.message = { id: `${context.sessionId}:${event.seq}`, role: 'bot', kind: 'activity', tool }
        messages.push(entry.message)
      }
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const ptc = event.type === 'tool/ptc-dispatch'
      const id = ptc ? data.subCallId : callIdOf(event)
      const entry = calls.get(id)
      if (!entry || entry.ptc !== ptc || entry.result !== undefined) throw incomplete()
      if (ptc && data.parentCallId !== undefined && data.parentCallId !== entry.parentId) throw incomplete()
      const failed = data.isError === true || data.ok === false || data.error !== undefined || data.message?.isError === true
      if (failed && !(correction && entry.localRead)) throw incomplete()
      entry.result = event.seq
      if (failed) {
        // A completed failed read can diagnose a missing prerequisite inside a
        // bound correction. Preserve its pairing, but never replay that failure.
        messages.splice(messages.indexOf(entry.message), 1)
        continue
      }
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

export async function captureWorkflowTurn(rt, context, { turn, signal, startedAfter, finishedBefore, fromSeq, toSeq } = {}) {
  signal ??= AbortSignal.timeout(30_000)
  const current = await resolveWorkflowContext(rt, context?.sessionId, { signal })
  const check = verified => {
    if (verified.ownerKey !== context.ownerKey || verified.scopeKey !== context.scopeKey || verified.logicalAddress !== context.logicalAddress) throw error('stale-context', 'The source session ownership or working directory changed.')
    if (!verified.captureSupported || context.captureSupported === false) throw error('capture-unsupported', 'This local Agent does not expose complete tool-call details for workflow capture.')
  }
  check(current)
  if (rt.readOnly?.() !== undefined) throw error('read-only', 'Workflow capture is unavailable in a read-only host.')
  if ((fromSeq !== undefined && (!Number.isSafeInteger(fromSeq) || fromSeq < 0))
    || (toSeq !== undefined && (!Number.isSafeInteger(toSeq) || toSeq <= (fromSeq ?? -1)))) throw error('invalid-turn', 'The recorded correction boundaries are invalid.')
  const captured = await readTurn(rt, current.sessionId, turn, signal, { startedAfter, finishedBefore, fromSeq, toSeq })
  const clean = sanitizer(rt)
  const selected = fromSeq === undefined ? captured.events : fragmentEvents(captured.events, fromSeq, toSeq)
  const messages = await messagesOf(selected, current, clean, { correction: fromSeq !== undefined })
  check(await resolveWorkflowContext(rt, current.sessionId, { signal }))
  signal?.throwIfAborted()
  return {
    sessionId: current.sessionId, ownerKey: current.ownerKey, logicalAddress: current.logicalAddress,
    scopeKey: current.scopeKey, cwd: current.cwd, turn: captured.turn, messages, redacted: clean.redacted,
    startedAt: captured.events[0].time, finishedAt: captured.events.at(-1).time,
    firstSeq: captured.events[0].seq, lastSeq: captured.events.at(-1).seq,
    ...(fromSeq !== undefined ? { fragment: { fromSeq, ...(toSeq !== undefined ? { toSeq } : {}) } } : {}),
  }
}
