import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/inbox.js'
import { conversationView } from '../src/host/conversations.js'

function host(t) {
  const disposers = []
  const state = { bots: { bot: { id: 'bot', sessionId: 'main-2', segments: [{ sessionId: 'main-1' }], conversations: [
    { id: 'project', sessionId: 'project-2', segments: [{ sessionId: 'project-1' }] },
    { id: 'archived', sessionId: 'archived', archived: true },
  ], tasks: [{ id: 'task', sessionId: 'task-session' }] } }, rooms: {}, exchangeTurns: {} }
  const tails = new Map()
  const agents = new Map()
  const rt = {
    state, conversationView, live: new Map(), botOf: id => state.bots[id], roomOf: () => undefined,
    chatTail: id => tails.get(id), readOnly: () => undefined, hasLoaded: () => true,
    save: async () => {}, ctx: { get: () => agents, effect: fn => disposers.push(fn()) },
  }
  install(rt)
  t.after(() => Promise.allSettled(disposers.map(dispose => dispose?.())))
  return { rt, tails, agents }
}

test('inbox live facts include each current nonarchived Bot conversation after the client drops its session cache', (t) => {
  const { rt, tails } = host(t)
  tails.set('project-2', { lastAt: 100, preview: 'Visible project reply', lastBotAt: 95, latestTurn: 4, text: 'never copy payloads' })
  const first = rt.inboxView()
  assert.deepEqual(Object.keys(first.conversations), ['main-2', 'project-2'])
  assert.deepEqual(first.conversations['project-2'], { lastAt: 100, preview: 'Visible project reply', lastBotAt: 95, latestTurn: 4, running: false })
  assert.deepEqual(first.conversations['main-2'], { running: false })
  assert.equal(JSON.stringify(rt.state.inboxJournal).includes('Visible project reply'), false, 'live previews are not copied into the persistent journal')
  tails.set('project-2', { lastAt: 120, preview: 'A later reply', lastBotAt: 120, latestTurn: 5 })
  assert.equal(rt.inboxView().conversations['project-2'].preview, 'A later reply', 'a later live poll reads the completed lazy tail')
})

test('live conversation facts report live and agent work without treating passive context as queued work', (t) => {
  const { rt, tails, agents } = host(t)
  tails.set('project-2', { lastAt: 100, lastBotAt: 100, latestTurn: 5, preview: 'Partial public response' })
  rt.live.set('project-2', { turn: 5 })
  const running = rt.inboxView().conversations['project-2']
  assert.equal(running.running, true)
  assert.equal(running.lastBotAt, undefined, 'an unfinished response is not a completed reply')
  agents.set('main-2', { status: 'running' })
  assert.equal(rt.inboxView().conversations['main-2'].running, true)
  agents.set('main-2', { status: 'idle', inbox: { nextStep: [{ source: { kind: 'bot-memory' } }, { source: { kind: 'bot', role: 'note' } }] } })
  assert.equal(rt.inboxView().conversations['main-2'].running, false)
  agents.get('main-2').inbox.nextStep.push({ source: { kind: 'user' } })
  assert.equal(rt.inboxView().conversations['main-2'].running, true)
  rt.live.delete('project-2')
  assert.equal(rt.inboxView().conversations['project-2'].lastBotAt, 100)
})

test('private exchange turns cannot become a conversation read boundary and invalid tail fields stay out', (t) => {
  const { rt, tails } = host(t)
  rt.state.exchangeTurns['project-2'] = [7]
  tails.set('project-2', { latestTurn: 7, lastAt: NaN, lastBotAt: Infinity, preview: 'Earlier visible response', tool: 'private command' })
  rt.latestTurnOf = () => 6
  assert.deepEqual(rt.inboxView().conversations['project-2'], { preview: 'Earlier visible response', running: false })
})

test('hosts without the optional agent service can still return conversation facts', (t) => {
  const { rt, tails } = host(t)
  rt.ctx.get = () => { throw new Error('Service is not injected') }
  tails.set('project-2', { lastAt: 3, preview: 'Available', latestTurn: 2 })
  assert.equal(rt.inboxView().conversations['project-2'].preview, 'Available')
})
