import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addressedSession, openSessions, ownChatSessions, pushThreadPart, returnAddress, sameConversation, threadCurrentOfPart, threadOfPart } from '../src/host/threads.js'

const bot = () => ({ id: 'bot', sessionId: 'main-now', segments: [{ sessionId: 'main-old' }], conversations: [
  { id: 'project-a', sessionId: 'a-now', segments: [{ sessionId: 'a-old' }], workDir: '/a' },
  { id: 'project-b', sessionId: 'b-now', segments: [], workDir: '/b' },
  { id: 'archived', sessionId: 'closed-now', segments: [{ sessionId: 'closed-old' }], archived: true },
], tasks: [{ id: 'task', sessionId: 'task-now', status: 'running' }] })

test('a conversation rollover keeps its own history and leaves every sibling unchanged', () => {
  const saved = bot()
  assert.equal(pushThreadPart(saved, 'a-now', 'a-new', { sessionId: 'a-now', endedAt: 4 }), true)
  assert.equal(saved.sessionId, 'main-now')
  assert.equal(saved.conversations[0].sessionId, 'a-new')
  assert.deepEqual(saved.conversations[0].segments.map(part => part.sessionId), ['a-old', 'a-now'])
  assert.equal(saved.conversations[1].sessionId, 'b-now')
  assert.equal(threadCurrentOfPart(saved, 'a-old'), 'a-new')
  assert.equal(threadOfPart(saved, 'a-old').conversationId, 'project-a')
  assert.equal(sameConversation({ bots: { bot: saved } }, 'bot', 'a-old', 'a-new'), true)
  assert.equal(sameConversation({ bots: { bot: saved } }, 'bot', 'a-new', 'b-now'), false)
})

test('return addresses follow the originating conversation and reject archived targets', () => {
  const saved = bot()
  const rt = { botOf: () => saved, chatOf: () => 'main-now' }
  const address = returnAddress(saved, 'a-old')
  assert.deepEqual(address, { conversationId: 'project-a' })
  assert.equal(addressedSession(rt, 'bot', address), 'a-now')
  assert.equal(addressedSession(rt, 'bot', { conversationId: 'archived' }), undefined)
  assert.equal(threadCurrentOfPart(saved, 'closed-old'), undefined)
  assert.deepEqual(ownChatSessions(saved), ['main-now', 'a-now', 'b-now', 'task-now'])
  assert.deepEqual(new Set(openSessions(saved)), new Set(['a-now', 'a-old', 'b-now', 'closed-now', 'closed-old', 'task-now']))
})
