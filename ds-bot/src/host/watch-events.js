import { cleanText } from './diagnostics.js'

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/
const PRIVATE_ID = /^[A-Za-z0-9_~.-]{1,160}$/
const SECRET_FIELD = /password|passphrase|secret|authorization|cookie|token|(?:api|private|access)[_-]?key/i
const EVENT_TYPES = {
  session: 'session.changed', work: 'work.changed', room: 'room.changed', watchdog: 'watchdog.stalled',
  folder: 'folder.changed', mail: 'mail.unread',
}
const GITHUB_EVENTS = { issues: 'github.issue.changed', pulls: 'github.pr.state_changed', runs: 'github.pr.ci_changed', reviews: 'github.pr.review', events: 'github.event' }

const monthOf = at => new Date(at).toISOString().slice(0, 7)
const bookOf = (month, id) => id ? `events-priv-${id}-${month}` : `events-${month}`

function eventType(rule, sample) {
  if (rule.signal) return `${rule.source}.${rule.signal}`
  if (rule.source === 'github') return GITHUB_EVENTS[rule.githubMode]
  if (rule.source !== 'http') return EVENT_TYPES[rule.source]
  if (rule.httpMode === 'rss') return 'http.rss_item'
  if (rule.httpMode === 'both' || rule.httpMode === 'health') {
    const statusOf = value => Number(rule.httpMode === 'both' ? JSON.parse(value)[0] : value)
    const healthy = status => status >= 200 && status < 400
    const before = statusOf(rule.baseline)
    const after = statusOf(sample)
    if (healthy(before) && !healthy(after)) return 'http.health_down'
    if (!healthy(before) && healthy(after)) return 'http.health_recovered'
  }
  return 'http.content_changed'
}

export function watchEvent(rule, id, at, sample, push) {
  const type = push?.eventType ?? eventType(rule, sample)
  const kind = rule.source
  const trust = ['session', 'work', 'room', 'watchdog'].includes(kind) ? 'internal' : 'external_untrusted'
  return {
    id, time: at, eventType: type, source: { kind, id: push?.source.id ?? rule.sourceBotId ?? rule.roomId ?? rule.id },
    trust, watchId: rule.id,
    threadKey: push?.threadKey ?? '',
    entityKey: push?.entityKey ?? rule.id,
    title: rule.name,
    ...(rule.roomId ? { sourceRoomId: rule.roomId } : {}),
    ...(rule.sourceBotId ? { sourceBotId: rule.sourceBotId } : {}),
    ...(push ? { relatedEventId: push.id } : {}),
  }
}

export function hasWatchEvent(rt, id, time) {
  return rt.ledger?.records?.(bookOf(monthOf(time))).some(row => row.recordKind === 'event' && row.id === id) ?? false
}

export async function writeWatchEvent(rt, event, rows) {
  const ledger = rt.ledger
  if (!event || !ledger?.append || !ledger.records || !ledger.written) return
  const book = bookOf(monthOf(event.time))
  if (!hasWatchEvent(rt, event.id, event.time)) {
    ledger.append(book, {
      ...event, recordKind: 'event', seq: ledger.lastSeq(book) + 1,
      deliveryPlan: rows.map(row => ({ botId: row.botId || undefined, roomId: row.targetRoomId, mode: row.mode, deliveryKey: row.id, targetKey: row.targetKey })),
    })
  }
  await ledger.written(book)
}

function accessible(rt, event, privateId) {
  if (event.recordKind !== 'event' || typeof event.source?.kind !== 'string' || !Number.isFinite(event.time)
    || Boolean(event.privateBotId) !== Boolean(privateId) || event.privateBotId && event.privateBotId !== privateId) return false
  const botId = event.sourceBotId ?? (event.target?.kind === 'bot' ? event.target.id : undefined)
  const bot = botId && rt.botOf(botId)
  if (!privateId && botId && (!bot || bot.private || bot.privacy)) return false
  const roomId = event.sourceRoomId ?? (event.target?.kind === 'group' ? event.target.id : undefined)
  if (roomId) {
    const room = rt.roomOf(roomId)
    if (!room || room.private || rt.groupVaultUnavailable?.()) return false
  }
  return true
}

