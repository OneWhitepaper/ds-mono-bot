import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inboxMessageTarget, readInboxContext } from '../src/client/inbox-context.js'
import { createSource, indexRoster } from '../src/client/sources.js'
import { teamActions } from '../src/client/team-core/actions.js'
import { partForRoster } from '../src/client/team-core/roster.js'

function fixture() {
  return indexRoster({
    bots: [{ id: 'bot', name: 'MoMo', sessionId: 'main-2', parts: ['main-1'], conversations: [
      { id: 'bot', sessionId: 'main-2', parts: ['main-1'], title: 'Main', isMain: true },
      { id: 'project', sessionId: 'project-2', parts: ['project-1'], title: 'Project' },
    ] }, { id: 'other', name: 'Other', sessionId: 'other' }],
    rooms: [{ id: 'room', sessionId: 'room-2', ownParts: ['room-1'], name: 'Team' }],
  })
}

function harness(reply = () => ({}), facts = () => ({})) {
  const roster = createSource(fixture())
  const calls = []
  const opened = []
  const call = async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    return reply(endpoint, payload)
  }
  const actions = teamActions({
    call, after: promise => promise,
    partFor: id => partForRoster(roster.getSnapshot(), id),
    openSession: (sessionId, target) => opened.push({ sessionId, target }),
    roster, ui: createSource({}), live: createSource({}), cards: createSource({}),
    heldCards: createSource({}), turnClock: createSource({}), getSessionFacts: facts,
  })
  return { roster, calls, opened, call, actions }
}

test('inbox context reads the exact secondary conversation and preserves historical message sources', async () => {
  const { actions, calls } = harness(() => ({ items: [{ kind: 'bot', sessionId: 'project-1', seq: 12, turn: 3, text: 'Earlier answer' }], cursor: 'earlier' }))
  const context = await actions.inboxContext({ botId: 'bot', sessionId: 'project-1' })
  assert.deepEqual(calls, [{ endpoint: 'chat', payload: { botId: 'bot', sessionId: 'project-2' } }])
  assert.equal(context.messages[0].sessionId, 'project-1')
  assert.equal(context.messages[0].text, 'Earlier answer')
  assert.equal(context.cursor, 'earlier')
})

test('a group context uses the room transcript even when a member Bot is named', async () => {
  const { actions, calls } = harness(() => ({ items: [
    { kind: 'post', botId: 'other', seq: 21, text: 'Team answer' },
    { kind: 'answer', seq: 22, text: 'My answer' },
  ] }))
  const context = await actions.inboxContext({ botId: 'bot', roomId: 'room', sessionId: 'member-private' })
  assert.deepEqual(calls, [{ endpoint: 'room-chat', payload: { roomId: 'room' } }])
  assert.deepEqual(context.messages.map(message => [message.sessionId, message.who, message.role]), [
    ['room-2', 'Other', 'response'], ['room-2', 'You', 'prompt'],
  ])
})

test('missing or mismatched inbox sources fail before any transcript is requested', async () => {
  const { actions, calls } = harness()
  for (const row of [
    { botId: 'deleted', sessionId: 'project-2' },
    { botId: 'bot', sessionId: 'deleted-conversation' },
    { botId: 'other', sessionId: 'project-2' },
    { botId: 'bot', roomId: 'deleted-room', sessionId: 'main-2' },
  ]) await assert.rejects(actions.inboxContext(row), /no longer available/i)
  assert.deepEqual(calls, [])
})

