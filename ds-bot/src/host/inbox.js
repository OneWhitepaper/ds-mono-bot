// The inbox: everything across the team that waits on the user, in one list.
// It is derived from the state that already holds each thing — approvals, cards,
// requests, holds, blocked Bots, proposals — and adds no record of its
// own. Every surface reads this one list: the sidebar's counts and marks, the inbox
// page, the phone's Needs you page and its pushes, and the desktop notifications.
//
// Groups, in the order they are worked:
//   decide  — a Bot stopped on the user's answer;
//   fix     — a Bot or group that cannot go on until something is fixed;
//   suggest — proposals that stop nothing.
// Inside a group the item that has waited longest comes first.
import { SOURCE_KIND } from './constants.js'

import { groupBlockSession, pendingPartSwitchSession } from './store.js'

function parseEventAlertTargets(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  if (Array.isArray(body.items)) {
    const out = []
    for (const entry of body.items.slice(0, 200)) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        out.push({ ref: entry.trim() })
      } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.ref === 'string' && entry.ref.trim() !== '') {
        out.push({
          ref: entry.ref.trim(),
          ...(typeof entry.at === 'number' && Number.isFinite(entry.at) ? { at: entry.at } : {}),
        })
      } else {
        return null
      }
    }
    return out
  }
  if (Array.isArray(body.refs)) {
    const out = []
    for (const ref of body.refs.slice(0, 200)) {
      if (typeof ref === 'string' && ref.trim() !== '') out.push({ ref: ref.trim() })
      else return null
    }
    return out
  }
  if (typeof body.ref === 'string' && body.ref.trim() !== '') {
    return [{
      ref: body.ref.trim(),
      ...(typeof body.at === 'number' && Number.isFinite(body.at) ? { at: body.at } : {}),
    }]
  }
  return null
}

// The channel endpoints that act on the inbox's dismissible items. Both routes are
// registered here (channel.js keeps no inline cases for them): writes, so read-only
// windows are refused by the registry's default.
export function inboxRoutes(rt) {
  return {
    'dismiss-blocked': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        // Dismiss one or more blocked-Bot failure notices from Inbox without retrying.
        const targets = Array.isArray(body.items)
          ? body.items.slice(0, 200)
          : typeof body.botId === 'string' && body.botId.trim() !== ''
            ? [{ botId: body.botId.trim(), ...(typeof body.at === 'number' && Number.isFinite(body.at) ? { at: body.at } : {}) }]
            : null
        if (targets === null) throw Object.assign(new Error('Choose a Bot first'), { code: 'bot/invalid' })
        return rt.dismissBlocked(targets)
      },
    },
    'dismiss-event-alert': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        // Dismiss one or more event-alert notices (watch pause alerts or notify alerts).
        const targets = parseEventAlertTargets(body)
        if (targets === null) throw Object.assign(new Error('Choose an alert first'), { code: 'bot/invalid' })
        if (typeof rt.dismissEventAlert !== 'function') return { dismissed: [] }
        return rt.dismissEventAlert(targets)
      },
    },
  }
}

export const INBOX_GROUPS = ['decide', 'fix', 'suggest']
const GROUP_OF = {
  approval: 'decide', question: 'decide', view: 'decide', secret: 'decide', connector: 'decide', mail: 'decide',
  computer: 'decide', handoff: 'decide', goal: 'decide',
  blocked: 'fix', model: 'fix', paused: 'fix', 'room-paused': 'fix',
  learning: 'suggest',
}
const TEXT_MAX = 300
const clip = value => (typeof value === 'string' ? value.trim().slice(0, TEXT_MAX) : '')
const time = value => (Number.isFinite(value) ? value : 0)
const JOURNAL_LIMIT = 1000
const JOURNAL_AGE = 30 * 24 * 60 * 60 * 1000
const identifier = value => typeof value === 'string' && value !== '' && value.length <= 1024

// Only source identifiers belong in the journal; card payloads can contain secrets,
// commands, email recipients or other private text that must not be duplicated.
function recordOf(item) {
  if (!item || !identifier(item.id) || !identifier(item.kind) || !identifier(item.ref) || !INBOX_GROUPS.includes(item.group)) return undefined
  const record = { id: item.id, kind: item.kind, group: item.group, ref: item.ref, at: time(item.at) }
  for (const key of ['botId', 'roomId', 'sessionId', 'taskId', 'agentId']) if (identifier(item[key])) record[key] = item[key]
  return record
}

