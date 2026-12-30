import { defineTool } from '@deepseek-ai/dsh-tools'
import { excerpt } from './text.js'
import { output } from './tools.js'
import { agentHistoryIds, agentHistoryTitles, agentHistoryVersions } from './agent-history.js'
import { serviceOf } from './services.js'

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

// Session search ranks one excerpt per execution. Feed the remaining authorized
// executions back into DSH on the next page, since ranks are not timestamps.
async function searchAgentSessions(rt, agent, body, query, limit, signal) {
  const service = serviceOf(rt.ctx, 'sessionSearch')
  const capabilities = service?.capabilities?.()
  if (!capabilities?.enabled || typeof service.search !== 'function') return null
  const allowed = new Map()
  for (const id of agentHistoryIds(rt, agent)) {
    for (const version of agentHistoryVersions(rt, id)) allowed.set(version.executionId, id)
  }
  const seen = new Set()
  if (body.before) {
    if (typeof body.before !== 'string' || !body.before.startsWith('sessions:')) return null
    try {
      const ids = JSON.parse(Buffer.from(body.before.slice(9), 'base64url').toString())
      if (!Array.isArray(ids)) throw new Error()
      for (const id of ids) if (allowed.has(id)) seen.add(id)
    } catch { throw fail('The search cursor is invalid. Start a new search.') }
  }
  const includeSessionIds = [...allowed.keys()].filter(id => !seen.has(id))
  if (includeSessionIds.length === 0) return { hits: [], cursor: null, incomplete: false }
  const eventTime = {}
  if (Number.isSafeInteger(body.fromTime)) eventTime.from = Math.max(0, body.fromTime)
  if (Number.isSafeInteger(body.toTime)) eventTime.to = Math.max(0, body.toTime)
  const page = await service.search({
    query, includeSessionIds, limit: Math.min(limit, capabilities.maxLimit),
    ...(Object.keys(eventTime).length ? { eventTime } : {}),
  }, { signal, preferContentExcerpt: true, continuation: seen.size > 0 })
  const hits = []
  const redact = text => rt.redactSecrets ? rt.redactSecrets(text) : text
  for (const { sessionId, title, match } of page.items) {
    const conversationId = allowed.get(sessionId)
    if (!conversationId || seen.has(sessionId)) continue
    seen.add(sessionId)
    hits.push({
      agentId: agent.id, agentName: redact(agent.name), sessionId, conversationId,
      ...(!agent.sessions?.includes(conversationId) ? { archived: true } : {}),
      title: redact(title ?? ''), field: match.field, seq: match.seq,
      time: match.time, snippet: redact(match.snippet),
    })
  }
  const cursor = page.hasMore && hits.length && seen.size < allowed.size
    ? 'sessions:' + Buffer.from(JSON.stringify([...seen])).toString('base64url')
    : null
  return { hits, cursor, incomplete: page.complete === false }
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
  const agentParts = conversationId => agentHistoryVersions(rt, conversationId)
    .map(({ executionId, beforeSeq, inheritedEventCount }) => ({ sessionId: executionId, fromSeq: inheritedEventCount ?? beforeSeq }))
  const agentHitOf = (row, agent, conversationId, title) => ({
    agentId: agent.id, agentName: redact(agent.name), conversationId, title,
    ...(!agent.sessions?.includes(conversationId) ? { archived: true } : {}),
    sessionId: row.session, seq: row.seq, time: row.time ?? 0, who: row.who,
    text: redact(row.text), anchor: `${row.session}#${row.seq}`,
  })
  const agentsOf = (body, caller, options) => {
    if (caller || options.includeAgents !== true) {
      if (body.agentId) throw fail('Agent conversations are only available in local desktop search.')
      return []
    }
    if (body.botId || body.roomId) return []
    const agents = Object.values(rt.state.agents ?? {})
    const selected = body.agentId ? agents.filter(agent => agent.id === body.agentId) : agents
    if (body.agentId && selected.length === 0) throw fail('Unknown Agent.')
    return selected
  }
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
    const agents = agentsOf(body, caller, options)
    const bots = body.agentId ? [] : botsOf(body, caller)
    const rooms = body.agentId ? [] : roomsOf(body, caller)
    const query = String(body.query ?? '').trim().slice(0, 200)
    if (query === '') return { hits: [], cursor: null, incomplete: false }
    const limit = Math.max(1, Math.min(50, Number.isInteger(body.limit) ? body.limit : 20))
    if (body.searchSessions === true && body.agentId && agents.length && !body.conversationId) {
      const page = await searchAgentSessions(rt, agents[0], body, query, limit, options.signal)
      if (page) return page
    }
    const before = readCursor(body.before)
    if (!body.roomId) discloseLookup(caller, options.callerSessionId, query)
    const hits = []
    let more = false
    let incomplete = false
    const eligible = hit => (!before || hit.time < before.time || hit.time === before.time && keyOf(hit) < before.key)
      && (!Number.isFinite(body.fromTime) || hit.time >= body.fromTime)
      && (!Number.isFinite(body.toTime) || hit.time <= body.toTime)
    // Apply the global cursor per thread to keep equal-time hits visible on later pages.
    const cursorMatch = before && /^(.*)#(\d+)$/.exec(before.key)
    const pageOptions = {
      limit: limit + 1,
      ...(cursorMatch ? { before: { time: before.time, session: cursorMatch[1], seq: Number(cursorMatch[2]) } } : before ? { toTime: before.time } : {}),
      ...(Number.isFinite(body.fromTime) ? { fromTime: body.fromTime } : {}),
      ...(Number.isFinite(body.toTime) ? { toTime: body.toTime } : {}),
    }
    async function appendChatHits(parts, makeHit) {
      const page = await rt.searchChatParts(parts, query, pageOptions)
      incomplete ||= page.incomplete === true
      more ||= page.hasMore
      for (const row of page.rows) {
        const hit = makeHit(row)
        if (eligible(hit)) hits.push(hit)
      }
    }
    if (!body.roomId) {
      for (const bot of bots) {
        const threads = conversations(bot).filter(conversation => !body.conversationId || conversation.id === body.conversationId)
        if (body.conversationId && threads.length === 0 && body.botId) throw fail('Unknown conversation.')
        for (const conversation of threads) {
          await appendChatHits(partsOf(conversation), row => hitOf(row, bot, conversation))
        }
      }
      for (const agent of agents) {
        const ids = agentHistoryIds(rt, agent).filter(id => !body.conversationId || id === body.conversationId)
        if (body.agentId && body.conversationId && ids.length === 0) throw fail('Unknown conversation.')
        for (const id of ids) {
          await appendChatHits(agentParts(id), row => agentHitOf(row, agent, id))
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
    const agentIds = [...new Set(selected.filter(hit => hit.agentId).map(hit => hit.conversationId))]
    if (agentIds.length > 0) {
      const titles = await agentHistoryTitles(rt, agentIds)
      for (const hit of selected) {
        if (hit.agentId) hit.title = redact(titles.get(hit.conversationId) || '')
      }
    }
    return { hits: selected, cursor: selected.length > 0 && (more || hits.length > limit) ? cursorOf(selected.at(-1)) : null, incomplete }
  }

  async function readConversation(body = {}, options = {}) {
    await rt.load()
    const caller = callerOf(options)
    const seq = Number(body.seq)
    if (!Number.isInteger(seq) || seq < 0) throw fail('A message needs a non-negative sequence number.')
    if (body.agentId) {
      const [agent] = agentsOf(body, caller, options)
      const id = body.conversationId
      if (!agent || !agentHistoryIds(rt, agent).includes(id)) throw fail('Unknown conversation.')
      const page = await rt.readChatPart(agentParts(id), String(body.sessionId ?? id), seq)
      const title = redact((await agentHistoryTitles(rt, [id])).get(id) || '')
      return { agentId: agent.id, conversationId: id, title, exact: page.exact, messages: page.rows.map(row => agentHitOf(row, agent, id, title)) }
    }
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
