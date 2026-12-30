import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/inbox.js'
import { openHost, team } from './inbox-team.js'

function journalHost(t, saved) {
  const state = saved ?? { bots: { bot: { id: 'bot', sessionId: 'bot', conversations: [{ id: 'side', sessionId: 'side' }] } }, rooms: { room: { id: 'room' } }, questions: {} }
  const savedListeners = new Set()
  const cleanups = []
  let disk
  let saves = 0
  const rt = {
    state, ctx: { effect: fn => cleanups.push(fn()) },
    botOf: id => state.bots[id], roomOf: id => state.rooms[id],
    selfOf: id => ['bot', 'side'].includes(id) ? 'bot' : undefined,
    readOnly: () => undefined, hasLoaded: () => true, load: async () => {},
    onSaved: listener => { savedListeners.add(listener); return () => savedListeners.delete(listener) },
    save: async ({ stage, commit } = {}) => {
      saves += 1
      const revert = stage?.()
      try { disk = structuredClone(state) } finally { revert?.() }
      commit?.()
      for (const listener of savedListeners) listener()
    },
  }
  install(rt)
  t.after(() => Promise.allSettled(cleanups.map(cleanup => cleanup?.())))
  return { rt, snapshot: () => disk, saves: () => saves }
}

const settleWrites = () => new Promise(resolve => setTimeout(resolve, 20))

test('inbox history records settled items with no open inbox, persists across restart, and does not copy payloads', async (t) => {
  const host = journalHost(t)
  host.rt.state.questions.side = { id: 'question', askedAt: 7, question: 'private message', options: [{ label: 'private choice' }] }
  await host.rt.save()
  delete host.rt.state.questions.side
  await host.rt.save()
  await settleWrites()
  const [record] = host.rt.inboxView().history
  assert.deepEqual(record, { id: 'question:question', kind: 'question', group: 'decide', ref: 'question', at: 7, botId: 'bot', sessionId: 'side', resolvedAt: record.resolvedAt })
  assert.ok(record.resolvedAt <= Date.now())
  assert.equal(JSON.stringify(host.snapshot().inboxJournal).includes('private'), false)
  const restarted = journalHost(t, host.snapshot())
  assert.deepEqual(restarted.rt.inboxView().history, [record])
  const before = host.saves()
  await settleWrites()
  assert.equal(host.saves(), before, 'journal saves settle instead of recursively saving forever')
})

test('starting the journal does not fabricate history from already settled source records', (t) => {
  const { rt } = journalHost(t)
  rt.state.secretRequests = { bot: [{ id: 'old', status: 'allowed', askedAt: 1 }] }
  assert.deepEqual(rt.inboxView().history, [])
})

test('journal retention is bounded, removes deleted sources, and sanitizes persisted records', (t) => {
  const { rt } = journalHost(t)
  const now = Date.now()
  const record = (id, resolvedAt, botId = 'bot') => ({ id: `question:${id}`, ref: id, kind: 'question', group: 'decide', at: 1, botId, resolvedAt, text: 'never keep this' })
  rt.state.inboxJournal = {
    pending: [], reads: { outside: { turn: 1, at: now }, bot: { turn: '1', at: now } },
    history: [record('expired', now - 31 * 86400000), record('removed', now, 'deleted'), ...Array.from({ length: 1005 }, (_, i) => record(String(i), now - i))],
  }
  const view = rt.inboxView()
  assert.equal(view.history.length, 1000)
  assert.equal(view.history.some(item => ['question:expired', 'question:removed'].includes(item.id)), false)
  assert.equal(view.history.some(item => 'text' in item), false)
  assert.deepEqual(view.reads, {})
})

test('read boundaries and explicit unread persist without answering a question', async (t) => {
  const { rt, snapshot } = journalHost(t)
  rt.state.questions.side = { id: 'q', askedAt: 1, question: 'Choose' }
  await rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 5 }, { sessionId: 'room', turn: -1 }] })
  await rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 2 }] })
  assert.equal(rt.inboxView().reads.side.turn, 5)
  assert.equal(snapshot().inboxJournal.reads.side.turn, 5)
  assert.equal(rt.inboxView().count, 1)
  assert.equal(rt.state.questions.side.id, 'q')
  await rt.inboxUnread({ sessionId: 'side' })
  assert.equal(rt.inboxView().reads.side.unread, true)
  assert.equal(snapshot().inboxJournal.reads.side.unread, true)
  await rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 3 }] })
  assert.equal(rt.inboxView().reads.side.turn, 3)
  assert.equal(rt.inboxView().reads.side.unread, undefined)
  assert.equal(rt.state.questions.side.id, 'q')
})

test('read marker validation is atomic and excludes unknown, archived, task and Agent sessions', async (t) => {
  const { rt } = journalHost(t)
  rt.state.bots.bot.conversations.push({ id: 'archived', sessionId: 'archived', archived: true })
  rt.state.bots.bot.tasks = [{ sessionId: 'task' }]
  rt.state.agents = { agent: { sessions: ['agent-session'] } }
  for (const sessionId of ['unknown', 'archived', 'task', 'agent-session']) {
    await assert.rejects(rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 2 }, { sessionId, turn: 3 }] }), { code: 'bot/invalid' })
    await assert.rejects(rt.inboxUnread({ sessionId }), { code: 'bot/invalid' })
  }
  for (const turn of [-2, 0.5, '4', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(rt.inboxRead({ sessions: [{ sessionId: 'side', turn }] }), { code: 'bot/invalid' })
  }
  await assert.rejects(rt.inboxRead({ sessions: Array.from({ length: 1001 }, () => ({ sessionId: 'side', turn: 2 })) }), { code: 'bot/invalid' })
  assert.deepEqual(rt.inboxView().reads, {})
})

