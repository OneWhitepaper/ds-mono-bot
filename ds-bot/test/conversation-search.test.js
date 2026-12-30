import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installIndex } from '../src/host/chat-index.js'
import { install as installSearch } from '../src/host/conversation-search.js'
import { historyEntry } from '../src/host/parts.js'

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-conversation-search-'))
  const cleanup = []
  const history = {}
  const bots = {
    a: { id: 'a', name: 'A', sessionId: 'a-now', segments: [{ sessionId: 'a-old', endedAt: 1 }], conversations: [{ id: 'project', title: 'Project', sessionId: 'project-now', segments: [{ sessionId: 'project-old', endedAt: 1 }], archived: true }] },
    b: { id: 'b', name: 'B', private: true, sessionId: 'b' },
  }
  const ctx = {
    get: () => undefined,
    effect: effect => cleanup.push(effect()),
    sessionController: { page: async ({ address, beforeSeq, maxMessages }) => {
      const all = (history[address.sessionId] ?? []).filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      const events = all.slice(-maxMessages)
      return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
    } },
  }
  const rt = {
    ctx, home, state: { bots, rooms: {} }, config: {}, teamTools: [], historyEntry,
    load: async () => {}, warn: () => {}, clock: value => String(value),
    botOf: id => bots[id], roomOf: id => rt.state.rooms[id], selfOf: id => id.startsWith('b') ? 'b' : 'a',
    isMain: () => false, isPrivate: id => bots[id]?.private === true,
    partsOf: id => parts(bots[id]),
    partsOfThread: (id, sid) => {
      const bot = bots[id]
      const conversation = bot.conversations?.find(item => item.sessionId === sid || item.segments?.some(segment => segment.sessionId === sid))
      return parts(conversation ?? bot)
    },
    roomLog: room => room.log ?? [],
  }
  function parts(thread) {
    return [...(thread.segments ?? []), { sessionId: thread.sessionId }].map((part, index) => ({ ...part, number: index + 1 }))
  }
  const add = (session, texts) => { history[session] = texts.map((text, seq) => ({ seq, time: 100 + seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })) }
  add('a-old', ['old launch agreement', 'old discussion'])
  add('a-now', ['new launch decision'])
  add('project-old', ['project intro', 'project launch date', 'project final'])
  add('project-now', ['project launch result'])
  add('b', ['private launch secret'])
  installIndex(rt)
  installSearch(rt)
  t.after(async () => { for (const done of cleanup.reverse()) await done?.(); await rm(home, { recursive: true, force: true }) })
  return { rt, home, cleanup, history }
}

test('history search finds archived conversation parts and pages without losing equal-time hits', async t => {
  const { rt } = await setup(t)
  const first = await rt.searchConversations({ query: 'launch', botId: 'a', limit: 2 })
  assert.equal(first.hits.length, 2)
  assert.ok(first.cursor)
  const second = await rt.searchConversations({ query: 'launch', botId: 'a', limit: 2, before: first.cursor })
  const all = [...first.hits, ...second.hits]
  assert.deepEqual(new Set(all.map(hit => `${hit.sessionId}#${hit.seq}`)), new Set(['a-old#0', 'a-now#0', 'project-old#1', 'project-now#0']))
  assert.equal(new Set(all.map(hit => hit.anchor)).size, 4)
  assert.equal(all.find(hit => hit.sessionId === 'project-old').conversationId, 'project')
  assert.equal(second.cursor, null)
})

test('a Bot only searches its own independent conversations and permitted groups', async t => {
  const { rt } = await setup(t)
  const result = await rt.searchConversations({ query: 'launch' }, { callerSessionId: 'a-now' })
  assert.equal(result.hits.length, 4)
  assert.ok(result.hits.every(hit => hit.botId === 'a'))
  await assert.rejects(rt.searchConversations({ query: 'launch', botId: 'b' }, { callerSessionId: 'a-now' }), /own conversations/)
  await assert.rejects(rt.readConversation({ botId: 'b', conversationId: 'b', sessionId: 'b', seq: 0 }, { callerSessionId: 'a-now' }), /own conversations/)
})

