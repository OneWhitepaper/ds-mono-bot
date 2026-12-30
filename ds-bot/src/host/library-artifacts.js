import { createHash } from 'node:crypto'
import { realpath, stat as statPath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { generatedImageRef } from '../shared/generated-image.js'
import { presentedFileName, presentedFiles } from '../shared/group-replies.js'
import { agentHistoryIds, agentHistoryVersions } from './agent-history.js'
import { SOURCE_KIND } from './constants.js'
import { artifactThumbnail } from './library-artifact-preview.js'
import { openFileWithinRoot, drainFileHandle } from './safe-file.js'
import { createOfficeConversionState, officeFilePreview, supportsOfficePreview } from './workspace-panel.js'

const EVENT_PAGE = 160
const ROOM_PAGE = 200
const PAGES_PER_REQUEST = 4
const MAX_FILE_BYTES = 16 * 1024 * 1024
const ATTACHMENT_CHECK_MS = 3_000
const ATTACHMENT_THUMBNAIL_MS = 10_000
const PAGE_TIMEOUT_MS = 5_000
const RETRY_DELAY_MS = 2_000
const MIME = new Map(Object.entries({
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.log': 'text/plain',
  '.html': 'text/html', '.htm': 'text/html', '.json': 'application/json',
  '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsm': 'application/vnd.ms-excel.sheet.macroenabled.12',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
}))

const notFound = () => Object.assign(new Error('This artifact is no longer available.'), { code: 'bot/not-found' })
const tooLarge = () => Object.assign(new Error('This artifact is too large to open.'), { code: 'bot/too-large' })
const missingSession = error => ['session/not-found', 'SESSION_QUERY_SESSION_NOT_FOUND'].includes(error?.code)
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const inside = (root, target) => {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
const changed = event => event?.type === 'deliverables/presented' || event?.type === 'session/title'
  || event?.type === 'user/message' && event.data?.source?.kind === SOURCE_KIND && event.data.source.role === 'post'
  || imageOf(event) !== undefined
const imageOf = event => (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch')
  && !(event.data?.message ?? event.data)?.isError ? generatedImageRef(event.data?.meta) : undefined
const number = value => Number.isSafeInteger(value) ? value : undefined
const sameSource = (left, right) => left.sessionId === right.sessionId && left.seq === right.seq && left.roomSeq === right.roomSeq
const order = (a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
const deadline = (ms, signal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
const cursorOf = entry => Buffer.from(JSON.stringify([entry.at, entry.id])).toString('base64url')

function parseCursor(value) {
  if (value === undefined || value === null || value === '') return undefined
  try {
    const row = typeof value === 'string' && value.length < 128 && JSON.parse(Buffer.from(value, 'base64url').toString())
    if (Array.isArray(row) && row.length === 2 && Number.isFinite(row[0]) && /^[\w-]{43}$/.test(row[1])) {
      return { at: row[0], id: row[1] }
    }
  } catch { /* reject invalid cursors */ }
  throw Object.assign(new Error('The artifact cursor is invalid.'), { code: 'bot/invalid' })
}

function fileCandidates(files, event, source, postedBy) {
  if (!Array.isArray(files)) return []
  return files.flatMap((file, index) => {
    if (typeof file?.path !== 'string' || file.path.trim() === '' || file.path.includes('\0')) return []
    const name = presentedFileName(file.path)
    const mime = MIME.get(extname(name).toLowerCase()) ?? 'application/octet-stream'
    const kind = mime.startsWith('image/') ? 'image' : 'file'
    const delivery = postedBy && file.sessionId && number(file.seq) !== undefined && number(file.index) !== undefined
      ? [file.sessionId, file.seq, file.index]
      : [source.sessionId, source.seq ?? source.roomSeq, index]
    // Forks preserve the recorded time, call and file path of an inherited delivery.
    const identity = event?.data?.callId && Number.isFinite(event.time)
      ? ['delivery', event.time, event.data.callId, event.seq, index, file.path]
      : ['file', ...delivery, file.path]
    return [{ id: hash(identity), locator: hash(['file', ...delivery, file.path]), name, mime, kind, path: file.path,
      ...(postedBy ? { postedBy, publisher: file.sessionId } : {}),
      at: Number.isFinite(event?.time) ? event.time : 0, source }]
  })
}

function matchesWords(entry, words) {
  if (words.length === 0) return true
  const { label, projectName, conversationTitle, botName, roomName, publisherName } = entry.source
  const text = [entry.name, label, projectName, conversationTitle, botName, roomName, publisherName].join(' ').toLocaleLowerCase()
  return words.every(word => text.includes(word))
}

function scan(readingFrom, through) {
  return { floor: readingFrom, through, before: undefined, pending: [] }
}

export function createLibraryArtifacts(rt) {
  const { ctx, state } = rt
  const history = new Map()
  const ledger = new Map()
  const lifetime = new AbortController()
  const requestSignal = signal => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
  let turn = 0
  const officeConversionState = createOfficeConversionState()
  let request = Promise.resolve()

  const stopSessionEvents = ctx.on('session/event', (session, event) => {
    const box = history.get(session.id)
    if (box && changed(event) && number(event.seq) !== undefined) {
      box.latest = Math.max(box.latest, event.seq)
    }
  })
  const stopSessionDeletes = ctx.on('session-manager/session-deleted', ({ sessionId } = {}) => {
    history.delete(sessionId)
  })
  const stopRoomLines = rt.onRoomLine?.((room, line) => {
    const box = ledger.get(room.id)
    if (!box) return
    box.latest = Math.max(box.latest, number(line?.seq) ?? number(room.seq) ?? 0)
  })
  ctx.effect?.(() => () => {
    lifetime.abort()
    for (const unsubscribe of [stopSessionEvents, stopSessionDeletes, stopRoomLines]) {
      if (typeof unsubscribe === 'function') unsubscribe()
    }
    history.clear()
    ledger.clear()
  }, 'ds-bot: library artifact index')

  function sources() {
    const sessions = new Map()
    const rooms = new Map()
    const archives = new Set(ctx.workspaceRegistry?.archivedSessionIds ?? [])
    const projects = new Map()
    for (const workspace of ctx.workspaceRegistry?.list?.() ?? []) {
      if (workspace.kind === 'worktree' || typeof workspace.title !== 'string' || !workspace.title.trim()) continue
      for (const id of workspace.sessionIds ?? []) {
        projects.set(id, !projects.has(id) || projects.get(id) === workspace.title ? workspace.title : null)
      }
    }
    function add(sessionId, source, through, from) {
      if (typeof sessionId !== 'string' || sessionId === '') return
      sessions.set(sessionId, { ...source, sessionId, through: number(through), from: number(from) })
    }
    for (const agent of Object.values(state.agents ?? {})) {
      const rootIds = new Set(agentHistoryIds(rt, agent))
      const source = { kind: 'agent', id: agent.id, label: agent.name }
      for (const id of rootIds) {
        const conversation = { ...source, viewSessionId: id, projectName: projects.get(id), ...(archives.has(id) ? { archived: true } : {}) }
        for (const { executionId, inheritedEventCount, beforeSeq } of agentHistoryVersions(rt, id)) {
          add(executionId, conversation, undefined, inheritedEventCount ?? beforeSeq)
        }
      }
      for (const side of agent.sideSessions ?? []) {
        if (side?.origin !== 'side' || rt.agentOf?.(side.id)?.id !== agent.id) continue
        const rootExecutionId = side.rootSessionId ?? side.parentSessionId
        const rootSessionId = rt.agentExecutionOwner?.(rootExecutionId) ?? rootExecutionId
        const projectName = projects.has(side.id) ? projects.get(side.id)
          : rootIds.has(rootSessionId) ? projects.get(rootSessionId) : undefined
        add(side.id, { ...source, viewSessionId: side.id, rootSessionId, projectName, ...(archives.has(side.id) ? { archived: true } : {}) })
      }
    }
    for (const bot of Object.values(state.bots ?? {})) {
      const main = { ...bot, title: bot.conversationTitle, archived: false }
      for (const conversation of [main, ...(bot.conversations ?? [])]) {
        const viewSessionId = rt.chatOf?.(bot.id, conversation === main ? undefined : conversation.id) ?? conversation.sessionId
        if (!viewSessionId) continue
        const label = conversation.title ? `${bot.name} · ${conversation.title}` : bot.name
        const source = { kind: 'bot', id: bot.id, conversationId: conversation.id, label, viewSessionId,
          botName: bot.name, conversationTitle: conversation.title,
          ...(conversation.archived === true ? { archived: true } : {}) }
        for (const part of conversation.segments ?? []) add(part.sessionId, source, part.throughSeq)
        add(viewSessionId, source)
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      const sessionId = rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id
      const source = { kind: 'room', id: room.id, label: room.name, roomName: room.name, viewSessionId: room.id }
      rooms.set(room.id, { ...source, room, sessionId })
      for (const part of room.parts ?? []) add(part.sessionId, source, part.throughSeq)
      add(sessionId, source)
    }
    return { sessions, rooms }
  }

  function project(event, source) {
    const seq = number(event.seq)
    if (seq === undefined) return []
    source = { ...source, seq }
    if (source.kind === 'room') {
      const post = event.type === 'user/message' ? event.data?.source : undefined
      if (post?.kind !== SOURCE_KIND || post.role !== 'post' || post.resumedPause === true || post.failed !== undefined
        || post.resumed === true || post.stopped === true || post.done === true) return []
      const exchangeId = typeof post.exchangeId === 'string' && post.exchangeId !== '' ? post.exchangeId : undefined
      const publicSource = exchangeId === undefined ? source : { ...source, messageId: 'post:' + exchangeId }
      return fileCandidates(presentedFiles(post.presented), event, publicSource, { id: post.senderSessionId, name: post.senderName })
    }
    if (event.type === 'deliverables/presented') return fileCandidates(event.data?.files, event, source)
    const ref = imageOf(event)
    if (!ref) return []
    return [{ id: hash(['image', ref.attachmentId]), name: presentedFileName(ref.name || ref.attachmentId), kind: 'image',
      mime: ref.mediaType, at: Number.isFinite(event.time) ? event.time : 0, source, ref }]
  }

  const storedKey = entry => `${entry.id}:${entry.source.seq ?? entry.source.roomSeq}:${entry.locator ?? ''}`
  function settle(box, entries, eventTurn) {
    for (const entry of entries) {
      if (eventTurn !== undefined) entry.source.turn = eventTurn
      box.entries.set(storedKey(entry), entry)
    }
  }

  function acceptEvents(box, lane, source, events) {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (lane.through !== undefined && event.seq > lane.through) continue
      if (event.type === 'turn/start' && number(event.data?.turn) !== undefined) {
        settle(box, lane.pending, event.data.turn)
        lane.pending = []
        continue
      }
      if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.seq > (box.titleSeq ?? -1)) {
        box.title = event.data.title
        box.titleSeq = event.seq
      }
      if (event.seq <= lane.floor) continue
      const items = project(event, source)
      if (source.kind !== 'room' && number(event.data?.turn) === undefined) lane.pending.push(...items)
      else settle(box, items, number(event.data?.turn))
    }
  }

  function sessionBox(source) {
    let box = history.get(source.sessionId)
    const floor = (source.from ?? 0) - 1
    if (!box || box.bound !== source.through || box.floor !== floor) {
      box = { bound: source.through, floor, latest: -1, examined: -1, back: scan(floor, source.through), entries: new Map() }
      history.set(source.sessionId, box)
    }
    if (box.bound === undefined && box.head === undefined && (box.examined >= 0 || box.back === undefined) && box.latest > box.examined) {
      box.head = scan(box.examined, undefined)
    }
    return box
  }

  async function scanSession(box, source, signal) {
    const lane = box.head ?? box.back
    try {
      const page = await ctx.sessionController.events({
        address: { kind: 'session', sessionId: source.sessionId },
        beforeSeq: lane.before, throughSeq: lane.through, maxMessages: EVENT_PAGE,
      }, signal)
      const events = page.records.map(record => record.event)
      const newest = number(page.cursor) ?? number(events.at(-1)?.seq)
      if (lane.before === undefined && newest !== undefined) {
        lane.through ??= newest
        box.examined = Math.max(box.examined, lane.through)
      }
      acceptEvents(box, lane, source, events)
      const oldest = number(events[0]?.seq)
      if (page.hasMore && (oldest === undefined || oldest >= (lane.before ?? Infinity))) throw new Error('The history page did not advance.')
      if (!page.hasMore || oldest <= lane.floor && lane.pending.length === 0) {
        settle(box, lane.pending)
        if (box.head === lane) box.head = undefined
        else box.back = undefined
      } else lane.before = oldest
      box.retryAt = undefined
    } catch (error) {
      if (missingSession(error)) {
        box.entries.clear()
        box.head = box.back = undefined
        box.examined = box.latest
        return
      }
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason
      box.retryAt = Date.now() + RETRY_DELAY_MS
    }
  }

  function roomBox(source) {
    let box = ledger.get(source.id)
    const latest = number(source.room.seq) ?? 0
    if (!box) {
      box = { latest, covered: latest, before: latest + 1, entries: new Map(), initialized: false }
      ledger.set(source.id, box)
    } else box.latest = Math.max(box.latest, latest)
    return box
  }

  function scanRoom(box, source) {
    if (!box.initialized) {
      // The range API reconciles legacy room counters and any ledger writes newer
      // than the room snapshot before reading. Use its reconciled sequence bound.
      rt.groupRows?.(source.id, 1, 0)
      box.latest = Math.max(box.latest, number(source.room.seq) ?? 0)
      box.covered = box.latest
      box.before = box.latest + 1
      box.initialized = true
      if (box.before === 1) return
    }
    if (box.head === undefined && box.latest > box.covered) {
      box.head = { floor: box.covered + 1, before: box.latest + 1 }
      box.covered = box.latest
    }
    const ceiling = box.head?.before ?? box.before
    const floor = box.head?.floor ?? 1
    const from = Math.max(floor, ceiling - ROOM_PAGE)
    const rows = rt.groupRows?.(source.id, from, ceiling - 1) ?? []
    for (const row of rows) {
      const roomSeq = number(row.roomSeq)
      if (!row.botId || roomSeq === undefined) continue
      settle(box, fileCandidates(presentedFiles(row.presented), { time: row.time }, {
        kind: source.kind, id: source.id, sessionId: source.sessionId, viewSessionId: source.viewSessionId,
        roomSeq, messageId: 'line:' + roomSeq,
      }, { id: row.botId, name: row.name }))
    }
    if (box.head === undefined) box.before = from
    else if (from === floor) box.head = undefined
    else box.head.before = from
  }

  function sourceVisible(entry, source) {
    const { seq, turn: eventTurn } = entry.source
    if (seq !== undefined && source.through !== undefined && seq > source.through) return false
    if (seq !== undefined && source.from !== undefined && seq < source.from) return false
    if (source.kind === 'room') return true
    const hidden = state.exchangeTurns?.[source.sessionId]
    return !hidden?.length || eventTurn !== undefined && !hidden.includes(eventTurn)
  }

  function currentEntries() {
    const current = sources()
    const entries = []
    const safeLabel = (label) => {
      if (typeof label !== 'string' || !label.trim()) return
      return rt.redactSecrets?.(label) ?? label
    }
    function append(box, source) {
      const { room: _room, through: _through, from: _from, projectName, conversationTitle, botName, roomName, ...metadata } = source
      const agentTitle = source.kind === 'agent' ? safeLabel(history.get(source.viewSessionId)?.title ?? box.title) : undefined
      metadata.label = agentTitle ?? safeLabel(source.label)
      metadata.projectName = safeLabel(projectName)
      metadata.conversationTitle = agentTitle ?? safeLabel(conversationTitle)
      metadata.botName = safeLabel(botName)
      metadata.roomName = safeLabel(roomName)
      for (const entry of box.entries.values()) {
        if (!sourceVisible(entry, source)) continue
        const projected = source.kind === 'room' && entry.path ? rt.projectGroupFile?.(source.sessionId, {
          path: entry.path, sessionId: entry.publisher,
        }) : undefined
        if (projected?.path !== undefined && projected.path !== entry.path) continue
        const safeName = rt.redactSecrets?.(entry.name) ?? entry.name
        const { id, name } = entry.postedBy ?? {}
        const publicName = typeof id === 'string' && id && !rt.isPrivate?.(id)
          ? (rt.botOf?.(id)?.name ?? name) : undefined
        const publisherName = publicName === undefined ? undefined
          : safeLabel(rt.redactGroupVault?.(source.sessionId, publicName) ?? publicName)
        const { through: _entryThrough, from: _entryFrom, ...eventSource } = entry.source
        entries.push({ ...entry, name: safeName, source: { ...eventSource, ...metadata, publisherName } })
      }
    }
    for (const [id, box] of history) {
      const source = current.sessions.get(id)
      if (source) append(box, source)
      else history.delete(id)
    }
    for (const [id, box] of ledger) {
      const source = current.rooms.get(id)
      if (source) append(box, source)
      else ledger.delete(id)
    }
    return entries
  }

  async function fileHandle(entry, signal, rootCache) {
    const { source } = entry
    const owner = entry.publisher === undefined ? undefined : rt.groupOwners?.get(entry.publisher) ?? rt.pastOwners?.get(entry.publisher)
    const ids = source.kind === 'room' && owner?.roomId === source.id && owner.botId && !rt.isPrivate?.(owner.botId)
      ? [entry.publisher, source.sessionId] : [source.sessionId]
    const self = source.kind === 'bot' ? source.id : undefined
    for (const id of ids) {
      signal?.throwIfAborted()
      const key = `workspace:${id}:${self ?? ''}`
      if (!rootCache.has(key)) rootCache.set(key, Promise.resolve(rt.resolveWorkspaceRoots(id, {
        allowMissingPrimary: true, botId: self, signal,
      })).catch(() => []))
      const configured = await rootCache.get(key)
      const needsHeader = !isAbsolute(entry.path) || source.kind === 'agent' && source.archived === true
      let header
      if (needsHeader) {
        if (!rootCache.has(id)) rootCache.set(id, Promise.resolve(rt.readSessionHeader?.(id)).catch(() => undefined))
        header = await rootCache.get(id)
      }
      const roots = configured.map(root => root.path)
      if (source.kind === 'agent' && source.archived === true && header?.id === id && isAbsolute(header.cwd ?? '')) roots.push(header.cwd)
      const base = header?.cwd ?? roots[0]
      if (!isAbsolute(entry.path) && !isAbsolute(base ?? '')) continue
      const candidate = isAbsolute(entry.path) ? resolve(entry.path) : resolve(base, entry.path)
      const target = await realpath(candidate).catch(() => undefined)
      if (target === undefined || await rt.isProtectedData(candidate) || await rt.isProtectedData(target)
        || await rt.isPrivatePathBlocked(candidate, self) || await rt.isPrivatePathBlocked(target, self)) continue
      for (const configuredRoot of roots) {
        const root = await realpath(configuredRoot).catch(() => undefined)
        if (!root || !inside(root, target) || await rt.isProtectedData(root)) continue
        const opened = await openFileWithinRoot(root, target).catch(() => undefined)
        if (opened) return opened
      }
    }
    throw notFound()
  }

  async function bytesOf(entry, signal, rootCache) {
    if (entry.ref) {
      if (entry.ref.bytes > MAX_FILE_BYTES) throw tooLarge()
      let found
      try {
        found = await ctx.get?.('attachments')?.readImage(entry.ref, deadline(ATTACHMENT_CHECK_MS, signal))
      } catch {
        throw notFound()
      }
      if (!found?.data) throw notFound()
      const bytes = Buffer.from(found.data)
      if (bytes.length > MAX_FILE_BYTES) throw tooLarge()
      return bytes
    }
    const { handle, stat } = await fileHandle(entry, signal, rootCache)
    try {
      if (stat.size > MAX_FILE_BYTES) throw tooLarge()
      return await drainFileHandle(handle, stat, MAX_FILE_BYTES)
    } finally {
      await handle.close()
    }
  }

  async function available(entry, signal, rootCache) {
    try {
      if (entry.ref) {
        if (entry.ref.bytes > MAX_FILE_BYTES) return false
        const path = ctx.get?.('attachments')?.imageHostPath?.(entry.ref)
        if (path === undefined) return (await bytesOf(entry, signal, rootCache)).length > 0
        const info = await statPath(path)
        return info.isFile() && info.size === entry.ref.bytes
      }
      const { handle, stat } = await fileHandle(entry, signal, rootCache)
      await handle.close()
      return stat.size <= MAX_FILE_BYTES
    } catch {
      return false
    }
  }

  async function listPage(body, signal) {
    signal.throwIfAborted()
    await rt.load()
    const { archived, fromTime = -Infinity, toTime = Infinity } = body
    if ((body.fromTime !== undefined && number(fromTime) === undefined)
      || (body.toTime !== undefined && number(toTime) === undefined) || fromTime > toTime) {
      throw Object.assign(new Error('The artifact date range is invalid.'), { code: 'bot/invalid' })
    }
    if (archived !== undefined && typeof archived !== 'boolean') {
      throw Object.assign(new Error('The artifact archive filter is invalid.'), { code: 'bot/invalid' })
    }
    const limit = Math.max(1, Math.min(80, number(body.limit) ?? 30))
    const cursor = parseCursor(body.cursor)
    const words = String(body.query ?? '').trim().toLocaleLowerCase().slice(0, 200).split(/\s+/).filter(Boolean)
    const { sessions, rooms } = sources()
    const tasks = [...sessions.values()].map(source => ({ box: sessionBox(source), source }))
      .concat([...rooms.values()].map(source => ({ box: roomBox(source), source, rows: true })))
    const pending = job => job.rows ? !job.box.initialized || job.box.head || job.box.latest > job.box.covered || job.box.before > 1
      : Boolean(job.box.head || job.box.back || job.box.bound === undefined && job.box.latest > job.box.examined)
    for (let count = 0; count < PAGES_PER_REQUEST; count++) {
      signal?.throwIfAborted()
      const incomplete = tasks.filter(job => pending(job) && (job.box.retryAt ?? 0) <= Date.now())
      if (incomplete.length === 0) break
      const job = incomplete[turn++ % incomplete.length]
      if (job.rows) {
        try {
          scanRoom(job.box, job.source)
          job.box.retryAt = undefined
        } catch {
          job.box.retryAt = Date.now() + RETRY_DELAY_MS
        }
      } else {
        sessionBox(job.source)
        await scanSession(job.box, job.source, deadline(PAGE_TIMEOUT_MS, signal))
      }
    }

    const ordered = currentEntries().filter(entry => (body.source === undefined || entry.source.kind === body.source)
      && (body.kind === undefined || entry.kind === body.kind)
      && (archived === undefined || (entry.source.archived === true) === archived)
      && entry.at >= fromTime && entry.at <= toTime
      && matchesWords(entry, words)
    ).sort(order)
    const seen = new Set()
    const selected = []
    for (const entry of ordered) {
      if (seen.has(entry.id) || entry.locator && seen.has(entry.locator)) continue
      seen.add(entry.id)
      if (entry.locator) seen.add(entry.locator)
      if (!cursor || order(entry, cursor) > 0) selected.push(entry)
      if (selected.length > limit) break
    }
    const rootCache = new Map()
    const entries = []
    for (let offset = 0; offset < Math.min(selected.length, limit); offset += 8) {
      signal?.throwIfAborted()
      const batch = selected.slice(offset, Math.min(offset + 8, limit))
      entries.push(...await Promise.all(batch.map(async (entry) => ({
        id: entry.id, name: entry.name, kind: entry.kind, mime: entry.mime, source: entry.source, at: entry.at,
        available: await available(entry, signal, rootCache),
      }))))
    }
    signal.throwIfAborted()
    const loading = tasks.some(job => pending(job) && job.box.retryAt === undefined)
    const incomplete = tasks.some(job => pending(job) && job.box.retryAt !== undefined)
    return { entries, nextCursor: selected.length > limit ? cursorOf(entries.at(-1)) : null, loading, ...(incomplete ? { incomplete } : {}) }
  }

  async function readMatching(id, source, signal, readEntry) {
    signal.throwIfAborted()
    await rt.load()
    if (typeof id !== 'string' || !/^[\w-]{43}$/.test(id)) throw notFound()
    if (source !== undefined && (typeof source?.sessionId !== 'string'
      || number(source.seq) === undefined && number(source.roomSeq) === undefined)) throw notFound()
    const entries = currentEntries().filter(row => row.id === id && (source === undefined || sameSource(row.source, source))).sort(order)
    const rootCache = new Map()
    for (const entry of entries) {
      signal.throwIfAborted()
      if (entry.source.roomSeq === undefined && !await rt.readSessionHeader?.(entry.source.sessionId)) continue
      try {
        const file = await readEntry(entry, rootCache)
        signal.throwIfAborted()
        if (!currentEntries().some(row => row.id === id && sameSource(row.source, entry.source))) continue
        return file
      } catch (error) {
        signal.throwIfAborted()
        if (error?.code === 'bot/too-large' || error?.code === 'bot/busy') throw error
      }
    }
    signal.throwIfAborted()
    throw notFound()
  }

  return {
    list(body = {}, { signal } = {}) {
      const running = request.then(() => listPage(body, requestSignal(signal)))
      request = running.catch(() => {})
      return running
    },
    async read({ id, source, preview = false } = {}, options = {}) {
      const signal = requestSignal(options.signal)
      return readMatching(id, source, signal, async (entry, rootCache) => {
        const bytes = await bytesOf(entry, signal, rootCache)
        const { name, mime } = entry
        return preview && supportsOfficePreview(name)
          ? officeFilePreview({ name, mime, size: bytes.length }, {
            readBytes: () => bytes, source: () => bytes, officeConversionState,
            convert: typeof rt.convertOfficeToPdf === 'function' ? rt.convertOfficeToPdf : undefined,
            signal,
          })
          : { name, mime, bytes }
      })
    },
    async thumbnail({ id, source } = {}, options = {}) {
      const signal = requestSignal(options.signal)
      if (source === undefined) throw notFound()
      return readMatching(id, source, signal, async (entry, rootCache) => {
        try {
          return await artifactThumbnail(entry, {
            getFile: () => fileHandle(entry, signal, rootCache),
            attachments: entry.ref ? ctx.get?.('attachments') : undefined,
            signal: entry.ref ? deadline(ATTACHMENT_THUMBNAIL_MS, signal) : signal,
          })
        } catch (error) {
          signal.throwIfAborted()
          if (error?.code === 'bot/not-found' || error?.code === 'bot/busy') throw error
          return null
        }
      })
    },
  }
}
