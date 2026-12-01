import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/conversation-memory.js'

async function setup(t, config = {}) {
  const home = await mkdtemp(join(tmpdir(), 'momo-conversation-memory-'))
  const handlers = {}
  const bot = { id: 'a', name: 'A', sessionId: 'main-now', conversations: [{ id: 'project', sessionId: 'project-now', title: 'Project' }] }
  const rt = {
    home, config, teamTools: [], state: { bots: { a: bot } },
    load: async () => {}, readOnly: () => undefined,
    botOf: id => id === 'a' ? bot : undefined,
    selfOf: id => ['main-now', 'project-now'].includes(id) ? 'a' : undefined,
    ctx: { on: (name, handler) => { handlers[name] = handler } },
    groupOwners: new Map(), taskOwners: new Map(), pastOwners: new Map(),
    pulse: () => {},
  }
  install(rt)
  t.after(() => rm(home, { recursive: true, force: true }))
  return { rt, handlers, home }
}

test('conversation notes survive reinstall and never load into another conversation', async t => {
  const { rt } = await setup(t)
  const saved = await rt.conversationMemoryEndpoint('conversation-memory-save', { botId: 'a', conversationId: 'project', text: 'Launch the project on Friday.', expectedRevision: 0 })
  assert.equal(saved.entries.length, 1)
  assert.equal((await rt.conversationMemoryEndpoint('conversation-memory-view', { botId: 'a', conversationId: 'a' })).entries.length, 0)
  assert.match(await rt.conversationNotesForSession('project-now'), /Friday/)
  assert.equal(await rt.conversationNotesForSession('main-now'), '')
  install(rt)
  const view = await rt.conversationMemoryEndpoint('conversation-memory-view', { botId: 'a', conversationId: 'project' })
  assert.deepEqual(view.entries, saved.entries)
  await assert.rejects(rt.conversationMemoryEndpoint('conversation-memory-save', { botId: 'a', conversationId: 'project', text: 'Changed', expectedRevision: 0 }), /changed/)
  const deleted = await rt.conversationMemoryEndpoint('conversation-memory-delete', { botId: 'a', conversationId: 'project', id: saved.entries[0].id, expectedRevision: saved.revision })
  assert.deepEqual(deleted.entries, [])
})

test('a Bot cannot write or recall notes from another Bot and a read-only host cannot save', async t => {
  const { rt } = await setup(t)
  await assert.rejects(rt.writeConversationMemory({ botId: 'other', conversationId: 'other', text: 'No' }, { callerSessionId: 'project-now' }), /own conversations/)
  await assert.rejects(rt.readConversationMemory({ botId: 'a', conversationId: 'missing' }), /Unknown conversation/)
  rt.readOnly = () => 'Another host owns this team'
  await assert.rejects(rt.conversationMemoryEndpoint('conversation-memory-save', { botId: 'a', conversationId: 'project', text: 'No' }), /Another host/)
})

test('pre-step injects only current notes, suppresses the same revision, and announces deletion', async t => {
  const { rt, handlers } = await setup(t)
  const saved = await rt.writeConversationMemory({ botId: 'a', conversationId: 'project', text: 'Use the blue design.' })
  const run = (sessionId, history = []) => handlers['agent/pre-step']({ agent: { id: sessionId, session: { deriveMessages: () => history } } }, async () => ({ kind: 'enter', messages: [] }))
  assert.deepEqual((await run('main-now')).messages, [])
  const first = (await run('project-now')).messages[0]
  assert.equal(first.source.conversationId, 'project')
  assert.equal(first.source.revision, 1)
  assert.match(first.content[0].text, /blue design/)
  assert.deepEqual((await run('project-now', [first])).messages, [])
  await rt.writeConversationMemory({ botId: 'a', conversationId: 'project', id: saved.entries[0].id, remove: true })
  const removed = (await run('project-now', [first])).messages[0]
  assert.equal(removed.source.revision, 2)
  assert.match(removed.content[0].text, /removed/)
  rt.config.memory = false
  assert.deepEqual((await run('project-now', [first])).messages, [])
})

test('background tasks inherit the parent conversation notes and group sessions cannot read them', async t => {
  const { rt } = await setup(t)
  await rt.writeConversationMemory({ botId: 'a', conversationId: 'project', text: 'Keep the workspace tidy.' })
  rt.state.bots.a.tasks = [{ id: 'task', sessionId: 'task-now', conversationId: 'project' }]
  rt.selfOf = () => 'a'
  assert.match(await rt.conversationNotesForSession('task-now'), /workspace tidy/)
  rt.groupOwners.set('group-now', { botId: 'a', roomId: 'group' })
  assert.equal(await rt.conversationNotesForSession('group-now'), '')
  await assert.rejects(rt.readConversationMemory({ conversationId: 'project' }, { callerSessionId: 'group-now' }), /Only a Bot conversation/)
})

test('disabled memory leaves the conversation note tool out and refuses note endpoints', async t => {
  const { rt } = await setup(t, { memory: false })
  assert.equal(rt.teamTools.some(tool => tool.name === 'conversation_notes'), false)
  assert.equal(await rt.conversationNotesForSession('project-now'), '')
  await assert.rejects(rt.readConversationMemory({ botId: 'a', conversationId: 'project' }), /Memory is turned off/)
})

test('archived conversation notes stay readable while user and Bot writes are refused', async t => {
  const { rt } = await setup(t)
  const saved = await rt.writeConversationMemory({ botId: 'a', conversationId: 'project', text: 'Saved before archive.' })
  rt.state.bots.a.conversations[0].archived = true
  assert.deepEqual((await rt.readConversationMemory({ botId: 'a', conversationId: 'project' })).entries, saved.entries)
  await assert.rejects(rt.writeConversationMemory({ botId: 'a', conversationId: 'project', text: 'No user edit.' }), /archived conversation/)
  await assert.rejects(rt.writeConversationMemory({ conversationId: 'project', id: saved.entries[0].id, remove: true }, { callerSessionId: 'project-now' }), /archived conversation/)
})