test('reading a hit returns its original message and neighbours from the selected conversation only', async t => {
  const { rt } = await setup(t)
  const page = await rt.readConversation({ botId: 'a', conversationId: 'project', sessionId: 'project-old', seq: 1 })
  assert.equal(page.exact, true)
  assert.deepEqual(page.messages.map(message => message.text), ['project intro', 'project launch date', 'project final'])
  assert.ok(page.messages.every(message => message.sessionId === 'project-old'))
  await assert.rejects(rt.readConversation({ botId: 'a', conversationId: 'project', sessionId: 'a-old', seq: 0 }), /does not belong/)
})

test('desktop full-text search restricts DSH to visible Agent executions on every page', async t => {
  const { rt } = await setup(t)
  rt.state.agents = { agent: { id: 'agent', name: 'MoMo Agent', sessions: ['original'], retiredSessions: ['archived', 'removed'] } }
  rt.ctx.workspaceRegistry = { archivedSessionIds: ['archived'] }
  rt.getAgentConversationVersions = id => id === 'original' ? [{ executionId: id }, { executionId: 'revision' }] : [{ executionId: id }]
  rt.redactSecrets = text => text.replace('sensitive', '…')
  const calls = []
  rt.ctx.sessionSearch = {
    capabilities: () => ({ enabled: true, maxLimit: 30 }),
    search: async (input, options) => {
      calls.push({ input, options })
      const sessionId = options.continuation ? 'archived' : 'revision'
      const match = { time: 105, seq: 4, field: 'tool-call', snippet: 'sensitive match' }
      return { complete: false, hasMore: !options.continuation, items: [{ sessionId, match }, { sessionId: 'unrelated', match }] }
    },
  }
  const request = { query: 'launch', agentId: 'agent', searchSessions: true, fromTime: 103, limit: 50 }
  await assert.rejects(rt.searchConversations(request), /only available in local desktop search/)
  assert.equal(calls.length, 0)
  const options = { includeAgents: true }
  const page = await rt.searchConversations(request, options)
  assert.deepEqual(calls[0].input, { query: 'launch', includeSessionIds: ['original', 'revision', 'archived'], limit: 30, eventTime: { from: 103 } })
  assert.deepEqual(page.hits.map(hit => [hit.conversationId, hit.sessionId, hit.seq, hit.snippet]), [['original', 'revision', 4, '… match']])
  assert.equal(page.incomplete, true)
  const last = await rt.searchConversations({ ...request, before: page.cursor }, options)
  assert.deepEqual(calls[1].input.includeSessionIds, ['original', 'archived'])
  assert.equal(last.hits[0].archived, true)
  assert.equal(last.cursor, null)
})