test('failed persistence restores the prior read boundary', async (t) => {
  const { rt } = journalHost(t)
  await rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 2 }] })
  rt.save = async () => { throw new Error('write failed') }
  await assert.rejects(rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 8 }] }), /write failed/)
  assert.equal(rt.inboxView().reads.side.turn, 2)
})

test('overlapping failed read and unread writes leave only the last committed marker', async (t) => {
  const { rt } = openHost(t)
  const markRead = turn => rt.inboxRead({ sessions: [{ sessionId: 'writer', turn }] })
  await markRead(2)
  const save = rt.save
  rt.save = options => save({ ...options, beforeCommit() { throw new Error('write failed') } })
  await Promise.all([
    assert.rejects(markRead(4), /write failed/),
    assert.rejects(rt.inboxUnread({ sessionId: 'writer' }), /write failed/),
  ])
  rt.save = save
  assert.equal(rt.inboxView().reads.writer.turn, 2)
  await Promise.all([markRead(6), markRead(3)])
  assert.equal(rt.inboxView().reads.writer.turn, 6)
})

test('a read-only host neither settles another host\'s absent approval nor changes read markers', async (t) => {
  const { rt } = journalHost(t)
  rt.state.inboxJournal = { pending: [{ id: 'approval:a', ref: 'a', kind: 'approval', group: 'decide', at: 1, botId: 'bot', sessionId: 'bot' }], history: [], reads: {} }
  const before = structuredClone(rt.state.inboxJournal)
  rt.readOnly = () => 'Another host owns this team'
  assert.deepEqual(rt.inboxView().history, [])
  await assert.rejects(rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 2 }] }), { code: 'bot/read-only' })
  await assert.rejects(rt.inboxUnread({ sessionId: 'side' }), { code: 'bot/read-only' })
  assert.deepEqual(rt.state.inboxJournal, before)
})

test('failed automatic journal saves retry on the next observation', async (t) => {
  const { rt, snapshot } = journalHost(t)
  const save = rt.save
  let fail = true
  rt.save = async () => {
    if (fail) throw new Error('disk is temporarily unavailable')
    return save()
  }
  rt.state.questions.side = { id: 'retry', question: 'Do this?', askedAt: 1 }
  rt.inboxView()
  await settleWrites()
  assert.equal(snapshot(), undefined)
  fail = false
  rt.inboxView()
  await settleWrites()
  assert.equal(snapshot().inboxJournal.pending[0].id, 'question:retry')
})

test('deleted conversation and room sources are removed, while archived history stays readable without read markers', async (t) => {
  const { rt } = journalHost(t)
  rt.state.questions.side = { id: 'side-q', question: 'Choose', askedAt: 1 }
  await rt.inboxRead({ sessions: [{ sessionId: 'side', turn: 4 }] })
  delete rt.state.questions.side
  await rt.save()
  rt.state.bots.bot.conversations[0].archived = true
  assert.equal(rt.inboxView().history.some(item => item.id === 'question:side-q'), true)
  assert.equal(Object.hasOwn(rt.inboxView().reads, 'side'), false)
  rt.state.bots.bot.conversations = []
  assert.equal(rt.inboxView().history.some(item => item.id === 'question:side-q'), false)
  rt.state.inboxJournal.history.push({ id: 'question:room-q', ref: 'room-q', kind: 'question', group: 'decide', at: 1, botId: 'bot', roomId: 'room', resolvedAt: Date.now() })
  delete rt.state.rooms.room
  assert.equal(rt.inboxView().history.some(item => item.id === 'question:room-q'), false, 'a remaining member Bot does not keep a deleted group in history')
})

test('the plugin channel shares durable read markers and never answers a pending approval by reading', async (t) => {
  const { ctx, rt, call } = openHost(t, team())
  await rt.load()
  const request = ctx.listeners.get('approval/request')[0]
  void request({ agent: { id: 'writer', session: { id: 'writer' } }, toolName: 'bash', reason: 'Requires approval', callId: 'read-marker-approval', signal: new AbortController().signal }, () => new Promise(() => {}))
  await new Promise(resolve => setImmediate(resolve))
  const before = rt.inboxView().items.map(item => item.id)
  assert.ok(before.some(id => id.startsWith('approval:')))
  const answer = await call('inbox-read', { sessions: [{ sessionId: 'writer', turn: 4 }] })
  assert.equal(answer.ok, true, JSON.stringify(answer.error))
  assert.equal(answer.value.reads.writer.turn, 4)
  assert.deepEqual(rt.inboxView().items.map(item => item.id), before)
  const live = await call('state')
  assert.equal(live.value.inbox.reads.writer.turn, 4)
  assert.equal((await call('inbox-unread', { sessionId: 'writer' })).ok, true)
  assert.equal(rt.inboxView().reads.writer.unread, true)
})
