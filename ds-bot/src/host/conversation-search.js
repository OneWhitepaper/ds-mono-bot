import { defineTool } from '@deepseek-ai/dsh-tools'
import { excerpt } from './text.js'
import { output } from './tools.js'

const fail = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const keyOf = row => `${row.roomId ? `room:${row.roomId}` : row.sessionId}#${String(row.seq).padStart(16, '0')}`
const order = (a, b) => b.time - a.time || (keyOf(a) < keyOf(b) ? 1 : keyOf(a) > keyOf(b) ? -1 : 0)
const cursorOf = hit => Buffer.from(JSON.stringify([hit.time, keyOf(hit)])).toString('base64url')
function readCursor(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  try {
    const value = JSON.parse(Buffer.from(String(raw), 'base64url').toString())
    if (Array.isArray(value) && value.length === 2 && Number.isFinite(value[0]) && typeof value[1] === 'string') return { time: value[0], key: value[1] }
  } catch { /* invalid cursors never widen a search */ }
  throw fail('The search cursor is invalid. Start a new search.')
}

export function install(rt) {
  const conversations = bot => [
    { id: bot.id, title: bot.conversationTitle || 'Main', sessionId: bot.sessionId ?? bot.id, segments: bot.segments ?? [] },
    ...(bot.conversations ?? []),
  ]
  const partsOf = conversation => [...(conversation.segments ?? []), { sessionId: conversation.sessionId ?? conversation.id }]
    .map((part, index) => ({ ...part, number: index + 1 }))
  const callerOf = options => {
    if (!options?.callerSessionId) return undefined
    const bot = rt.botOf(rt.selfOf(options.callerSessionId))
    if (!bot) throw fail('Only Bots on the team can search conversations.')
    return bot
  }
  const botsOf = (body, caller) => {
    if (caller && body.botId && body.botId !== caller.id) throw fail('Bots may search only their own conversations.')
    const bots = caller ? [caller] : body.botId ? [rt.botOf(body.botId)] : Object.values(rt.state.bots)
    if (bots.some(bot => !bot)) throw fail('Unknown Bot.')
    return bots
  }
  const roomsOf = (body, caller) => {
    if (body.conversationId || body.botId && !body.roomId) return []
    const rooms = body.roomId ? [rt.roomOf(body.roomId)] : Object.values(rt.state.rooms ?? {})
    if (rooms.some(room => !room)) throw fail('Unknown group chat.')
    if (caller && body.roomId && !rt.isMain(caller.id) && !rooms[0]?.members?.includes(caller.id)) throw fail('This group chat is not available to this Bot.')
    return rooms.filter(room => !caller || rt.isMain(caller.id) || room.members?.includes(caller.id))
  }
  const redact = text => rt.redactSecrets ? rt.redactSecrets(text) : text
  const hitOf = (row, bot, conversation) => ({
    botId: bot.id, botName: bot.name, conversationId: conversation.id, title: conversation.title || 'Untitled conversation',
    sessionId: row.session, seq: row.seq, time: row.time ?? 0, who: row.who,
    text: redact(row.text), anchor: `${row.session}#${row.seq}`,
  })
  const groupRecords = room => {
    rt.groupSearch?.(room.id, '_')
    return (rt.ledger?.records?.(`group-${room.id}`) ?? room.log ?? []).filter(row => row && row.event === undefined && row.kind === undefined && typeof row.text === 'string' && row.text.trim() !== '')
  }
  const discloseLookup = (caller, sessionId, text) => {
    if (!caller) return
    const owner = rt.groupOwners?.get(sessionId) ?? rt.taskOwners?.get(sessionId)
    const room = rt.roomOf(owner?.roomId)
    if (!room || !rt.logRoom) return
    rt.logRoom(room, { who: caller.name, botId: caller.id, kind: 'lookup', text: redact(text.slice(0, 80)) })
    void rt.save?.().catch(() => {})
  }

  async function searchConversations(body = {}, options = {}) {
    await rt.load()
    const caller = callerOf(options)
    const bots = botsOf(body, caller)
    const rooms = roomsOf(body, caller)
    const query = String(body.query ?? '').trim().slice(0, 200)
    if (query === '') return { hits: [], cursor: null, incomplete: false }
    const before = readCursor(body.before)
    if (!body.roomId) discloseLookup(caller, options.callerSessionId, query)
    const limit = Math.max(1, Math.min(50, Number.isInteger(body.limit) ? body.limit : 20))
    const hits = []
    let more = false
    let incomplete = false
    const eligible = hit => (!before || hit.time < before.time || hit.time === before.time && keyOf(hit) < before.key)
      && (!Number.isFinite(body.fromTime) || hit.time >= body.fromTime)
      && (!Number.isFinite(body.toTime) || hit.time <= body.toTime)
    if (!body.roomId) {
      for (const bot of bots) {
        const threads = conversations(bot).filter(conversation => !body.conversationId || conversation.id === body.conversationId)
        if (body.conversationId && threads.length === 0 && body.botId) throw fail('Unknown conversation.')
        for (const conversation of threads) {
          const parts = partsOf(conversation)
          // The global cursor is also a per-thread cutoff. A wider per-thread page
          // would otherwise hide valid equal-time messages on later pages.
          const cursorMatch = before && /^(.*)#(\d+)$/.exec(before.key)
          const page = await rt.searchChatParts(parts, query, {
            limit: limit + 1,
            ...(cursorMatch ? { before: { time: before.time, session: cursorMatch[1], seq: Number(cursorMatch[2]) } } : before ? { toTime: before.time } : {}),
            ...(Number.isFinite(body.fromTime) ? { fromTime: body.fromTime } : {}),
            ...(Number.isFinite(body.toTime) ? { toTime: body.toTime } : {}),
          })
          incomplete ||= page.incomplete === true
          more ||= page.hasMore
          for (const row of page.rows) {
            const hit = hitOf(row, bot, conversation)
            if (eligible(hit)) hits.push(hit)
          }
        }
      }
    }
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
    for (const room of rooms) {
      for (const row of groupRecords(room)) {
        if (!terms.every(term => row.text.toLocaleLowerCase().includes(term))) continue
        const hit = { roomId: room.id, sessionId: room.sessionId ?? room.id, title: room.name, seq: row.seq, time: row.time ?? 0, text: redact(row.text), who: row.who, anchor: `room:${room.id}#${row.seq}` }
        if (eligible(hit)) hits.push(hit)
      }
    }
    hits.sort(order)
    const selected = hits.slice(0, limit).map(hit => ({ ...hit, snippet: excerpt(hit.text, terms.find(term => hit.text.toLowerCase().includes(term)) ?? '', 240) }))
    return { hits: selected, cursor: selected.length > 0 && (more || hits.length > limit) ? cursorOf(selected.at(-1)) : null, incomplete }
  }

  async function readConversation(body = {}, options = {}) {
    await rt.load()
    const caller = callerOf(options)
    const seq = Number(body.seq)
    if (!Number.isInteger(seq) || seq < 0) throw fail('A message needs a non-negative sequence number.')
    if (body.roomId) {
      const room = roomsOf(body, caller)[0]
      const rows = groupRecords(room)
      const at = rows.findIndex(row => row.seq >= seq)
      const middle = at < 0 ? rows.length : at
      const messages = rows.slice(Math.max(0, middle - 6), middle + 7).map(row => ({ roomId: room.id, sessionId: room.sessionId ?? room.id, seq: row.seq, time: row.time ?? 0, text: redact(row.text), who: row.who }))
      return { roomId: room.id, title: room.name, exact: messages.some(row => row.seq === seq), messages }
    }
    const bot = botsOf(body, caller).find(item => conversations(item).some(conversation => conversation.id === body.conversationId))
    if (!bot) throw fail('Unknown conversation.')
    const conversation = conversations(bot).find(item => item.id === body.conversationId)
    const page = await rt.readChatPart(partsOf(conversation), String(body.sessionId ?? conversation.sessionId), seq)
    discloseLookup(caller, options.callerSessionId, `${conversation.title || 'Main'} #${seq}`)
    return { botId: bot.id, conversationId: conversation.id, title: conversation.title, exact: page.exact, messages: page.rows.map(row => hitOf(row, bot, conversation)) }
  }

  rt.teamTools.push(defineTool({
    name: 'search_conversations',
    description: 'Search the complete history of your own conversations and groups you may read. Each result names its conversation, Session and message sequence. Read a result with read_conversation; do not guess missing details. Other Bots\' private chats are not searched.',
    parameters: {
      query: { type: 'string', required: true, description: 'Words to find in saved messages.' },
      conversation_id: { type: 'string', description: 'Limit to one of your own conversation IDs.' },
      room_id: { type: 'string', description: 'Limit to one permitted group ID.' },
      before: { type: 'string', description: 'The next-page cursor returned by an earlier search.' },
    }, output,
    async execute(args, exec) {
      if (!exec.agent?.id) throw fail('Only Bots on the team can search conversations.')
      return JSON.stringify(await searchConversations({ query: args.query, conversationId: args.conversation_id, roomId: args.room_id, before: args.before }, { callerSessionId: exec.agent.id }))
    },
  }))
  rt.teamTools.push(defineTool({
    name: 'read_conversation',
    description: 'Read an original message and its neighbours from a result of search_conversations. Supply the exact conversation, Session and sequence returned by the search, or a permitted group ID.',
    parameters: {
      conversation_id: { type: 'string', description: 'Your conversation ID from the search result.' },
      session_id: { type: 'string', description: 'The exact historical Session ID from the search result.' },
      seq: { type: 'integer', required: true, description: 'Message sequence from the search result.' },
      room_id: { type: 'string', description: 'Group ID from a group result.' },
    }, output,
    async execute(args, exec) {
      if (!exec.agent?.id) throw fail('Only Bots on the team can read conversations.')
      return JSON.stringify(await readConversation({ conversationId: args.conversation_id, sessionId: args.session_id, seq: args.seq, roomId: args.room_id }, { callerSessionId: exec.agent.id }))
    },
  }))
  Object.assign(rt, { searchConversations, readConversation })
}