// An extra source's items, kept to the shape every client reads.
function sourceItem(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  const ref = typeof raw.ref === 'string' ? raw.ref : ''
  const group = INBOX_GROUPS.includes(raw.group) ? raw.group : 'fix'
  if (kind === '' || ref === '') return undefined
  return {
    id: `${kind}:${ref}`, kind, group, ref, at: time(raw.at),
    ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
    ...(typeof raw.roomId === 'string' ? { roomId: raw.roomId } : {}),
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.taskId === 'string' && raw.taskId !== '' ? { taskId: raw.taskId } : {}),
    ...(typeof raw.agentId === 'string' ? { agentId: raw.agentId } : {}),
    ...(raw.requester?.kind === 'agent' ? { requester: raw.requester } : {}),
    ...(typeof raw.to === 'string' ? { to: raw.to } : {}),
    ...(clip(raw.text) ? { text: clip(raw.text) } : {}),
  }
}

export function install(rt) {
  const { state } = rt
  const sources = new Set()
  const listeners = new Set()
  const changeListeners = new Set()
  let journalTimer
  let journalDirty = false
  let stopped = false

  // Where a card was asked: the Bot, and the group or background task it was asked in.
  const ownerOf = (sessionId) => {
    const task = rt.taskOwners?.get(sessionId)
    const group = rt.groupOwners?.get(sessionId)
    const botId = rt.selfOf?.(sessionId) ?? task?.botId ?? group?.botId
    const roomId = group?.roomId ?? task?.roomId ?? (rt.roomOf?.(sessionId) ? sessionId : undefined)
    return { botId, roomId: roomId ?? undefined, taskId: task?.taskId }
  }
  // A card left in an earlier segment of a chat is not shown there any more.
  const archived = sessionId => rt.pastOwners?.has?.(sessionId) === true
  // A card asked in a background task does not stop the Bot's own chat.
  const task = ({ taskId }) => (taskId === undefined ? {} : { taskId })
  const known = (botId, roomId, requester) => (typeof botId === 'string' && rt.botOf(botId) !== undefined) || (typeof roomId === 'string' && rt.roomOf(roomId) !== undefined)
    || (requester?.kind === 'agent' && rt.agentTeam?.activeRequester(requester) === true)
  const where = ({ botId, roomId, sessionId }) => ({
    ...(typeof botId === 'string' && rt.botOf(botId) !== undefined ? { botId } : {}),
    ...(typeof roomId === 'string' && rt.roomOf(roomId) !== undefined ? { roomId } : {}),
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
  })

  function collect(precomputed) {
    const items = []
    const add = (kind, ref, at, place, extra = {}) => {
      if (!known(place.botId, place.roomId)) return
      items.push({ id: `${kind}:${ref}`, kind, group: GROUP_OF[kind], ref: String(ref), at: time(at), ...where(place), ...extra })
    }

    // Tool approvals in a Bot's chat, a group, or a background task. One the model is
    // still reviewing is not the user's yet; one this window cannot answer is another's.
    for (const approval of precomputed?.approvals ?? rt.approvalsView?.() ?? []) {
      if (approval.answerable === false || approval.review?.status === 'reviewing') continue
      const code = clip(approval.detail?.code)
      const note = clip(approval.detail?.text)
      add('approval', approval.id, approval.at, approval, {
        tool: String(approval.tool ?? ''),
        ...(code ? { text: code } : {}),
        ...(note ? { note } : {}),
        ...(approval.taskId !== undefined ? { taskId: approval.taskId } : {}),
        ...(approval.taskTitle ? { taskTitle: clip(approval.taskTitle) } : {}),
      })
    }

    // Question and view cards, by the Session they were asked in.
    for (const [sessionId, card] of Object.entries(state.questions ?? {})) {
      if (card?.id === undefined || archived(sessionId)) continue
      const owner = ownerOf(sessionId)
      add('question', card.id, card.askedAt, { ...owner, sessionId }, { text: clip(card.question), ...task(owner) })
    }
    for (const [sessionId, card] of Object.entries(state.views ?? {})) {
      if (card?.id === undefined || archived(sessionId)) continue
      const owner = ownerOf(sessionId)
      add('view', card.id, card.askedAt, { ...owner, sessionId }, { text: clip(card.title), ...task(owner) })
    }

    // Requests a Bot made through a card: a secret, a connector, an email to send.
    const pending = (map, each, sessionOf = (_botId, request) => request.sessionId) => {
      for (const [botId, list] of Object.entries(map ?? {})) {
        for (const request of Array.isArray(list) ? list : []) {
          if ((request?.status !== 'pending' && request?.answerPending !== true) || request.id === undefined || request.id === '') continue
          const sessionId = sessionOf(botId, request)
          if (sessionId !== undefined && archived(sessionId)) continue
          each(botId, request, sessionId)
        }
      }
    }
    const requestPlace = (botId, request) => {
      const owner = ownerOf(request.sessionId)
      return [{ ...owner, botId, sessionId: request.sessionId }, task(owner)]
    }
    pending(state.secretRequests, (botId, request, sessionId) => {
      if (request.roomId !== undefined && sessionId === undefined) return
      const [place, extra] = request.roomId === undefined ? requestPlace(botId, request) : [{ botId }, {}]
      add('secret', request.id, request.askedAt, place, { text: clip(request.name), need: request.kind === 'replace' ? 'replace' : request.kind === 'fill' ? 'fill' : 'allow', ...extra })
    }, (botId, request) => request.roomId === undefined ? request.sessionId : rt.actionableGroupSecretSession(botId, request))
    pending(state.connectorRequests, (botId, request) => {
      const [place, extra] = requestPlace(botId, request)
      add('connector', request.id, request.askedAt, place, { text: clip(request.name || request.connectorId), connectorId: String(request.connectorId ?? ''), ...extra })
    })
    pending(state.mailRequests, (botId, request) => {
      const [place, extra] = requestPlace(botId, request)
      add('mail', request.id, request.askedAt, place, { text: clip(request.subject), to: clip(request.to), ...extra })
    })

    // A Bot waiting for the user to let it use an app, or to finish a step in its
    // browser or on the computer that it handed over.
    const computer = precomputed?.computerLive ?? rt.computerLive?.() ?? {}
    for (const ask of Object.values(computer.asks ?? {})) {
      add('computer', ask.id, ask.at, ask, { text: clip(ask.appName) })
    }
    for (const [botId, hold] of Object.entries(computer.holds ?? {})) {
      const legacyBotReason = typeof hold?.reason === 'string' && hold.reason !== '' && hold.reason !== 'takeover'
      if (hold?.by !== 'bot' && hold?.fromBot !== true && hold?.callId === undefined && !legacyBotReason) continue
      add('handoff', hold.id ?? botId, hold.at, { botId, sessionId: rt.chatOf?.(botId) }, { surface: 'computer', text: clip(hold.note), reason: String(hold.reason ?? '') })
    }
    for (const [botId, hold] of Object.entries(precomputed?.browserHolds ?? rt.browserChannel?.holdSnapshot?.() ?? {})) {
      if (hold?.callId === undefined) continue
      add('handoff', hold.callId, hold.at, { botId, sessionId: hold.sessionId ?? rt.chatOf?.(botId) }, { surface: 'browser', text: clip(hold.note || hold.reason), reason: String(hold.reason ?? '') })
    }

    for (const room of Object.values(state.rooms ?? {})) {
      // A group goal whose admin found nothing left to do without the user.
      const goal = room.goal
      if (goal?.status === 'active' && goal.idle === true) {
        const stage = (goal.stages ?? [])[goal.current]
        add('goal', goal.id ?? room.id, goal.updatedAt, { roomId: room.id, botId: room.admin ?? undefined }, { text: clip(stage?.title ?? goal.title) })
      }
      // A group stopped at its relay limit, waiting for Continue.
      if (room.idlePaused != null) {
        add('room-paused', room.id, room.idlePaused.at, { roomId: room.id }, { limit: room.idlePaused.limit, count: room.idlePaused.count })
      }
    }

    // A Bot a model failure stopped, or one still waiting for a model to be picked —
    // known only once the model list has been read.
    const catalogKnown = (rt.cachedCatalog?.() ?? []).length > 0
    for (const bot of Object.values(state.bots ?? {})) {
      if (bot.blocked != null) {
        const { roomId } = bot.blocked
        const liveSessionId = roomId === undefined
          ? (rt.chatOf?.(bot.id) ?? bot.blocked.sessionId)
          : groupBlockSession(state.rooms, bot.id, bot.blocked)
        const pendingSwitchSid = roomId !== undefined && liveSessionId === undefined
          ? pendingPartSwitchSession(state.switching, state.rooms, bot.id, bot.blocked)
          : undefined
        if (roomId !== undefined && liveSessionId === undefined && pendingSwitchSid === undefined) continue
        const sessionId = liveSessionId ?? pendingSwitchSid
        // The DM repair action has always followed its current part.
        const target = roomId === undefined ? { sessionId } : { sessionId, roomId }
        add('blocked', bot.id, bot.blocked.at, { botId: bot.id, ...target }, {
          text: String(bot.blocked.code ?? ''),
          ...(bot.blocked.status !== undefined ? { status: bot.blocked.status } : {}),
          ...(bot.blocked.provider ? { provider: String(bot.blocked.provider) } : {}),
        })
      } else if (bot.kickoff != null && catalogKnown && rt.isUsable?.(bot.model) === false) {
        add('model', bot.id, bot.createdAt, { botId: bot.id, sessionId: rt.chatOf?.(bot.id) })
      }
    }

    // Work handed to another Bot that stopped on a loop or a question for the user.
    for (const work of rt.pausedWorksView?.() ?? []) {
      if (rt.agentTeam?.isAgentWork(work.id)) continue
      add('paused', work.id, work.at, { botId: work.from ?? work.to ?? undefined, ...(work.roomId ? { roomId: work.roomId } : {}) }, {
        text: clip(work.question || work.goal),
        ...(work.to ? { to: work.to } : {}),
        ...(work.kind ? { reason: String(work.kind) } : {}),
      })
    }

    for (const work of rt.agentTeam?.views() ?? []) {
      if (!rt.agentTeam.activeRequester(work.requester) || (!work.canAnswer && !['paused', 'needs_verification', 'failed'].includes(work.status))) continue
      items.push({
        id: 'agent-work:' + work.id, kind: 'agent-work', group: work.canAnswer ? 'decide' : 'fix', ref: work.id,
        at: time(work.updatedAt), sessionId: work.requester.sessionId, agentId: work.requester.agentId,
        requester: work.requester, to: work.targetBotId, text: clip(work.pendingQuestion || work.reason || work.goal),
      })
    }

    // Skills and AGENTS.md rules a Bot proposes to keep.
    for (const [botId, proposals] of Object.entries(precomputed?.learning ?? rt.learningView?.() ?? {})) {
      for (const proposal of proposals) {
        const label = proposal.kind === 'agents' ? `${proposal.folder}/AGENTS.md` : `skills/${proposal.name}/SKILL.md`
        add('learning', proposal.id, proposal.at, { botId, sessionId: rt.chatOf?.(botId) }, { text: clip(label), proposal: proposal.kind === 'agents' ? 'agents' : 'skill' })
      }
    }

    // Sources other modules add (event alerts, a stalled turn).
    for (const source of sources) {
      let extra
      try { extra = source() } catch (error) { rt.warn?.('ds-bot: an inbox source failed: %s', error?.message ?? error); continue }
      for (const raw of Array.isArray(extra) ? extra : []) {
        const item = sourceItem(raw)
        if (item !== undefined && known(item.botId, item.roomId, item.requester)) items.push(item)
      }
    }

    const order = item => INBOX_GROUPS.indexOf(item.group)
    const seen = new Set()
    return items
      .filter(item => (seen.has(item.id) ? false : (seen.add(item.id), true)))
      .sort((a, b) => order(a) - order(b) || a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  const readableSessions = () => {
    const ids = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      ids.add(bot.sessionId ?? bot.id)
      for (const conversation of bot.conversations ?? []) if (!conversation.archived) ids.add(conversation.sessionId)
    }
    for (const room of Object.values(state.rooms ?? {})) ids.add(rt.sessionOfRoom?.(room) ?? room.sessionId ?? room.id)
    for (const work of rt.agentTeam?.views() ?? []) if (rt.agentTeam.activeRequester(work.requester)) ids.add(work.requester.sessionId)
    return ids
  }
  const recordSourceExists = item => {
    if (item.agentId !== undefined) return state.agents?.[item.agentId]?.sessions?.includes(item.sessionId) === true
    if (item.roomId !== undefined) return rt.roomOf(item.roomId) !== undefined
    const bot = rt.botOf(item.botId)
    if (!bot) return false
    if (item.sessionId === undefined) return true
    return [bot.id, bot.sessionId, ...(bot.segments ?? []).map(part => part.sessionId),
      ...(bot.conversations ?? []).flatMap(conversation => [conversation.id, conversation.sessionId, ...(conversation.segments ?? []).map(part => part.sessionId)]),
      ...(bot.tasks ?? []).flatMap(task => [task.sessionId, ...(task.segments ?? []).map(part => part.sessionId)]),
    ].includes(item.sessionId)
  }
  const scheduleJournal = () => {
    if (journalTimer !== undefined || stopped || rt.readOnly?.() !== undefined) return
    journalTimer = setTimeout(() => {
      journalTimer = undefined
      if (!journalDirty || stopped || rt.readOnly?.() !== undefined) return
      const snapshot = state.inboxJournal
      void rt.save({ required: true, journalFlush: true }).then(() => {
        if (state.inboxJournal === snapshot) {
          journalDirty = false
          clearTimeout(journalTimer)
          journalTimer = undefined
        }
      }).catch(error => rt.warn?.('ds-bot: saving the inbox journal failed: %s', error?.message ?? error))
    }, 0)
    journalTimer.unref?.()
  }
  const journalOf = (items) => {
    const now = Date.now()
    const raw = state.inboxJournal
    const writable = !stopped && rt.hasLoaded?.() !== false && rt.readOnly?.() === undefined
    const records = items.map(recordOf).filter(Boolean)
    const pending = records.slice(0, JOURNAL_LIMIT)
    const current = new Map(records.map(item => [item.id, item]))
    const history = []
    const seen = new Set()
    const addHistory = rawItem => {
      const item = recordOf(rawItem)
      if (!item || !recordSourceExists(item) || !Number.isFinite(rawItem.resolvedAt)
        || rawItem.resolvedAt < now - JOURNAL_AGE || rawItem.resolvedAt > now) return
      const key = JSON.stringify([item.id, item.at, rawItem.resolvedAt])
      if (seen.has(key)) return
      seen.add(key)
      history.push({ ...item, resolvedAt: rawItem.resolvedAt })
    }
    for (const item of Array.isArray(raw?.history) ? raw.history : []) addHistory(item)
    for (const rawItem of writable && Array.isArray(raw?.pending) ? raw.pending : []) {
      const item = recordOf(rawItem)
      if (!item || !recordSourceExists(item)) continue
      const next = current.get(item.id)
      if (!next || next.at !== item.at) addHistory({ ...item, resolvedAt: now })
    }
    history.sort((a, b) => b.resolvedAt - a.resolvedAt || b.at - a.at || a.id.localeCompare(b.id))
    const entries = Object.entries(raw?.reads && typeof raw.reads === 'object' ? raw.reads : {})
    const sessions = entries.length ? readableSessions() : undefined
    const reads = Object.fromEntries(entries
      .filter(([id, value]) => sessions.has(id) && Number.isSafeInteger(value?.turn) && value.turn >= -1 && Number.isFinite(value.at) && value.at >= 0)
      .sort(([, a], [, b]) => b.at - a.at).slice(0, JOURNAL_LIMIT)
      .map(([id, value]) => [id, { turn: value.turn, at: value.at, ...(value.unread === true ? { unread: true } : {}) }]))
    const journal = { pending, history: history.slice(0, JOURNAL_LIMIT), reads }
    if (writable && JSON.stringify(raw) !== JSON.stringify(journal)) {
      state.inboxJournal = journal
      journalDirty = raw !== undefined || pending.length > 0 || history.length > 0 || Object.keys(reads).length > 0
    }
    if (writable && journalDirty) scheduleJournal()
    return journal
  }
  const conversationFacts = () => {
    let agents
    try { agents = rt.ctx.get?.('agents') } catch { /* The optional service may not be available in this host. */ }
    const passive = message => message?.source?.silent === true || message?.source?.form === 'snapshot'
      || ['working-directory', 'runtime-context', 'time-context', 'ds-bot-time-context', 'bot-memory', 'skill-catalog', 'compact-checkpoint'].includes(message?.source?.kind)
      || (message?.source?.kind === SOURCE_KIND && ['note', 'cancelled', 'stopped', 'task-handoff'].includes(message.source.role))
    const entries = []
    for (const bot of Object.values(state.bots ?? {})) {
      const conversations = rt.conversationView?.(bot) ?? [{ sessionId: bot.sessionId ?? bot.id }, ...(bot.conversations ?? [])]
      for (const conversation of conversations) {
        const sessionId = conversation.sessionId
        if (conversation.archived || !identifier(sessionId)) continue
        const tail = rt.chatTail?.(sessionId)
        const live = rt.live?.get?.(sessionId)
        const agent = agents?.get?.(sessionId)
        const running = agent?.status === 'running' || live?.turn !== undefined || live?.pending !== undefined || live?.carry !== undefined
          || (rt.unreadOf?.(sessionId)?.length ?? 0) > 0 || (agent?.inbox?.nextTurn?.length ?? 0) > 0
          || agent?.inbox?.nextStep?.some(message => !passive(message)) === true
        const turns = [tail?.latestTurn, rt.latestTurnOf?.(sessionId)].filter(value => Number.isSafeInteger(value) && value >= 0)
        const latestTurn = turns.length > 0 ? Math.max(...turns) : undefined
        const hidden = state.exchangeTurns?.[sessionId] ?? []
        entries.push([sessionId, {
          ...(Number.isFinite(tail?.lastAt) ? { lastAt: tail.lastAt } : {}),
          ...(typeof tail?.preview === 'string' ? { preview: clip(tail.preview) } : {}),
          ...(!running && Number.isFinite(tail?.lastBotAt) ? { lastBotAt: tail.lastBotAt } : {}),
          ...(latestTurn !== undefined && !hidden.includes(latestTurn) ? { latestTurn } : {}),
          running,
        }])
      }
    }
    return Object.fromEntries(entries)
  }
  const inboxView = (precomputed) => {
    const items = collect(precomputed)
    const counts = Object.fromEntries(INBOX_GROUPS.map(group => [group, items.filter(item => item.group === group).length]))
    const { history, reads } = journalOf(items)
    return { count: items.length, counts, items, history, reads, conversations: conversationFacts() }
  }

  const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
  const requireWrite = () => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw Object.assign(new Error(reason), { code: 'bot/read-only' })
  }
  const persistReads = async (update) => {
    journalOf(collect())
    clearTimeout(journalTimer)
    journalTimer = undefined
    let previous
    let reads
    await rt.save({
      required: true,
      // The store serializes stages. Base each edit on the last committed markers.
      stage() {
        previous = state.inboxJournal
        const next = { ...previous.reads }
        update(next)
        reads = Object.fromEntries(Object.entries(next).sort(([, a], [, b]) => b.at - a.at).slice(0, JOURNAL_LIMIT))
        state.inboxJournal = { ...previous, reads }
        return () => { state.inboxJournal = previous }
      },
      commit() {
        // A new observation during I/O may still need to flush its pending items and history.
        if (state.inboxJournal === previous) journalDirty = false
        state.inboxJournal = { ...state.inboxJournal, reads }
      },
    })
    return inboxView()
  }
  const inboxRead = async (body = {}) => {
    await rt.load()
    requireWrite()
    if (!Array.isArray(body.sessions) || body.sessions.length > JOURNAL_LIMIT) throw invalid('Read markers must be a list of up to 1000 conversations')
    const owned = readableSessions()
    for (const entry of body.sessions) {
      if (!identifier(entry?.sessionId) || !owned.has(entry.sessionId) || !Number.isSafeInteger(entry.turn) || entry.turn < -1) {
        throw invalid('Read markers require an active team conversation and a valid turn')
      }
    }
    return persistReads(reads => {
      for (const entry of body.sessions) {
        const old = Object.hasOwn(reads, entry.sessionId) ? reads[entry.sessionId] : undefined
        Object.defineProperty(reads, entry.sessionId, { value: { turn: Math.max(old?.turn ?? -1, entry.turn), at: Date.now() }, enumerable: true, configurable: true, writable: true })
      }
    })
  }
  const inboxUnread = async (body = {}) => {
    await rt.load()
    requireWrite()
    if (!identifier(body.sessionId) || !readableSessions().has(body.sessionId)) throw invalid('Choose an active team conversation')
    return persistReads(reads => {
      Object.defineProperty(reads, body.sessionId, { value: { turn: -1, at: Date.now(), unread: true }, enumerable: true, configurable: true, writable: true })
    })
  }

  // New items, for notifications: the ids already shown are remembered, and the first
  // look after start only learns them, so a restart does not announce the old ones.
  // Change listeners hear about any addition, removal, or update so live SSE clients
  // refresh immediately instead of waiting for the next poll.
  let shown = null
  let lastSnapshot = null
  const refresh = ({ live = true } = {}) => {
    let items
    try { items = collect() } catch (error) { rt.warn?.('ds-bot: the inbox could not be read: %s', error?.message ?? error); return }
    journalOf(items)
    if (listeners.size === 0) {
      shown = null
    } else {
      const before = shown
      shown = new Set(items.map(item => item.id))
      if (before !== null) {
        for (const item of items) {
          if (before.has(item.id)) continue
          for (const listener of listeners) {
            try { listener(item) } catch (error) { rt.warn?.('ds-bot: an inbox listener failed: %s', error?.message ?? error) }
          }
        }
      }
    }
    if (changeListeners.size === 0) {
      lastSnapshot = null
    } else {
      const snapshot = JSON.stringify(items)
      if (snapshot !== lastSnapshot) {
        const hadBaseline = lastSnapshot !== null
        lastSnapshot = snapshot
        if (hadBaseline && live) {
          for (const listener of changeListeners) {
            try { listener() } catch (error) { rt.warn?.('ds-bot: an inbox change listener failed: %s', error?.message ?? error) }
          }
        }
      }
    }
  }
  const onInboxAdded = (listener) => {
    listeners.add(listener)
    if (shown === null) refresh({ live: false })
    return () => listeners.delete(listener)
  }
  const onInboxChanged = (listener) => {
    changeListeners.add(listener)
    if (lastSnapshot === null) refresh({ live: false })
    return () => changeListeners.delete(listener)
  }
  const addInboxSource = (source) => {
    sources.add(source)
    refresh()
    return () => { sources.delete(source); refresh() }
  }

  // What can add or remove an item: a save (cards, requests, blocks, pauses, goals —
  // already broadcast as a state revision, so no extra live ping), an approval, a
  // browser hold. Computer asks/holds and learning proposals call inboxChanged themselves.
  const offSaved = rt.onSaved?.(() => refresh({ live: false }))
  const offAdopted = rt.onAdopted?.(() => {
    journalDirty = false
    clearTimeout(journalTimer)
    journalTimer = undefined
    queueMicrotask(() => { if (!stopped) refresh({ live: false }) })
  })
  const offApproval = rt.onApproval?.(() => refresh())
  const offHolds = rt.browserChannel?.subscribeHolds?.(() => refresh())
  rt.ctx.effect?.(() => () => {
    stopped = true
    const flush = journalDirty && rt.readOnly?.() === undefined
    clearTimeout(journalTimer)
    offSaved?.()
    offAdopted?.()
    offApproval?.()
    offHolds?.()
    listeners.clear()
    changeListeners.clear()
    sources.clear()
    if (flush) return rt.save().catch(error => rt.warn?.('ds-bot: saving the inbox journal failed: %s', error?.message ?? error))
  }, 'ds-bot: inbox')

  Object.assign(rt, { inboxView, inboxRead, inboxUnread, inboxChanged: () => refresh(), onInboxAdded, onInboxChanged, addInboxSource })
}