test('desktop Agent search keeps each revision and omits its inherited prefix before paginating', async t => {
  const { rt, history } = await setup(t)
  rt.state.agents = { agent: { id: 'agent', name: 'MoMo Agent', sessions: ['original'], retiredSessions: ['archived', 'removed'] } }
  rt.ctx.workspaceRegistry = { archivedSessionIds: ['archived', 'unrelated'] }
  rt.readClassicSessionMetadata = async () => new Map([['original', { title: 'Launch Chat' }], ['archived', { title: 'Archived Chat' }]])
  rt.getAgentConversationVersions = id => id === 'original'
    ? [{ executionId: id }, { executionId: 'revision-1', beforeSeq: 1 }, { executionId: 'revision-2', beforeSeq: 3, inheritedEventCount: 2 }]
    : [{ executionId: id }]
  for (const [id, texts] of Object.entries({
    original: ['launch beginning', 'launch original'],
    'revision-1': ['launch beginning', 'launch first edit', 'launch former reply'],
    'revision-2': ['launch beginning', 'launch first edit', 'launch second edit'],
    archived: ['launch archived conversation'], removed: ['launch removed conversation'],
    pending: ['launch pending edit'], unrelated: ['launch unrelated conversation'],
  })) history[id] = texts.map((text, seq) => ({ seq, time: 100, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }))
  const options = { includeAgents: true }
  const all = []
  let before
  do {
    const page = await rt.searchConversations({ query: 'launch', agentId: 'agent', limit: 2, before }, options)
    all.push(...page.hits)
    before = page.cursor
  } while (before)
  assert.deepEqual(all.map(hit => hit.anchor), ['revision-2#2', 'revision-1#2', 'revision-1#1', 'original#1', 'original#0', 'archived#0'])
  assert.deepEqual(all.slice(0, 5).map(hit => [hit.conversationId, hit.title]), Array(5).fill(['original', 'Launch Chat']))
  assert.equal(all.find(hit => hit.archived)?.conversationId, 'archived')
  assert.equal((await rt.searchConversations({ query: 'launch' }, options)).hits.filter(hit => hit.agentId).length, 6)
  assert.equal((await rt.searchConversations({ query: 'launch' }, { ...options, callerSessionId: 'a-now' })).hits.some(hit => hit.agentId), false)
  assert.equal((await rt.searchConversations({ query: 'launch' })).hits.some(hit => hit.agentId), false)
  const detail = await rt.readConversation(all[0], options)
  assert.equal(detail.exact, true)
  assert.deepEqual(detail.messages.map(hit => hit.text), ['launch beginning', 'launch first edit', 'launch second edit'])
  await assert.rejects(rt.readConversation({ ...all[0], sessionId: 'pending' }, options), /does not belong/)
  await assert.rejects(rt.readConversation(all[0], { ...options, callerSessionId: 'a-now' }), /only.*available/i)
})

test('equal-time pagination keeps numeric message order beyond sequence nine and date bounds', async t => {
  const { rt, history } = await setup(t)
  history['project-now'] = Array.from({ length: 14 }, (_, seq) => ({ seq, time: 200, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `equal message ${seq}` }] } }))
  const seqs = []
  let before
  do {
    const page = await rt.searchConversations({ query: 'equal', botId: 'a', conversationId: 'project', limit: 3, fromTime: 200, toTime: 200, before })
    seqs.push(...page.hits.map(hit => hit.seq))
    before = page.cursor
  } while (before)
  assert.deepEqual(seqs, Array.from({ length: 14 }, (_, index) => 13 - index))
  assert.deepEqual((await rt.searchConversations({ query: 'equal', botId: 'a', fromTime: 201 })).hits, [])
  await assert.rejects(rt.searchConversations({ query: 'equal', before: 'not-a-cursor' }), /cursor is invalid/)
})

test('group history enforces membership, shows nearest messages, and discloses private lookup', async t => {
  const { rt } = await setup(t)
  const log = Array.from({ length: 12 }, (_, seq) => ({ seq, time: 300 + seq, who: 'User', text: `group launch ${seq}` }))
  rt.state.rooms = {
    allowed: { id: 'allowed', name: 'Allowed', members: ['a'], log },
    other: { id: 'other', name: 'Other', members: ['b'], log },
  }
  rt.groupOwners = new Map([['group-session', { botId: 'a', roomId: 'allowed' }]])
  const lookups = []
  rt.logRoom = (room, entry) => lookups.push({ roomId: room.id, ...entry })
  rt.save = async () => {}
  const own = await rt.searchConversations({ query: 'launch' }, { callerSessionId: 'group-session' })
  assert.ok(own.hits.some(hit => hit.roomId === 'allowed'))
  assert.ok(own.hits.every(hit => hit.roomId !== 'other'))
  assert.equal(lookups.length, 1)
  assert.equal(lookups[0].kind, 'lookup')
  const page = await rt.readConversation({ roomId: 'allowed', seq: 99 }, { callerSessionId: 'group-session' })
  assert.equal(page.exact, false)
  assert.deepEqual(page.messages.map(message => message.seq), [6, 7, 8, 9, 10, 11])
  await assert.rejects(rt.searchConversations({ query: 'launch', roomId: 'other' }, { callerSessionId: 'group-session' }), /not available/)
  await assert.rejects(rt.readConversation({ roomId: 'other', seq: 1 }, { callerSessionId: 'group-session' }), /not available/)
})
