import { readSessionEvents } from './services.js'

export const WATCH_SIGNALS = {
  session: ['turn_done', 'idle', 'blocked', 'error', 'reply', 'part_switch'],
  work: ['completed', 'blocked', 'failed', 'stale'],
  room: ['message', 'member_done', 'goal_change', 'task_change'],
}

const BLOCKED = new Set(['waiting', 'paused', 'needs_verification'])
const ACTIVE = new Set(['queued', 'running', 'waiting'])

function sharedWork(rt, item) {
  if (!item || item.apiRunId || item.privacyScoped || item.kind === 'foreground') return false
  const bot = rt.botOf(item.botId)
  const room = item.roomId ? rt.roomOf(item.roomId) : undefined
  return bot && bot.private !== true && bot.privacy !== true && (!item.roomId || (room && room.private !== true))
}

export function watchedWork(rt, rule) {
  const db = rt.existingCoordDb?.()
  const item = db?.getWork?.(rule.workRef) ?? db?.getWorkByRef?.(rule.workRef)
  return sharedWork(rt, item) && item.botId === rule.sourceBotId ? item : undefined
}

function stale(item, at, seconds) {
  return ACTIVE.has(item.status) && Number.isFinite(item.updatedAt) && at - item.updatedAt >= seconds * 1_000
}

function workMatches(item, rule, at) {
  switch (rule.signal) {
    case 'completed': return item.status === 'done'
    case 'blocked': return BLOCKED.has(item.status)
    case 'failed': return item.status === 'failed'
    case 'stale': return stale(item, at, rule.staleAfterSec)
    default: return false
  }
}

function workOf(rt, rule, at) {
  const db = rt.existingCoordDb?.()
  const target = rule.workRef ? watchedWork(rt, rule) : undefined
  if (rule.workRef && !target) return undefined
  const works = target ? [target] : (db?.listWorks({ botId: rule.sourceBotId, limit: rule.signal ? 100 : 30 }) ?? []).filter(item => sharedWork(rt, item))
  if (rule.source === 'watchdog') return stale(target, at, rule.staleAfterSec) ? target.workId : ''
  return JSON.stringify((rule.signal ? works.filter(item => workMatches(item, rule, at)) : works).map(item => [item.workId, item.status]).sort())
}

function roomSnapshot(rt, rule, room) {
  const book = 'group-' + room.id
  if (rule.signal === 'goal_change') return JSON.stringify([room.goal?.id, room.goal?.revision, room.goal?.status])
  if (rule.signal === 'task_change' || rule.signal === 'member_done') {
    const works = (rt.existingCoordDb?.()?.listWorks({ kind: 'room_work', roomId: room.id, limit: 100 }) ?? [])
      .filter(item => sharedWork(rt, item) && (rule.signal === 'task_change' || item.status === 'done'))
    return JSON.stringify(works.map(item => [item.workId, item.status]).sort())
  }
  if (rule.signal === 'message') {
    return String(rt.ledger.tail(book, { limit: 1, filter: row => row.session !== true && row.kind === undefined }).at(-1)?.seq ?? 0)
  }
  return String(rt.ledger.lastSeq(book))
}

function sessionMatches(event, signal) {
  const ended = event?.type === 'turn/end'
  const reason = event?.data?.reason?.kind
  if (signal === 'turn_done') return ended && reason === 'completed'
  if (signal === 'idle') return ended
  if (signal === 'blocked') return ended && reason === 'yielded'
  if (signal === 'error') return ended && reason === 'error'
  return signal === 'reply' && event?.type === 'assistant/message'
}

export async function observeWatchSignal(rt, rule, at) {
  if (rule.source === 'room') {
    const room = rt.roomOf(rule.roomId)
    return !room || room.private === true ? undefined : roomSnapshot(rt, rule, room)
  }
  if (rule.source === 'work' || rule.source === 'watchdog' && rule.workRef) return workOf(rt, rule, at)
  const sid = rt.chatOf(rule.sourceBotId)
  if (!sid) return undefined
  const live = rt.live?.get(sid)
  if (rule.source === 'watchdog') {
    const stalled = live?.turn !== undefined && Number.isFinite(live.since) && at - live.since >= rule.staleAfterSec * 1_000
    return stalled ? `${sid}:${live.turn}` : ''
  }
  if (rule.signal === 'part_switch') return sid
  const positions = rule.signal ? 180 : 1
  const page = await readSessionEvents(rt.ctx.sessionController, { address: { kind: 'session', sessionId: sid }, maxMessages: positions }, AbortSignal.timeout(4_000))
  if (!rule.signal) return JSON.stringify([sid, page.cursor ?? page.records.at(-1)?.event?.seq ?? 0])
  const match = page.records.findLast(({ event }) => sessionMatches(event, rule.signal))?.event?.seq
  const [priorSession, priorMatch] = rule.baseline === undefined ? [] : JSON.parse(rule.baseline)
  const recorded = priorSession === sid ? priorMatch : 0
  const selected = rule.signal === 'idle' && live?.turn !== undefined ? recorded : Math.max(recorded, match ?? 0)
  return JSON.stringify([sid, selected])
}

export function changedWatchSignal(rule, sample) {
  if (rule.source === 'watchdog') return Boolean(sample) && rule.baseline !== sample
  const entering = (rule.source === 'work' && rule.signal) || (rule.source === 'room' && ['member_done', 'task_change'].includes(rule.signal))
  if (entering) {
    const previous = new Map(JSON.parse(rule.baseline))
    return JSON.parse(sample).some(([id, status]) => previous.get(id) !== status)
  }
  if (rule.source === 'session' && rule.signal && rule.signal !== 'part_switch') {
    const [sid, seq] = JSON.parse(sample)
    const [priorSid, priorSeq] = JSON.parse(rule.baseline)
    return sid === priorSid && seq > priorSeq
  }
  return rule.baseline !== sample
}