test('context includes only visible message text, omitting tools, cards, attachments and private payload fields', async () => {
  const items = [
    { kind: 'tool', turn: 999, text: 'tool command must stay out' },
    { kind: 'view', text: 'secret form must stay out' },
    { kind: 'thinking', text: 'private reasoning must stay out' },
    { kind: 'user', turn: 1, text: 'Question', images: ['private-image'], data: 'secret payload' },
    { kind: 'bot', turn: 1, seq: 9, texts: ['First paragraph', 'Second paragraph'], code: 'secret command' },
    { kind: 'bot', turn: 2, text: '   ' },
  ]
  const context = await readInboxContext(async () => ({ items }), fixture(), { botId: 'bot', sessionId: 'project-2' })
  assert.deepEqual(context.messages.map(message => [message.role, message.text]), [
    ['prompt', 'Question'], ['response', 'First paragraph\n\nSecond paragraph'],
  ])
  const serialized = JSON.stringify(context)
  for (const hidden of ['tool command', 'secret form', 'private reasoning', 'private-image', 'secret payload', 'secret command']) assert.equal(serialized.includes(hidden), false)
})

test('context is bounded to the latest 24 messages without losing the pagination cursor', async () => {
  const context = await readInboxContext(async () => ({ items: Array.from({ length: 40 }, (_, turn) => ({ kind: 'bot', turn, text: `Reply ${turn}` })), cursor: 'older-page' }), fixture(), { botId: 'bot', sessionId: 'project-2' })
  assert.equal(context.messages.length, 24)
  assert.equal(context.messages[0].turn, 16)
  assert.equal(context.messages.at(-1).turn, 39)
  assert.equal(context.cursor, 'older-page')
})

test('message navigation uses the current conversation while preserving the exact historical event', () => {
  const { actions, opened } = harness()
  actions.openInboxMessage({ botId: 'bot', sessionId: 'project-1' }, { sessionId: 'project-1', seq: 17, turn: 4, role: 'response', text: 'Found answer' })
  actions.openInboxMessage({ roomId: 'room', sessionId: 'room-1' }, { sessionId: 'room-1', seq: 8, messageId: 'group-line:8', role: 'response', text: 'Group answer' })
  assert.deepEqual(opened, [
    { sessionId: 'project-2', target: { turn: 4, messageId: 'event:17', sourceSessionId: 'project-1', role: 'response', snippet: 'Found answer' } },
    { sessionId: 'room-2', target: { messageId: 'group-line:8', sourceSessionId: 'room-1', role: 'response', snippet: 'Group answer', group: true } },
  ])
  const prompt = inboxMessageTarget({ sessionId: 'project-2' }, { seq: 5, who: 'You', text: 'Question' })
  assert.equal(prompt.role, 'prompt')
  assert.equal('turn' in prompt, false, 'a missing turn must not be guessed')
  assert.equal('messageId' in prompt, false, 'a prompt sequence is not an assistant event id')
})

test('marking read addresses secondary and group sessions, clears the correct manual flag, and never answers waiting work', async () => {
  const { actions, calls } = harness()
  await actions.inboxMarkRead([
    { botId: 'bot', sessionId: 'project-2', turn: 5, conversation: { id: 'project', manualUnread: true } },
    { roomId: 'room', sessionId: 'room-2', turn: 7 },
    { roomId: 'room', sessionId: 'room-2', turn: 7 },
  ])
  assert.deepEqual(calls, [
    { endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: 5 }, { sessionId: 'room-2', turn: 7 }] } },
    { endpoint: 'bot-conversation-update', payload: { botId: 'bot', conversationId: 'project', manualUnread: false } },
  ])
})

test('a failed read acknowledgement leaves the manual unread flag intact', async () => {
  const { actions, calls } = harness(endpoint => {
    if (endpoint === 'inbox-read') throw new Error('Read marker could not be saved')
    return {}
  })
  await assert.rejects(actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2', turn: 5, conversation: { id: 'project', manualUnread: true } }]), /could not be saved/)
  assert.deepEqual(calls.map(call => call.endpoint), ['inbox-read'])
})

test('unknown outlines use visible completed response turns, not tool events or unanswered prompts', async () => {
  const { actions, calls } = harness(endpoint => endpoint === 'chat' ? { items: [
    { kind: 'bot', turn: 4, text: 'Earlier' },
    { kind: 'bot', turn: 5, text: 'Latest answer' },
    { kind: 'tool', turn: 900, text: 'Tool output' },
    { kind: 'user', turn: 6, text: 'Unanswered next question' },
  ] } : {})
  await actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2' }])
  assert.deepEqual(calls, [
    { endpoint: 'chat', payload: { botId: 'bot', sessionId: 'project-2' } },
    { endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: 5 }] } },
  ])
})

