import { conversationsOf } from './sources.js'
import { previewOf, turnOutlineOf } from './text.js'
import { agentSessionOwner } from './agent-work-model.js'
import { isInboxOnlySecret } from './inbox-summary.js'

const EMPTY_LIST = Object.freeze({ byId: {} })

export function inboxReadMarker(roster, sessionId) {
  const marker = roster?.inbox?.reads?.[sessionId]
  return Number.isInteger(marker?.turn) && marker.turn >= -1 ? marker : undefined
}

// The boundary is a completed, user-visible turn, never an unfinished prompt or
// an exchange another Bot made privately in this conversation.
export function inboxTurn({ list = EMPTY_LIST, sessionId, status, hidden = [] }) {
  const outline = turnOutlineOf(list, sessionId)
  if (!Array.isArray(outline)) return undefined
  const running = status?.running === true || list.byId?.[sessionId]?.running === true
  for (let index = outline.length - 1; index >= 0; index -= 1) {
    const entry = outline[index]
    if (hidden.includes(entry.turn) || (running && index === outline.length - 1 && !entry.response)) continue
    if (Number.isInteger(entry.turn)) return entry.turn
  }
  return -1
}

export function itemConversation(bot, item) {
  const conversations = conversationsOf(bot)
  if (item.taskId !== undefined) {
    const task = (bot.tasks ?? []).find(row => row.id === item.taskId)
    if (task?.conversationId) return task.conversationId
  }
  return conversations.find(row => row.id === item.sessionId || row.sessionId === item.sessionId || row.parts?.includes(item.sessionId))?.id ?? bot.id
}

/** The same conversations drive the inbox, notifications and dock badge. */
export function inboxConversations({ roster, list = EMPTY_LIST, statuses, completions } = {}) {
  const items = Array.isArray(roster?.inbox?.items) ? roster.inbox.items : []
  const rows = []
  const add = ({ bot, room, conversation, agent }) => {
    const group = room !== undefined
    const source = group ? room : conversation
    const id = source.id
    const sessionId = source.sessionId ?? source.id
    const main = !group && !agent && (conversation.isMain || conversation.id === bot.id)
    const status = statuses?.get?.(sessionId)
    const row = list.byId?.[sessionId]
    const hidden = group ? [] : (roster.exchangeTurns?.[sessionId] ?? [])
    const meta = roster?.inbox?.conversations?.[sessionId]
    const working = status?.running === true || row?.running === true || status?.queued === true || meta?.running === true
    const safeMeta = !Number.isInteger(meta?.latestTurn) || !hidden.includes(meta.latestTurn)
    const metaTurn = !working && safeMeta && Number.isInteger(meta?.latestTurn) && meta.latestTurn >= -1 ? meta.latestTurn : undefined
    const turn = inboxTurn({ list, sessionId, status, hidden }) ?? metaTurn
    const marker = inboxReadMarker(roster, sessionId)
    const manualUnread = source.manualUnread === true || marker?.unread === true
    let completionUnread = !group && !agent && completions !== undefined ? completions?.[sessionId] === true : status?.completionUnread === true
    if (marker && turn !== undefined && turn <= marker.turn) completionUnread = false
    else if (marker && turn === undefined && (!row?.updatedAt || row.updatedAt <= marker.at)) completionUnread = false
    else if (marker?.turn === -1 && Number.isFinite(row?.updatedAt) && row.updatedAt <= marker.at) completionUnread = false
    const metadataUnread = marker && safeMeta && !working && (
      (Number.isFinite(meta?.lastBotAt) && meta.lastBotAt > marker.at)
      || (marker.turn >= 0 && metaTurn !== undefined && metaTurn > marker.turn))
    // The Host keeps the visible tail for cold secondary chats that the window
    // has not loaded. A persisted read boundary makes later replies detectable
    // without replaying all historical replies on the first installation.
    if (metadataUnread && (row?.retainedBy?.mainView ?? 0) <= 0) completionUnread = true
    if (completions === undefined && hidden.length > 0) {
      const outline = turnOutlineOf(list, sessionId)
      const latest = outline?.at?.(-1)
      if (latest && hidden.includes(latest.turn) && !marker) completionUnread = false
      if (!safeMeta && !marker) completionUnread = false
    }
    const unread = manualUnread || completionUnread
    const waiting = items.filter(item => group
      ? item.roomId === room.id
      : agent ? item.sessionId === sessionId && item.agentId === agent.id && item.botId === undefined && item.roomId === undefined
      : item.roomId === undefined && item.botId === bot.id && !isInboxOnlySecret(roster, item) && itemConversation(bot, item) === conversation.id)
    const interaction = status?.pendingInteraction
    const pending = waiting.length > 0 || interaction !== undefined
    const state = pending ? 'waiting' : working ? 'working' : unread ? 'unread' : 'finished'
    const at = Math.max(0, ...[row?.updatedAt, meta?.lastAt, source.lastAt, main ? bot.lastAt : undefined, source.createdAt].filter(Number.isFinite))
    const preview = previewOf(list, sessionId, hidden) || (safeMeta ? meta?.preview : '') || (hidden.length === 0 ? source.preview || (main ? bot.preview : '') || '' : '')
    const title = group ? room.name ?? '' : conversation.title || row?.displayTitle || row?.title || ''
    rows.push({
      id, sessionId, group, name: group ? room.name ?? '' : agent?.name ?? bot?.name ?? 'MoMo agent', title,
      ...(group ? { room, roomId: room.id } : agent ? { agent, agentId: agent.id, conversation } : { bot, botId: bot.id, conversation }),
      ownerId: group ? room.id : agent ? `agent:${agent.id}:${sessionId}` : bot.id,
      pinned: source.pinned === true || (main && bot.pinned === true),
      manualUnread, unread, pending, items: waiting, status, state, at, preview, turn,
    })
  }
  for (const bot of roster?.bots ?? []) {
    for (const conversation of conversationsOf(bot)) {
      if (conversation.archived) continue
      add({ bot, conversation })
    }
  }
  for (const room of roster?.rooms ?? []) if (!room.archived) add({ room })
  for (const agent of roster?.agents ?? []) {
    for (const sessionId of agent.sessions ?? []) {
      if (!agentSessionOwner(roster, sessionId, agent.id) || rows.some(row => row.sessionId === sessionId)) continue
      const session = list.byId?.[sessionId]
      add({ agent, conversation: { id: sessionId, sessionId, title: session?.displayTitle || session?.title || '', createdAt: session?.createdAt } })
    }
  }
  return rows
}
