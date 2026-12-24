import { createHash, randomUUID } from 'node:crypto'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { installWatchTools, managedRuleAllowed } from './watch-tools.js'
import { within } from './folders.js'
import { returnAddress } from './threads.js'
import { githubWatchPath, GITHUB_WATCH_MODES, HTTP_WATCH_MODES, observeWatchNetwork, publicWatchUrl } from './watch-network.js'
import { changedWatchSignal, observeWatchSignal, watchedWork, WATCH_SIGNALS } from './watch-signals.js'
import { hasWatchEvent, watchEvent, watchEventQuery, writeWatchEvent } from './watch-events.js'
import { watchImportForms, watchImportRows } from './watch-import.js'

const MAX_RULES = 24
const MAX_DESTINATIONS = 4
const MAX_HISTORY = 120
const MAX_RULE_PENDING = 64
const MAX_PENDING = 256
const MAX_ENTRIES = 1_000
const MAX_DEPTH = 8
const TICK_MS = 15_000
const RETRY_MS = 60_000
const SOURCES = new Set(['session', 'work', 'room', 'watchdog', 'folder', 'push', 'http', 'github', 'mail'])
const HTTP_SOURCES = new Set(['http', 'github'])
const NETWORK_SOURCES = new Set([...HTTP_SOURCES, 'mail'])
const MODES = new Set(['notify', 'context', 'wake'])
const SUBJECTS = new Set(['session', 'work', 'watchdog'])
const OPEN = new Set(['pending', 'retry', 'deferred', 'quiet', 'coalescing'])
const DELIVERED = new Set(['context', 'notified', 'queued'])
const REPLAYABLE = new Set(['dead-letter', 'rate-limited'])

function refused(message, code = 'bot/invalid') {
  return Object.assign(new Error(message), { code })
}

function folderParts(path) {
  if (typeof path !== 'string' || path.length > 400) throw refused('Enter a folder relative to the team workspace.')
  const parts = path === '.' ? [] : path.split(/[\\/]/)
  if (parts.some(part => !part || part.startsWith('.') || /:|[ .]$/.test(part) || [...part].some(char => char.charCodeAt(0) < 32))) {
    throw refused('Enter a folder relative to the team workspace.')
  }
  return parts
}

function checkedInt(value, min, max, hint) {
  if (!Number.isInteger(value) || value < min || value > max) throw refused(hint)
  return value
}

function filterText(value, max, hint) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value.length > max || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw refused(hint)
  return value.trim()
}

function listFilter(value, max, pattern, hint) {
  const text = filterText(value, max, hint)
  const items = [...new Set(text.split(',').map(part => part.trim().toLowerCase()).filter(Boolean))]
  if (items.length > 20 || items.some(item => !pattern.test(item))) throw refused(hint)
  return items.join(', ')
}

const quietClock = timeZone => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })

function isQuiet(rule, at) {
  if (!rule.quietStart) return false
  const time = quietClock(rule.quietTimeZone).format(at)
  const { quietStart, quietEnd } = rule
  return quietStart < quietEnd ? time >= quietStart && time < quietEnd : time >= quietStart || time < quietEnd
}

function publicBot(rt, id) {
  const bot = rt.botOf(id)
  return bot?.private !== true && bot?.privacy !== true ? bot : undefined
}

function publicRoom(rt, id) {
  const room = typeof id === 'string' && id && rt.roomOf(id)
  return room && !room.private && !rt.groupVaultUnavailable?.() && !rt.deletingRooms?.has(id) ? room : undefined
}

function watchTarget(rt, rule) {
  if (rule.targetRoomId) {
    const room = publicRoom(rt, rule.targetRoomId)
    return room && { room }
  }
  const bot = publicBot(rt, rule.botId)
  const conversation = rule.conversationId && bot?.conversations?.find(row => row.id === rule.conversationId && !row.archived)
  if (!bot || (rule.conversationId && !conversation)) return undefined
  return { bot, sessionId: conversation?.sessionId ?? rt.chatOf(bot.id), address: returnAddress(rt, { botId: bot.id, conversationId: rule.conversationId }) }
}

const destinationFields = ({ botId, conversationId, mode, targetRoomId }) => ({ botId, conversationId, mode, targetRoomId })
const destinationsOf = rule => [destinationFields(rule), ...(rule.destinations ?? [])]
const destinationKey = route => createHash('sha256').update(JSON.stringify(route.targetRoomId
  ? ['room', route.targetRoomId, route.mode] : [route.botId, route.conversationId ?? '', route.mode])).digest('hex').slice(0, 24)

function destinationFor(rt, rule, input) {
  if (input?.targetRoomId) {
    const room = typeof input.targetRoomId === 'string' && publicRoom(rt, input.targetRoomId)
    if (!room || !['notify', 'wake'].includes(input.mode)) throw refused('Choose an available shared group and notify or wake delivery.')
    if (rule.source === 'push' || rule.source === 'mail' || rule.githubSignedIn) throw refused('Choose an authorized Bot for this source.')
    if (input.mode === 'wake' && (rule.roomId === room.id || room.members?.includes(rule.sourceBotId))) {
      throw refused('A Watch cannot wake the group or Bot that it watches.')
    }
    return { targetRoomId: room.id, botId: '', conversationId: undefined, mode: input.mode }
  }
  const route = {
    botId: typeof input?.botId === 'string' ? input.botId : '',
    targetRoomId: undefined,
    conversationId: input?.mode !== 'notify' && typeof input?.conversationId === 'string' && input.conversationId ? input.conversationId : undefined,
    mode: input?.mode,
  }
  const destination = watchTarget(rt, route)
  if (!destination || !MODES.has(route.mode)) throw refused('Choose an available shared Bot conversation.')
  if (route.mode !== 'notify' && (rt.engineOfBot?.(destination.bot) ?? 'model') !== 'model') {
    throw refused('Choose a model Bot for context or wake delivery.')
  }
  if (route.mode === 'wake' && rule.sourceBotId === route.botId) throw refused('A Bot cannot wake itself from its own activity.')
  if (rule.roomId && route.mode !== 'notify' && !rt.roomOf(rule.roomId)?.members?.includes(route.botId)) {
    throw refused('Choose a delivery Bot already in the watched group chat.')
  }
  if (rule.source === 'mail' && !rt.canWatchMailbox?.(route.botId, rule.accountId)) throw refused('Choose a connected mailbox allowed for the delivery Bot.')
  if (rule.githubSignedIn && !rt.canWatchGitHub?.(route.botId)) throw refused('Connect GitHub and allow it for the delivery Bot.')
  if (rule.source === 'push' && route.botId !== rule.botId) throw refused('Push destinations must belong to the Bot targeted by the event.')
  return route
}

