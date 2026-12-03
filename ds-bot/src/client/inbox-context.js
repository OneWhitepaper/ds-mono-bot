import { conversationsOf } from './sources.js'
import { agentSessionOwner } from './agent-work-model.js'

export async function readInboxContext(call, roster, row) {
  if (row.agentId !== undefined && row.botId === undefined && row.roomId === undefined) {
    if (!agentSessionOwner(roster, row.sessionId, row.agentId)) throw new Error('This conversation is no longer available.')
    return { messages: [], unavailable: true, openInChat: true }
  }
  const bot = roster.bots?.find(bot => bot.id === row.botId)
  const room = roster.rooms?.find(room => room.id === row.roomId)
  if (row.roomId && !room) throw new Error('This conversation is no longer available.')
  if (!bot && !room) throw new Error('This conversation is no longer available.')
  const conversation = bot && conversationsOf(bot).find(conversation => conversation.id === row.conversation?.id
    || conversation.sessionId === row.sessionId || conversation.id === row.sessionId || conversation.parts?.includes(row.sessionId))
  if (!room && !conversation) throw new Error('This conversation is no longer available.')
  const page = room
    ? await call('room-chat', { roomId: room.id })
    : await call('chat', { botId: bot.id, sessionId: conversation.sessionId })
  const sessionId = room?.sessionId ?? conversation?.sessionId ?? room?.id
  const messages = (page.items ?? []).filter(item => ['user', 'bot', 'post', 'answer'].includes(item.kind))
    .map(item => ({
      sessionId: item.sessionId ?? sessionId, seq: item.seq, turn: item.turn, time: item.time,
      ...(item.messageId ? { messageId: item.messageId } : {}),
      role: item.kind === 'user' || item.kind === 'answer' ? 'prompt' : 'response',
      who: item.kind === 'user' || item.kind === 'answer' ? 'You' : item.name || roster.byId?.[item.botId]?.name || bot?.name || 'Bot',
      text: typeof item.text === 'string' ? item.text : Array.isArray(item.texts) ? item.texts.join('\n\n') : '',
    })).filter(item => item.text.trim() !== '').slice(-24)
  return { messages, cursor: page.cursor ?? null }
}

export function inboxMessageTarget(row, message) {
  const role = message.role ?? (message.who === 'you' || message.who === 'user' || message.who === 'You' ? 'prompt' : 'response')
  // User rows have a turn anchor, while Bot posts also carry exact event/line IDs.
  const messageId = message.messageId || (role === 'response' && Number.isInteger(message.seq) ? `event:${message.seq}` : undefined)
  return {
    ...(Number.isInteger(message.turn) ? { turn: message.turn } : {}),
    ...(messageId ? { messageId } : {}),
    sourceSessionId: message.sessionId ?? row.sessionId,
    role, snippet: message.text, ...(row.roomId ? { group: true } : {}),
  }
}
