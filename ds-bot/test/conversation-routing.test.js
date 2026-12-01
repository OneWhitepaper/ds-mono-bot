import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'momo-conversation-routing-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, mainBotIds: ['b'], revision: 1,
    bots: { b: { id: 'b', name: 'Chief', sessionId: 'main', createdAt: 1,
      conversations: [
        { id: 'project-a', title: 'Project A', sessionId: 'a-current', segments: [{ sessionId: 'a-old', endedAt: 2 }], createdAt: 1 },
        { id: 'project-b', title: 'Project B', sessionId: 'b-current', createdAt: 1 },
      ],
    } }, rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, views: {}, prefs: {},
  }))
  const agents = new Map()
  const prompts = []
  const ctx = fakeContext({ services: { agents } })
  ctx.sessions = { flush: async () => true }
  ctx.sessionController = {
    prompt: async request => { prompts.push(request) },
    resolveAgent: async id => {
      if (!agents.has(id)) agents.set(id, { id, session: { id }, followups: [], cancelled: [],
        followup(message) { this.followups.push(message) }, cancel(reason) { this.cancelled.push(reason) },
      })
      return { agent: agents.get(id) }
    },
  }
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.ensureCapabilities = async () => {}
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  return { rt, ctx, prompts, agents }
}

test('user input and card answers follow the selected conversation across old parts', async t => {
  const { rt, prompts, agents } = await setup(t)
  await rt.sendUser({ sessionId: 'project-a', content: [{ type: 'text', text: 'A only' }] })
  await rt.sendUser({ sessionId: 'a-old', content: [{ type: 'text', text: 'Still A' }] })
  await rt.sendUser({ sessionId: 'project-b', content: [{ type: 'text', text: 'B only' }] })
  assert.deepEqual(prompts.map(request => request.sessionId), ['a-current', 'a-current', 'b-current'])
  rt.state.questions['a-current'] = { id: 'q', callId: 'call', question: 'Choose', options: [{ label: 'Yes' }] }
  const result = await rt.channelCall('answer-question', { sessionId: 'a-old', questionId: 'q', answer: { selected: ['Yes'] } })
  assert.equal(result.ok, true, result.error?.message)
  assert.equal(agents.get('a-current').followups.length, 1)
  assert.equal(agents.has('main'), false)
})

test('stopping one conversation leaves another conversation running', async t => {
  const { rt, agents } = await setup(t)
  await rt.resolveAgent('a-current')
  await rt.resolveAgent('b-current')
  rt.live.set('a-current', { turn: 1 })
  rt.live.set('b-current', { turn: 2 })
  const result = await rt.channelCall('stop-chat', { botId: 'b', sessionId: 'a-current' })
  assert.equal(result.ok, true)
  assert.equal(agents.get('a-current').cancelled.length, 1)
  assert.equal(agents.get('b-current').cancelled.length, 0)
})

test('archived conversation input is refused before any prompt reaches the engine', async t => {
  const { rt, prompts } = await setup(t)
  rt.state.bots.b.conversations[0].archived = true
  await assert.rejects(rt.sendUser({ sessionId: 'project-a', content: [{ type: 'text', text: 'No delivery' }] }), /archived/i)
  assert.equal(prompts.length, 0)
})

test('an unresolved conversation reply never falls back to the main conversation', async t => {
  const { rt, prompts, agents } = await setup(t)
  for (const role of ['reply', 'report']) {
    await assert.rejects(rt.deliver({ toId: 'b', role, address: { conversationId: 'removed' }, text: 'A private result' }), /no active recipient/i)
  }
  assert.equal(prompts.length, 0)
  assert.equal(agents.has('main'), false)
})

test('messages addressed to a conversation task return to that conversation', async t => {
  const { rt, prompts } = await setup(t)
  rt.state.bots.b.tasks = [{ id: 'task-a', sessionId: 'task-current', status: 'running', conversationId: 'project-a', segments: [{ sessionId: 'task-old' }] }]
  rt.indexSessions()
  await rt.sendUser({ sessionId: 'task-current', content: [{ type: 'text', text: 'Follow-up A' }] })
  await rt.sendUser({ sessionId: 'task-old', content: [{ type: 'text', text: 'Still A' }] })
  assert.deepEqual(prompts.map(request => request.sessionId), ['a-current', 'a-current'])
})

test('a late peer reply to a completed task returns to the task parent conversation', async t => {
  const { rt, agents } = await setup(t)
  rt.state.bots.b.tasks = [{ id: 'task-a', sessionId: 'task-current', status: 'completed', conversationId: 'project-a', segments: [{ sessionId: 'task-old' }] }]
  rt.indexSessions()
  await rt.deliver({ toId: 'b', address: { taskId: 'task-a' }, role: 'reply', text: 'A late result for Project A' })
  assert.equal(agents.get('a-current')?.followups.length, 1)
  assert.equal(agents.has('main'), false)
})

test('the shared Bot browser stop cancels running secondary conversations', async t => {
  const { rt, agents } = await setup(t)
  await rt.resolveAgent('a-current')
  rt.live.set('a-current', { turn: 1 })
  rt.browserChannel = { setHold() {} }
  const result = await rt.channelCall('browser-stop', { botId: 'b' })
  assert.equal(result.ok, true)
  assert.equal(agents.get('a-current').cancelled.length, 1)
})

test('concurrent conversation activity remains separately addressable', async t => {
  const { rt } = await setup(t)
  rt.live.set('a-current', { turn: 1, since: 100, localDoing: { note: 'A work' } })
  rt.live.set('b-current', { turn: 2, since: 200, localDoing: { note: 'B work' } })
  assert.deepEqual(rt.sessionWorkView(), {
    'a-current': { sessionId: 'a-current', since: 100, note: 'A work' },
    'b-current': { sessionId: 'b-current', since: 200, note: 'B work' },
  })
})