function textOf(rt, value, maxLength) {
  return typeof value === 'string' ? cleanText(value, { maxLength, redactPaths: false, redact: rt.redactSecrets ?? (text => text) }) : undefined
}

function safePayload(rt, value, depth = 0, remaining = { nodes: 64 }) {
  if (remaining.nodes-- <= 0) return undefined
  if (typeof value === 'string') return textOf(rt, value, 512)
  if (value === null || ['boolean', 'number'].includes(typeof value)) return value
  if (typeof value !== 'object') return undefined
  if (depth >= 4) return '[…]'
  if (Array.isArray(value)) return value.slice(0, 12).map(item => safePayload(rt, item, depth + 1, remaining))
  return Object.fromEntries(Object.entries(value).slice(0, 12).map(([key, item]) => [
    textOf(rt, key, 80), SECRET_FIELD.test(key) ? '[redacted]' : safePayload(rt, item, depth + 1, remaining),
  ]))
}

function viewEvent(rt, event, raw) {
  return {
    id: event.id, time: event.time, eventType: event.eventType, trust: event.trust,
    watchId: event.watchId, privateBotId: event.privateBotId, relatedEventId: event.relatedEventId,
    source: { kind: event.source.kind, id: textOf(rt, event.source.id, 120) },
    title: textOf(rt, raw?.title ?? event.title, 200),
    summary: textOf(rt, raw?.summary ?? event.summary, 500),
    threadKey: textOf(rt, event.threadKey, 160),
    dryRun: event.dryRun === true,
    ...(raw && { body: raw.payload === undefined ? textOf(rt, raw.body, 2_000) : undefined, payload: safePayload(rt, raw.payload) }),
  }
}

export function watchEventQuery(rt, body, { id, now = Date.now() } = {}) {
  if (!rt.ledger?.records) return []
  const privateId = typeof body.privateBotId === 'string' && PRIVATE_ID.test(body.privateBotId) ? body.privateBotId : undefined
  if (body.privateBotId !== undefined && (!privateId || !(rt.botOf(privateId)?.private || rt.botOf(privateId)?.privacy))) return []
  const current = new Date(now)
  const months = body.month === undefined ? Array.from({ length: 12 }, (_, offset) => monthOf(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - offset)))
    : typeof body.month === 'string' && MONTH.test(body.month) ? [body.month] : []
  const limit = id ? 1 : Number.isInteger(body.limit) ? Math.min(Math.max(body.limit, 1), 100) : 50
  const result = []
  for (const month of months) {
    const sources = [...(body.includeShared === false ? [] : [undefined]), ...(privateId ? [privateId] : [])]
    const matching = sources.flatMap(scope => {
      const book = bookOf(month, scope)
      const filter = row => accessible(rt, row, scope)
        && (id === undefined || id === row.id)
        && (body.kind === undefined || body.kind === row.source?.kind)
        && (body.watchId === undefined || body.watchId === row.watchId)
        && (body.sourceId === undefined || body.sourceId === row.source?.id)
        && (body.threadKey === undefined || body.threadKey === row.threadKey)
        && (body.eventType === undefined || body.eventType === row.eventType)
      const rows = rt.ledger.tail ? rt.ledger.tail(book, { limit, filter }) : rt.ledger.records(book).filter(filter).slice(-limit)
      return rows.map(row => ({
        row,
        raw: id ? (row.relatedEventId ? rt.ledger.records(book).find(event => event.id === row.relatedEventId && accessible(rt, event, scope)) : row) : undefined,
      }))
    }).sort((left, right) => right.row.time - left.row.time)
    result.push(...matching.slice(0, limit - result.length).map(({ row, raw }) => viewEvent(rt, row, raw)))
    if (result.length >= limit) break
  }
  return result
}