test('unknown outlines never acknowledge a running turn whose partial answer is already in context', async () => {
  for (const status of [{ state: 'working' }, { status: { running: true } }]) {
    const { actions, calls } = harness(endpoint => endpoint === 'chat' ? { items: [
      { kind: 'bot', turn: 5, text: 'Completed answer' },
      { kind: 'user', turn: 6, text: 'Still working on this' },
      { kind: 'bot', turn: 6, text: 'Partial answer' },
    ] } : {})
    await actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2', ...status }])
    assert.deepEqual(calls.at(-1), { endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: 5 }] } })
  }
})

test('a known completed boundary avoids transcript fallback even while the next turn runs', async () => {
  const { actions, calls } = harness()
  await actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2', turn: 5, state: 'working' }])
  assert.deepEqual(calls, [{ endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: 5 }] } }])
  calls.length = 0
  await actions.inboxMarkRead([])
  assert.deepEqual(calls, [])
})

test('a failed context load does not acknowledge the unknown outline', async () => {
  const { actions, calls } = harness(() => { throw new Error('Transcript unavailable') })
  await assert.rejects(actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2' }]), /Transcript unavailable/)
  assert.deepEqual(calls.map(call => call.endpoint), ['chat'])
})

test('empty contexts acknowledge the fallback boundary and explicit unread uses each exact session', async () => {
  const { actions, calls } = harness(() => ({ items: [] }))
  await actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2' }])
  await actions.inboxMarkUnread({ botId: 'bot', sessionId: 'project-2' })
  await actions.inboxMarkUnread({ roomId: 'room', sessionId: 'room-2' })
  assert.deepEqual(calls, [
    { endpoint: 'chat', payload: { botId: 'bot', sessionId: 'project-2' } },
    { endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: -1 }] } },
    { endpoint: 'inbox-unread', payload: { sessionId: 'project-2' } },
    { endpoint: 'inbox-unread', payload: { sessionId: 'room-2' } },
  ])
})

test('a later explicit unread stays last when an earlier read is still fetching an unknown outline', async () => {
  const context = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { actions, calls } = harness(endpoint => {
    if (endpoint === 'chat') {
      started.resolve()
      return context.promise
    }
    return {}
  })
  const read = actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2' }])
  let unreadFinished = false
  const unread = actions.inboxMarkUnread({ botId: 'bot', sessionId: 'project-2' }).then(() => { unreadFinished = true })
  await started.promise
  assert.equal(unreadFinished, false)
  assert.deepEqual(calls.map(call => call.endpoint), ['chat'])
  context.resolve({ items: [{ kind: 'bot', turn: 5, text: 'Earlier answer' }] })
  await Promise.all([read, unread])
  assert.deepEqual(calls, [
    { endpoint: 'chat', payload: { botId: 'bot', sessionId: 'project-2' } },
    { endpoint: 'inbox-read', payload: { sessions: [{ sessionId: 'project-2', turn: 5 }] } },
    { endpoint: 'inbox-unread', payload: { sessionId: 'project-2' } },
  ])
})

test('a failed queued read does not block a later explicit unread', async () => {
  const { actions, calls } = harness(endpoint => {
    if (endpoint === 'chat') throw new Error('Context read failed')
    return {}
  })
  const read = assert.rejects(actions.inboxMarkRead([{ botId: 'bot', sessionId: 'project-2' }]), /Context read failed/)
  const unread = actions.inboxMarkUnread({ botId: 'bot', sessionId: 'project-2' })
  await Promise.all([read, unread])
  assert.deepEqual(calls.map(call => call.endpoint), ['chat', 'inbox-unread'])
})