function pushToken(rt, keyId, botId, at) {
  return rt.apiView?.()?.tokens?.find(token => token.keyId === keyId && !token.paused && !token.revoked
    && (token.expiresAt == null || token.expiresAt > at) && token.scopes.includes('event:ingest')
    && (token.targetScope === 'all_public' || token.botIds.includes(botId)))
}

function ruleFor(rt, body, prior, at) {
  const source = body.source
  const mode = body.mode
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 80 || !SOURCES.has(source) || !MODES.has(mode)) throw refused('Choose a name, source, and delivery mode.')
  const network = NETWORK_SOURCES.has(source)
  const rule = {
    id: prior?.id ?? `watch_${randomUUID()}`,
    generation: randomUUID(),
    name,
    source,
    mode,
    active: typeof body.active === 'boolean' ? body.active : prior?.active ?? true,
    intervalSec: network ? checkedInt(body.intervalSec ?? 300, 300, 86_400, 'Network watches need at least five minutes between checks.')
      : checkedInt(body.intervalSec ?? 60, 30, 86_400, 'The check interval must be 30–86400 seconds.'),
    botId: typeof body.botId === 'string' ? body.botId : '',
    ...(body.targetRoomId ? { targetRoomId: body.targetRoomId } : {}),
    ...(mode !== 'notify' && typeof body.conversationId === 'string' && body.conversationId ? { conversationId: body.conversationId } : {}),
  }
  const target = watchTarget(rt, rule)
  if (!target) throw refused('Choose an available shared Bot conversation or group.')
  if (!target.room && mode !== 'notify' && (rt.engineOfBot?.(target.bot) ?? 'model') !== 'model') {
    throw refused('Choose a model Bot for context or wake delivery.')
  }
  if (body.once === true) rule.once = true
  if (body.coalesceSec) rule.coalesceSec = checkedInt(body.coalesceSec, 1, 3_600, 'The combination window must be 1–3600 seconds.')
  if (body.quietStart || body.quietEnd) {
    const format = /^(?:[01]\d|2[0-3]):[0-5]\d$/
    if (typeof body.quietStart !== 'string' || typeof body.quietEnd !== 'string'
      || !format.test(body.quietStart) || !format.test(body.quietEnd) || body.quietStart === body.quietEnd) {
      throw refused('Enter different start and end times for quiet hours.')
    }
    Object.assign(rule, { quietStart: body.quietStart, quietEnd: body.quietEnd })
    if (body.quietTimeZone) {
      const zone = filterText(body.quietTimeZone, 64, 'Enter a valid quiet-hours time zone.')
      try { rule.quietTimeZone = quietClock(zone).resolvedOptions().timeZone }
      catch { throw refused('Enter a valid quiet-hours time zone.') }
    }
    if (body.quietAction === 'drop') rule.quietAction = 'drop'
  }
  if (prior?.rateHits) rule.rateHits = prior.rateHits
  if (SUBJECTS.has(source)) {
    const subject = publicBot(rt, typeof body.sourceBotId === 'string' ? body.sourceBotId : '')
    if (!subject) throw refused('Choose a shared Bot to watch.')
    if (mode === 'wake' && subject.id === rule.botId) throw refused('A Bot cannot wake itself from its own activity.')
    rule.sourceBotId = subject.id
  }
  if (body.signal && WATCH_SIGNALS[source]) {
    if (!WATCH_SIGNALS[source].includes(body.signal)) throw refused('Choose an available activity filter.')
    rule.signal = body.signal
  }
  if (source === 'watchdog' || (source === 'work' && rule.signal === 'stale')) {
    rule.staleAfterSec = checkedInt(body.staleAfterSec ?? 900, 60, 86_400, 'The stall threshold must be 60–86400 seconds.')
  }
  if ((source === 'work' || source === 'watchdog') && body.workRef) {
    rule.workRef = filterText(body.workRef, 130, 'Choose a shared work reference.').replace(/^#/, '')
    const work = watchedWork(rt, rule)
    if (!work) throw refused('Choose a shared work reference.')
    rule.workRef = work.workRef ?? work.workId
  }
  if (source === 'room') {
    const room = typeof body.roomId === 'string' && rt.roomOf(body.roomId)
    if (!room || room.private === true || rt.groupVaultUnavailable?.()) throw refused('Choose an available group chat.')
    if (mode !== 'notify' && !rule.targetRoomId && !room.members?.includes(rule.botId)) throw refused('Choose a delivery Bot already in the watched group chat.')
    rule.roomId = room.id
  }
  if (source === 'folder') {
    const hint = 'Enter valid workspace folder filters.'
    Object.assign(rule, {
      path: folderParts(body.path).join('/') || '.',
      extensions: listFilter(body.extensions, 200, /^\.?[a-z0-9_-]{1,20}$/, hint),
      ignoredEntries: listFilter(body.ignoredEntries, 400, /^[^\\/,:*?<>|"]{1,50}\*?$/, hint),
      maxDepth: checkedInt(body.maxDepth ?? MAX_DEPTH, 0, MAX_DEPTH, hint),
      maxEntries: checkedInt(body.maxEntries ?? MAX_ENTRIES, 1, MAX_ENTRIES, hint),
    })
  }
  if (source === 'mail') {
    if (!rt.canWatchMailbox?.(rule.botId, body.accountId)) throw refused('Choose a connected mailbox allowed for the delivery Bot.')
    const value = (key, max) => {
      const text = typeof body[key] === 'string' ? body[key].trim() : ''
      if (text.length > max || [...text].some(char => char.charCodeAt(0) < 32)) throw refused('Enter a valid mailbox folder or filter.')
      return text
    }
    const folder = value('mailFolder', 100)
    const mailFolder = folder && folder.toLowerCase() !== 'inbox' ? folder : 'INBOX'
    Object.assign(rule, { accountId: body.accountId, mailFolder, mailFrom: value('mailFrom', 100), mailSubject: value('mailSubject', 120),
      ...(body.mailUnreadOnly === false ? { mailUnreadOnly: false } : {}) })
  }
  if (source === 'http') {
    const url = publicWatchUrl(body.url)
    if (!url || !HTTP_WATCH_MODES.includes(body.httpMode)) throw refused('Choose a public HTTPS page and what to check.')
    Object.assign(rule, { url, httpMode: body.httpMode })
  }
  if (source === 'github') {
    const repository = typeof body.repository === 'string' ? body.repository.trim() : ''
    const githubMode = body.githubMode
    const pullNumber = ['reviews', 'pulls', 'runs'].includes(githubMode) && body.pullNumber !== '' ? body.pullNumber : undefined
    if (!GITHUB_WATCH_MODES.includes(githubMode) || !githubWatchPath({ repository, githubMode, pullNumber })) throw refused('Choose a GitHub repository and what to check.')
    if (body.githubSignedIn === true && !rt.canWatchGitHub?.(rule.botId)) throw refused('Connect GitHub and allow it for the delivery Bot.')
    Object.assign(rule, { repository, githubMode, ...(pullNumber !== undefined ? { pullNumber } : {}),
      ...(body.githubSignedIn === true ? { githubSignedIn: true } : {}) })
  }
  if (source === 'push') {
    const token = pushToken(rt, body.keyId, rule.botId, at)
    if (!token) throw refused('Choose an event API token authorized for this Bot.')
    if (typeof body.pushSource !== 'string' || !/^[\w.:-]{1,80}$/.test(body.pushSource.trim())
        || typeof body.eventType !== 'string' || !/^[\w.:-]{1,120}$/.test(body.eventType.trim())) {
      throw refused('Enter an exact event source and event type.')
    }
    const hint = 'Enter valid push event filters.'
    Object.assign(rule, { keyId: token.keyId, pushSource: body.pushSource.trim(), eventType: body.eventType.trim(), armedAt: at, intervalSec: 30,
      pushThreadKey: filterText(body.pushThreadKey, 160, hint),
      pushKeywords: listFilter(body.pushKeywords, 200, /^[^,]{1,50}$/, hint),
    })
  }
  if (rule.targetRoomId) Object.assign(rule, destinationFor(rt, rule, body), { conversationId: undefined })
  if (body.destinations !== undefined) {
    if (!Array.isArray(body.destinations) || body.destinations.length >= MAX_DESTINATIONS) throw refused('Choose at most four watch destinations.')
    const destinations = [destinationFields(rule), ...body.destinations.map(input => destinationFor(rt, rule, input))]
    if (new Set(destinations.map(destinationKey)).size !== destinations.length) throw refused('Watch destinations must be different.')
    if (destinations.length > 1) rule.destinations = destinations.slice(1)
  }
  if (destinationsOf(rule).some(route => route.mode === 'wake') && body.maxPerHour !== undefined) {
    rule.maxPerHour = checkedInt(body.maxPerHour, 1, 4, 'Choose a wake limit from one to four per hour.')
  }
  return rule
}

async function checkedFolder(rt, path) {
  const workspace = rt.teamFolder?.()
  if (!workspace) throw refused('Set the team workspace before watching a folder.')
  const root = await realpath(workspace)
  const selected = resolve(root, ...folderParts(path))
  const data = await realpath(join(homedir(), '.dsh')).catch(() => resolve(homedir(), '.dsh'))
  if (!within(selected, root) || within(selected, data) || within(data, selected)
      || await rt.guarded?.(selected) || await rt.privateClash?.(selected) || await rt.isPrivatePathBlocked?.(selected)) {
    throw refused('The watched folder is outside the shared workspace or contains protected data.')
  }
  const actual = await realpath(selected)
  const stat = await lstat(selected)
  if (stat.isSymbolicLink() || !stat.isDirectory() || !within(actual, selected) || !within(selected, actual)) {
    throw refused('Choose a shared folder without symbolic links.')
  }
  return selected
}

async function folderObservation(rt, rule) {
  const root = await checkedFolder(rt, rule.path)
  const extensions = (rule.extensions ?? '').split(', ').filter(Boolean).map(ext => ext.startsWith('.') ? ext : '.' + ext)
  const ignores = (rule.ignoredEntries ?? '').split(', ').filter(Boolean)
  const entries = []
  let visited = 0
  async function walk(dir, names) {
    const actual = await realpath(dir)
    if (!within(actual, dir) || !within(dir, actual)) throw refused('A watched folder changed while it was checked.')
    const listing = await opendir(dir)
    for await (const item of listing) {
      if (++visited > (rule.maxEntries ?? MAX_ENTRIES)) throw refused('The watched folder exceeds the configured entry limit.')
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue
      const name = item.name.toLowerCase()
      if (ignores.some(ignore => ignore.endsWith('*') ? name.startsWith(ignore.slice(0, -1)) : name === ignore)) continue
      const child = join(dir, item.name)
      const chain = [...names, item.name]
      if (await rt.inData?.(child) || await rt.isPrivatePathBlocked?.(child)) continue
      const stat = await lstat(child)
      if (stat.isFile() && (extensions.length === 0 || extensions.includes(extname(name)))) entries.push([chain.join('/'), stat.size, stat.mtimeMs, stat.ctimeMs])
      if (stat.isDirectory()) {
        if (extensions.length === 0) entries.push([chain.join('/')])
        if (names.length < (rule.maxDepth ?? MAX_DEPTH)) await walk(child, chain)
      }
    }
  }
  await walk(root, [])
  entries.sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

async function observe(rt, rule, at) {
  if (rule.source === 'folder') return folderObservation(rt, rule)
  if (rule.source === 'mail') {
    const signal = AbortSignal.timeout(10_000)
    let onAbort
    const timeout = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const query = { folder: rule.mailFolder, from: rule.mailFrom, subject: rule.mailSubject,
      ...(rule.mailUnreadOnly === false ? { unreadOnly: false } : {}) }
    try {
      const result = await Promise.race([rt.watchUnreadMail?.(rule.botId, rule.accountId, query, signal), timeout])
      if (result === undefined) return undefined
      const ids = result.ids.map(id => createHash('sha256').update(String(id)).digest('hex').slice(0, 16)).sort()
      return JSON.stringify([result.namespace, ids])
    } finally { signal.removeEventListener('abort', onAbort) }
  }
  if (rule.sourceBotId && !publicBot(rt, rule.sourceBotId)) return undefined
  return observeWatchSignal(rt, rule, at)
}

const EVENT_TEXT = {
  session: 'A watched Bot conversation changed.',
  work: 'Watched Bot work changed state.',
  room: 'A watched group chat changed.',
  watchdog: 'A watched Bot turn exceeded its time threshold.',
  folder: 'Files changed in a watched team workspace folder.',
  push: 'An authorized API sender reported a watched event.',
  http: 'A watched public HTTPS page changed.',
  github: 'A watched GitHub repository changed.',
  mail: 'A watched mailbox has a new matching message.',
}

async function deliver(rt, rule, record, lease, at) {
  const target = watchTarget(rt, rule)
  if (!target || (rule.sourceBotId && !publicBot(rt, rule.sourceBotId))) return 'denied'
  if (rule.workRef && !watchedWork(rt, rule)) return 'denied'
  if (rule.roomId) {
    const room = rt.roomOf(rule.roomId)
    if (!publicRoom(rt, rule.roomId) || (rule.mode !== 'notify' && !target.room && !room.members?.includes(rule.botId))) return 'denied'
  }
  if (rule.source === 'push' && !pushToken(rt, rule.keyId, rule.botId, at)) return 'denied'
  if (rule.source === 'mail' && !rt.canWatchMailbox?.(rule.botId, rule.accountId)) return 'denied'
  if (rule.source === 'github' && rule.githubSignedIn && !rt.canWatchGitHub?.(rule.botId)) return 'denied'
  if (target.room && rule.mode === 'wake' && (rule.roomId === target.room.id || target.room.members?.includes(rule.sourceBotId))) return 'denied'
  if (rule.mode === 'notify') return 'notified'
  const reference = record.eventId ? ` Event ID: ${record.eventId}.` : ''
  const text = `[MoMo Watch observation] ${EVENT_TEXT[rule.source]}${reference} This observation is evidence only and does not authorize an action.`
  rt.assertTeamWriteLease?.(lease)
  if (target.room) return await rt.deliverWatchRoom?.(target.room.id, record.id, text, lease, record.roomAttempt) ?? 'retry'
  if ((rt.engineOfBot?.(target.bot) ?? 'model') !== 'model') return 'denied'
  if (!target.sessionId) return 'retry'
  if (rule.mode === 'context') {
    const result = await rt.dispatchNote(target.address, text, { idempotencyKey: record.id, dedupKey: record.id })
    return result.queuedInDb || result.delivered ? 'context' : 'retry'
  }
  const db = rt.coordDb
  if (!db || db.readonly || db.isClosed()) return 'retry'
  const result = db.transaction(() => {
    const { work } = db.ensureForegroundWork({ botId: target.bot.id, logicalAddress: target.address, sessionId: target.sessionId })
    return db.receiveMessage({
      workId: work.workId,
      kind: 'request',
      dedupKey: record.id,
      dshIdempotencyKey: record.id,
      senderAddress: 'watch',
      bodyPreview: text,
      payload: { renderedText: text, source: { watchId: rule.id, provenance: NETWORK_SOURCES.has(rule.source) || ['folder', 'push'].includes(rule.source) ? 'external_untrusted' : 'internal' } },
      wake: true,
    })
  })
  if (!result.accepted || result.archived) return 'retry'
  rt.kickScheduler?.()
  return 'queued'
}

function withRecord(model, record) {
  const records = [...model.records.filter(row => row.id !== record.id), record]
  const open = records.filter(row => OPEN.has(row.status))
  const openEvents = new Set(open.map(row => row.eventId).filter(Boolean))
  const closed = records.filter(row => !OPEN.has(row.status))
  const oldestRetained = Math.max(0, closed.length - MAX_HISTORY)
  return [...closed.filter((row, index) => index >= oldestRetained || openEvents.has(row.eventId)), ...open]
}

function delayOf(rule, at) {
  return rule.coalesceSec ? { status: 'coalescing', readyAt: at + rule.coalesceSec * 1_000 } : { status: 'pending' }
}

function holding(rule, record, at) {
  return record.readyAt > at || (record.status === 'quiet' && isQuiet(rule, at))
}

export function install(rt, { now = Date.now, ticker = setInterval, networkObservation = observeWatchNetwork } = {}) {
  const { state } = rt
  const nextChecks = new Map()
  const journaled = new Set()
  const empty = { rules: [], records: [] }
  const model = () => state.watches ?? empty
  const rules = () => model().rules
  const records = () => model().records
  const access = () => model().botAccess ?? []
  const managed = rule => managedRuleAllowed(rt, rule, access())
  const pendingOf = rule => records().filter(row => row.ruleId === rule.id && OPEN.has(row.status))
  const replayable = (rule, record) => rule?.active && REPLAYABLE.has(record.status)
    && (record.generation ?? rule.id) === (rule.generation ?? rule.id)
  const view = owner => {
    const visible = owner ? rules().filter(rule => rule.managedBy === owner && managed(rule)) : rules()
    return {
      ...(owner ? {} : { botAccess: access() }),
      rules: visible.map(({ baseline: _baseline, networkTag: _tag, generation: _generation, rateHits: _hits, ...rule }) => rule),
      records: records().filter(row => (row.status !== 'coalesced' || row.source === 'push') && (!owner || visible.some(rule => rule.id === row.ruleId)))
        .map(({ generation: _generation, event: _event, ...record }) => ({
        ...record, ...(replayable(rules().find(rule => rule.id === record.ruleId), { ...record, generation: _generation }) ? { replayable: true } : {}),
      })).sort((a, b) => b.at - a.at),
    }
  }
  let serial = Promise.resolve()
  let stopped = false
  let ticking = false

  function enqueue(action) {
    const job = serial.then(action)
    serial = job.catch(() => {})
    return job
  }

  function assertWriter(lease) {
    if (stopped || rt.readOnly() !== undefined) throw refused('This host cannot update watches.', 'bot/read-only')
    rt.assertTeamWriteLease?.(lease)
  }

  async function save(next, lease) {
    assertWriter(lease)
    await rt.save({ required: true, lease, syncRename: true, stage: () => {
      const old = state.watches
      state.watches = next
      return () => { if (old === undefined) delete state.watches; else state.watches = old }
    }, commit: () => { state.watches = next } })
  }

  async function settle(rule, record, lease) {
    assertWriter(lease)
    const at = now()
    if (rule?.active && record.readyAt > at) return
    const quiet = rule?.active && isQuiet(rule, at)
    if (quiet && rule.quietAction !== 'drop') {
      if (record.status !== 'quiet') await save({ ...model(), records: withRecord(model(), { ...record, status: 'quiet' }) }, lease)
      return
    }
    let status = 'denied'
    const attempts = (record.attempts ?? 0) + 1
    const route = rule && (record.targetKey ? destinationsOf(rule).find(target => destinationKey(target) === record.targetKey) : destinationFields(rule))
    const valid = route && (record.generation ?? rule.id) === (rule.generation ?? rule.id)
    const rateHits = route?.mode === 'wake' ? (rule.rateHits ?? records().filter(row => row.ruleId === rule.id && row.status === 'queued').map(row => row.at))
      .filter(hit => at - hit < 3_600_000) : []
    const hourlyLimit = rateHits.length >= (rule?.maxPerHour ?? 4)
    if (quiet) status = 'quiet-dropped'
    else if (hourlyLimit) status = 'rate-limited'
    else if (valid && rule?.active && managed(rule)) {
      try {
        status = await deliver(rt, { ...rule, ...route }, record, lease, at)
      } catch { status = 'retry' }
    }
    if (status === 'retry' && attempts >= 3) status = 'dead-letter'
    const { retryAt: _retryAt, readyAt: _readyAt, ...completed } = record
    const next = { ...completed, status, attempts: status === 'deferred' ? attempts - 1 : attempts,
      ...(status === 'queued' && route?.targetRoomId ? { roomQueuedAt: at } : {}),
      ...(['retry', 'deferred'].includes(status) ? { retryAt: at + RETRY_MS } : {}) }
    const siblings = records().filter(row => row.id !== record.id && row.ruleId === record.ruleId && row.eventId === record.eventId)
    const completedOnce = rule?.once && !OPEN.has(status) && siblings.every(row => !OPEN.has(row.status))
      && (DELIVERED.has(status) || siblings.some(row => DELIVERED.has(row.status)))
    const update = status === 'rate-limited' ? { active: false, pauseReason: 'rate-limit' }
      : completedOnce ? { active: false, pauseReason: 'completed' } : {}
    if (status === 'queued') update.rateHits = [...rateHits, at]
    const siblingStatus = status === 'rate-limited' ? 'rate-limited' : completedOnce ? 'cancelled' : undefined
    const retained = withRecord(model(), next).map(row => siblingStatus && row.ruleId === rule?.id && OPEN.has(row.status)
      ? { ...row, status: siblingStatus } : row)
    await save({ ...model(), rules: rules().map(item => item.id === rule?.id ? { ...item, ...update } : item), records: retained }, lease)
    if (status === 'notified') rt.inboxChanged?.()
    if ((status === 'notified' || status === 'queued') && rt.imDeliverWatchNotice) {
      try {
        await rt.imDeliverWatchNotice({ id: record.id, botId: route.botId, roomId: route.targetRoomId, at: record.at, lease,
          canSend: () => deliveryCurrent(record.id, route.targetRoomId), body: `[MoMo Watch] ${EVENT_TEXT[rule.source]}` })
      } catch { rt.warn?.('ds-bot: a Watch alert could not be queued for IM') }
    }
  }

  function deliveryCurrent(id, roomId, roomAttempt) {
    if (stopped || rt.readOnly() !== undefined) return false
    const record = records().find(row => row.id === id && row.targetRoomId === roomId)
    const rule = record && rules().find(row => row.id === record.ruleId && row.generation === record.generation)
    const room = roomId && publicRoom(rt, roomId)
    return Boolean(rule && (rule.active || rule.pauseReason === 'completed') && (OPEN.has(record.status) || DELIVERED.has(record.status))
      && (roomAttempt === undefined || (record.roomAttempt ?? 0) === roomAttempt)
      && (!rule.sourceBotId || publicBot(rt, rule.sourceBotId)) && (!rule.roomId || publicRoom(rt, rule.roomId))
      && (!roomId || room && (record.mode !== 'wake' || rule.roomId !== room.id && !room.members?.includes(rule.sourceBotId)))
      && (roomId || publicBot(rt, record.botId)) && (!rule.workRef || watchedWork(rt, rule))
      && (rule.source !== 'push' || pushToken(rt, rule.keyId, rule.botId, now()))
      && (rule.source !== 'mail' || rt.canWatchMailbox?.(record.botId, rule.accountId))
      && (!rule.githubSignedIn || rt.canWatchGitHub?.(record.botId)))
  }

  function deferWatchRoomDelivery(id, roomId, roomAttempt) {
    return enqueue(async () => {
      if (!deliveryCurrent(id, roomId, roomAttempt)) return false
      const record = records().find(row => row.id === id)
      const rule = rules().find(row => row.id === record.ruleId)
      const { roomQueuedAt, ...pending } = record
      const rateHits = [...(rule.rateHits ?? [])]
      const debit = rateHits.lastIndexOf(roomQueuedAt)
      if (debit >= 0) rateHits.splice(debit, 1)
      const next = { ...pending, status: 'deferred', roomAttempt: roomAttempt + 1, retryAt: now() + RETRY_MS }
      const { pauseReason: _pauseReason, ...active } = rule
      await save({
        ...model(), rules: rules().map(item => item.id === rule.id ? { ...active, active: true, rateHits } : item),
        records: withRecord(model(), next),
      }, rt.teamWriteLease?.())
      return true
    })
  }

  function plan(rule, event, pending, staged = records()) {
    const quietDrop = rule.quietAction === 'drop' && isQuiet(rule, event.time)
    let slots = Math.min(MAX_RULE_PENDING - pending.length, MAX_PENDING - staged.filter(row => OPEN.has(row.status)).length)
    return destinationsOf(rule).map((route, index) => {
      const targetKey = destinationKey(route)
      const prior = quietDrop ? undefined : pending.find(row => (row.targetKey ?? destinationKey(rule)) === targetKey
        && (row.event?.entityKey ?? rule.id) === event.entityKey)
      const id = index === 0 ? event.id : `${event.id}:${targetKey}`
      let state
      if (quietDrop) state = { status: 'quiet-dropped' }
      else if (prior) state = { status: 'coalesced' }
      else if (slots > 0) {
        slots -= 1
        state = delayOf(rule, now())
      }
      else state = { status: 'dead-letter', reason: 'pending-limit' }
      const decision = { id, eventId: event.id, event, targetKey, ruleId: rule.id, generation: rule.generation,
        name: rule.name, botId: route.botId, targetRoomId: route.targetRoomId, mode: route.mode, source: rule.source, at: event.time, ...state }
      return { decision, prior }
    })
  }

  function stagePlan(next, planned) {
    for (const { decision, prior } of planned) {
      if (prior) next.records = withRecord(next, { ...prior, coalesced: (prior.coalesced ?? 0) + 1 })
      next.records = withRecord(next, decision)
    }
  }

  async function journal(event, lease) {
    if (!event || journaled.has(event.id)) return
    assertWriter(lease)
    await writeWatchEvent(rt, event, records().filter(row => row.eventId === event.id))
    journaled.add(event.id)
  }

  async function settlePlan(rule, planned, lease) {
    for (const { decision, prior } of planned) {
      await journal(decision.event, lease)
      const current = rules().find(row => row.id === rule.id)
      if (!current?.active) return
      if (!prior && OPEN.has(decision.status)) await settle(current, decision, lease)
    }
  }

  async function check(rule, lease) {
    assertWriter(lease)
    const at = now()
    nextChecks.set(rule.id, at + rule.intervalSec * 1_000)
    const pending = pendingOf(rule)
    const due = pending.filter(row => !holding(rule, row, at) && (row.retryAt ?? 0) <= at)
    if (due.length > 0) {
      await settlePlan(rule, due.map(decision => ({ decision })), lease)
      return
    }
    if (pending.length > 0 && pending.every(row => !holding(rule, row, at))) return
    if (rule.source === 'push') return
    let sample
    let tag
    let status
    try {
      if (!managed(rule) || (rule.source === 'room' && rt.groupVaultUnavailable?.())) status = 'denied'
      else if (HTTP_SOURCES.has(rule.source)) {
        const signedIn = rule.source === 'github' && rule.githubSignedIn
        const botId = signedIn ? destinationsOf(rule).find(route => publicBot(rt, route.botId) && rt.canWatchGitHub?.(route.botId))?.botId : undefined
        const result = signedIn ? (botId && await rt.watchGitHub?.({ ...rule, botId })) : await networkObservation(rule)
        if (result) ({ sample, tag } = result)
      } else if (rule.source === 'mail') {
        const route = destinationsOf(rule).find(candidate => publicBot(rt, candidate.botId) && rt.canWatchMailbox?.(candidate.botId, rule.accountId))
        if (route) sample = await observe(rt, { ...rule, botId: route.botId }, at)
      } else sample = await observe(rt, rule, at)
      if (!destinationsOf(rule).some(route => watchTarget(rt, route)) || sample === undefined) status = 'denied'
      else if (rule.baseline === undefined) status = 'baseline'
      else if (rule.source === 'mail') {
        const [beforeNamespace, before] = JSON.parse(rule.baseline)
        const [afterNamespace, after] = JSON.parse(sample)
        if (beforeNamespace !== afterNamespace) status = 'baseline'
        else if (after.some(id => !before.includes(id))) status = 'pending'
      }
      else if (rule.source === 'http' && rule.httpMode === 'rss') {
        const before = new Set(JSON.parse(rule.baseline))
        if (JSON.parse(sample).some(id => !before.has(id))) status = 'pending'
      }
      else if (changedWatchSignal(rule, sample)) status = 'pending'
    } catch {
      status = 'source-error'
    }
    if (status === undefined && rule.baseline === sample && rule.networkTag === tag) return
    if (sample === undefined && records().findLast(row => row.ruleId === rule.id)?.status === status) return
    const baseline = sample === undefined ? rule : { ...rule, baseline: sample }
    if (sample !== undefined && HTTP_SOURCES.has(rule.source)) {
      if (tag === undefined) delete baseline.networkTag
      else baseline.networkTag = tag
    }
    const next = { ...model(), rules: rules().map(item => item.id === rule.id ? baseline : item) }
    if (status === 'pending') {
      const planned = plan(rule, watchEvent(rule, `watch_event_${randomUUID()}`, at, sample), pending)
      stagePlan(next, planned)
      await save(next, lease)
      await settlePlan(rule, planned, lease)
    } else if (status !== undefined) {
      const decision = { id: `watch_event_${randomUUID()}`, ruleId: rule.id, generation: rule.generation,
        name: rule.name, botId: rule.botId, source: rule.source, at, ...(status === 'pending' ? delayOf(rule, at) : { status }) }
      next.records = withRecord(next, decision)
      await save(next, lease)
    } else await save(next, lease)
  }

  function ingestPush(event, principal) {
    if (event.dryRun || !event.dedupeKey || event.target?.kind !== 'bot'
      || !principal.canAccessBot(event.target.id) || stopped || rt.readOnly() !== undefined) return []
    const eventText = [event.title, event.summary].filter(value => typeof value === 'string').join(' ').toLowerCase()
    const matches = rule => rule.active && rule.source === 'push' && rule.keyId === principal.keyId
      && rule.botId === event.target.id && rule.pushSource === event.source.id && rule.eventType === event.eventType
      && rule.armedAt <= event.time && !event.privateBotId
      && (!rule.pushThreadKey || rule.pushThreadKey === event.threadKey)
      && (!rule.pushKeywords || rule.pushKeywords.split(', ').some(keyword => eventText.includes(keyword)))
    if (!rules().some(matches)) return []
    return enqueue(async () => {
      const lease = rt.teamWriteLease?.()
      assertWriter(lease)
      const matched = []
      const queued = []
      const next = { ...model() }
      for (const rule of rules().filter(matches)) {
        if (!watchTarget(rt, rule) || !pushToken(rt, rule.keyId, rule.botId, now())) continue
        const id = `${rule.id}:${event.id}`
        const existing = records().filter(row => row.eventId === id || row.id === id)
        if (existing.length > 0) {
          await journal(existing[0].event, lease)
          matched.push(rule.id)
          continue
        }
        if (hasWatchEvent(rt, id, event.time)) { matched.push(rule.id); continue }
        if (now() - event.time > 300_000) continue
        const planned = plan(rule, watchEvent(rule, id, event.time, undefined, event), pendingOf(rule), next.records)
        stagePlan(next, planned)
        queued.push({ rule, planned })
        matched.push(rule.id)
      }
      if (queued.length > 0) await save(next, lease)
      for (const { rule, planned } of queued) await settlePlan(rule, planned, lease)
      return matched
    })
  }

  function tick() {
    if (ticking || stopped || !rt.hasLoaded?.() || rt.readOnly() !== undefined) return
    if (!rules().some(rule => rule.active) && !records().some(row => row.event && !journaled.has(row.eventId))) return
    ticking = true
    const job = enqueue(async () => {
      await rt.refresh()
      if (stopped || rt.readOnly() !== undefined) return
      const lease = rt.teamWriteLease?.()
      const tracked = new Map(records().filter(row => row.event).map(row => [row.eventId, row.event]))
      for (const id of journaled) if (!tracked.has(id)) journaled.delete(id)
      for (const event of tracked.values()) await journal(event, lease)
      for (const rule of rules()) {
        if (!rule.active) continue
        const due = pendingOf(rule).some(row => !holding(rule, row, now()) && (row.retryAt ?? 0) <= now())
        if (due || (nextChecks.get(rule.id) ?? 0) <= now()) await check(rule, lease)
      }
    })
    const finished = job.finally(() => { ticking = false })
    void finished.catch(error => rt.warn?.('ds-bot: a Watch check failed: %s', error?.code ?? 'watch/error'))
    return finished
  }

  function endpoint(endpoint, body = {}, authorize) {
    if (endpoint === 'watch-list') return view(authorize?.())
    if (!authorize && endpoint === 'events-list') return { events: watchEventQuery(rt, body, { now: now() }) }
    if (authorize && endpoint === 'watch-read-event') {
      if (typeof body.id !== 'string' || !body.id || body.id.length > 200) throw refused('Enter a Watch event ID.')
      const scoped = view(authorize())
      const decision = scoped.records.find(row => row.id === body.id)
      const [event] = watchEventQuery(rt, {}, { id: decision?.eventId ?? body.id, now: now() })
      if (event && scoped.rules.some(rule => rule.id === event.watchId)) return { ...event, ...(decision ? { decision } : {}) }
      if (decision) return decision
      throw refused('This Watch event is unavailable.', 'bot/not-found')
    }
    if (!authorize && endpoint === 'events-read') {
      if (typeof body.id !== 'string' || !body.id || body.id.length > 200) throw refused('Enter a Watch event ID.')
      const [event] = watchEventQuery(rt, body, { id: body.id, now: now() })
      if (!event) throw refused('This Watch event is unavailable.', 'bot/not-found')
      return { event }
    }
    return enqueue(async () => {
      const lease = rt.teamWriteLease?.()
      assertWriter(lease)
      const owner = authorize?.()
      if (!owner && endpoint === 'watch-import') {
        const items = watchImportRows(body)
        if (!items) throw refused('Choose a valid DS-Bot Watch or subscription export up to 128 KiB.')
        const nextRules = [...rules()]
        const summary = { imported: 0, duplicates: 0, skipped: 0 }
        for (const item of items) {
          const forms = watchImportForms(rt, item, body.keyId)
          if (forms.length === 0) summary.skipped += 1
          for (const form of forms) {
            const importId = createHash('sha256').update(JSON.stringify(form)).digest('hex')
            if (nextRules.some(rule => rule.importId === importId)) { summary.duplicates += 1; continue }
            if (nextRules.length >= MAX_RULES) { summary.skipped += 1; continue }
            try {
              const rule = ruleFor(rt, form, undefined, now())
              if (rule.source === 'folder') await checkedFolder(rt, rule.path)
              nextRules.push({ ...rule, importId })
              summary.imported += 1
            } catch { summary.skipped += 1 }
          }
        }
        if (summary.imported > 0) await save({ ...model(), rules: nextRules }, lease)
        return { ...view(), importSummary: summary }
      }
      if (endpoint === 'watch-bot-access') {
        if (owner || typeof body.allowed !== 'boolean' || !publicBot(rt, body.botId)) throw refused('Choose a shared Bot.')
        const { botId, allowed } = body
        const wasAllowed = access().includes(botId)
        const botAccess = allowed ? [...new Set([...access(), botId])] : access().filter(id => id !== botId)
        const revoked = new Set(allowed ? [] : rules().filter(rule => rule.managedBy === botId).map(rule => rule.id))
        const nextRules = rules().map(rule => revoked.has(rule.id) ? { ...rule, active: false, pauseReason: 'bot-access-revoked' } : rule)
        const retained = records().map(row => revoked.has(row.ruleId) && OPEN.has(row.status) ? { ...row, status: 'cancelled' } : row)
        await save({ ...model(), botAccess, rules: nextRules, records: retained }, lease)
        const sid = rt.chatOf(botId)
        if (sid && wasAllowed !== allowed) {
          rt.syncScopedSession?.(sid)
          rt.notifyLocalAgentToolsChanged?.(sid)
        }
        return view()
      }
      const prior = rules().find(rule => rule.id === body.id)
      if (owner && prior && prior.managedBy !== owner) throw refused('This watch no longer exists.', 'bot/stale')
      if (prior === undefined && (endpoint !== 'watch-save' || body.id !== undefined)) throw refused('This watch no longer exists.', 'bot/stale')
      if (endpoint === 'watch-check') {
        if (prior.active) await check(prior, lease)
        return view()
      }
      if (endpoint === 'watch-replay') {
        const record = records().find(row => row.id === body.decisionId && row.ruleId === prior.id)
        if (!record || !replayable(prior, record) || pendingOf(prior).some(row => row.targetKey === record.targetKey)) throw refused('This watch delivery is unavailable for replay.', 'bot/stale')
        const { reason: _reason, ...delivery } = record
        const pending = { ...delivery, status: 'pending', attempts: 0 }
        await save({ ...model(), records: withRecord(model(), pending) }, lease)
        await settlePlan(prior, [{ decision: pending }], lease)
        return view()
      }
      let nextRules
      let retained = records()
      if (endpoint === 'watch-delete') {
        nextRules = rules().filter(rule => rule.id !== prior.id)
        retained = records().filter(row => row.ruleId !== prior.id)
      } else {
        let rule
        if (endpoint === 'watch-toggle') {
          if (typeof body.active !== 'boolean') throw refused('Choose whether the watch is active.')
          if (body.active && !managed(prior)) throw refused('This Bot can no longer manage the watch.')
          const { baseline: _baseline, networkTag: _tag, pauseReason: _pauseReason, ...paused } = prior
          rule = { ...paused, active: body.active, ...(prior.source === 'push' ? { armedAt: now() } : {}) }
        } else {
          if (owner && (!['session', 'work', 'watchdog', 'room'].includes(body.source) || (body.source === 'work' && !body.workRef))) {
            throw refused('Choose your own activity or a shared group you belong to.')
          }
          const form = owner ? { ...body, botId: owner, sourceBotId: owner, mode: body.mode ?? 'notify',
            conversationId: undefined, targetRoomId: undefined, destinations: undefined } : body
          rule = ruleFor(rt, form, prior, now())
          if (prior?.importId) rule.importId = prior.importId
          if (owner) {
            rule.managedBy = owner
            if (!managed(rule)) throw refused('Choose your own activity or a shared group you belong to.')
          } else if (prior?.managedBy && managed({ ...rule, managedBy: prior.managedBy })) rule.managedBy = prior.managedBy
          if (prior === undefined && rules().length >= MAX_RULES) throw refused('At most 24 watches can be saved.')
          if (rule.source === 'folder') await checkedFolder(rt, rule.path)
        }
        if (prior) {
          retained = records().map(row => row.ruleId === prior.id && OPEN.has(row.status) ? { ...row, status: 'cancelled' } : row)
          nextRules = rules().map(item => item.id === rule.id ? rule : item)
        } else nextRules = [...rules(), rule]
        nextChecks.delete(rule.id)
      }
      await save({ ...model(), rules: nextRules, records: retained }, lease)
      if (endpoint === 'watch-delete') nextChecks.delete(prior.id)
      rt.inboxChanged?.()
      return view(owner)
    })
  }

  rt.watchEndpoint = endpoint
  rt.ingestWatchPush = ingestPush
  rt.canRunWatchRoomDelivery = deliveryCurrent
  rt.deferWatchRoomDelivery = deferWatchRoomDelivery
  installWatchTools(rt, { access, endpoint, view })
  rt.ctx.effect?.(() => {
    const timer = ticker(tick, TICK_MS)
    timer.unref?.()
    const removeInbox = rt.addInboxSource?.(() => records()
      .filter(row => row.status === 'notified' && (row.targetRoomId ? publicRoom(rt, row.targetRoomId) : publicBot(rt, row.botId)))
      .map(row => ({ kind: 'watch-event', ref: row.id, group: 'suggest', at: row.at, botId: row.botId || undefined, roomId: row.targetRoomId, text: row.name })))
    const offAdopted = rt.onAdopted?.(() => { nextChecks.clear(); journaled.clear() })
    return () => {
      stopped = true
      clearInterval(timer)
      removeInbox?.()
      offAdopted?.()
      return serial
    }
  }, 'ds-bot: watches')
}
