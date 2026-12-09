import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClassicSessionData } from '../ui/src/classic-session-data.js'
import { summarizeAgentEvents, trajectoryOverview, visibleAgentEvents } from '../ui/src/agent-summary-model.js'
import { agentSidebarWidth } from '../ui/src/agent-layout.js'

test('Agent proportions give compact windows reading room without changing the saved sidebar width', () => {
  assert.equal(agentSidebarWidth(280, 1033), 188)
  assert.equal(agentSidebarWidth(280, 1440), 262)
  assert.equal(agentSidebarWidth(280, 1920), 280)
  assert.equal(agentSidebarWidth(264, 1920), 264)
})

test('trajectory duration includes only recorded completed turns and never fabricates a running duration', () => {
  const event = (type, turn, time) => ({ type, time, data: { turn } })
  const events = [event('turn/start', 1, 100), event('turn/end', 1, 800),
    event('turn/start', 2, 900), event('turn/end', 2, 1100),
    event('turn/end', 3, 1200), event('turn/start', 4, 1300)]
  assert.deepEqual(trajectoryOverview(events, [{}, {}, {}]), { count: 3, elapsedMs: 900 })
  assert.deepEqual(trajectoryOverview(events.slice(-1), [{}]), { count: 1, elapsedMs: null })
})

test('the summary follows the root transcript while the center views a child', () => {
  const store = createClassicSessionData('root')
  const root = { sessionId: 'root', events: ['root event'] }
  const child = { sessionId: 'child', parent: 'root', events: ['child event'] }
  store.setTrajectory(root)
  store.setTrajectory(child)
  assert.equal(store.trajectory.getSnapshot(), child)
  assert.equal(store.rootTrajectory.getSnapshot(), root)
  assert.equal(createClassicSessionData('other').rootTrajectory.getSnapshot(), null)
})

test('the summary lists retained sources and changes without hidden, failed or duplicate tool output', () => {
  const image = { attachmentId: 'image-1', mediaType: 'image/png', width: 10, height: 10, bytes: 256 }
  const meta = { kind: 'momo-image-generation', source: 'custom', image: { ...image, previewUrl: 'https://untrusted.invalid/image.png' } }
  const event = (seq, type, data) => ({ seq, type, data })
  const fromUser = (name) => ({ source: { kind: 'user' }, content: [{ type: 'image', attachment: { name } }] })
  const events = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', fromUser('hidden.png')),
    event(3, 'workspace/changes', {}),
    event(4, 'turn/end', { turn: 1 }),
    event(5, 'turn/start', { turn: 2 }),
    event(6, 'user/message', { source: { kind: 'context' }, content: [{ type: 'file', attachment: { name: 'system' } }] }),
    event(7, 'user/message', fromUser('source.png')),
    event(8, 'tool/result', { message: { isError: true }, meta: { ...meta, image: { ...image, attachmentId: 'failed' } } }),
    event(9, 'tool/result', { message: {}, meta }),
    event(10, 'tool/ptc-dispatch', { meta }),
    event(11, 'workspace/changes', { turn: 2 }),
    event(12, 'deliverables/presented', { files: [{ path: '/some/notes.txt' }, { path: '' }] }),
    event(13, 'deliverables/presented', { files: [{ path: '/some/notes.txt' }, { path: '/other/notes.txt' }] }),
  ]
  const result = summarizeAgentEvents(visibleAgentEvents(events, [1]))
  assert.deepEqual(result.changes.map(change => change.seq), [11])
  assert.deepEqual(result.deliverables.map(item => item.key), ['13:1', '13:0', '9:generated'])
  assert.deepEqual(result.deliverables.slice(0, 2).map(item => item.path), ['/other/notes.txt', '/some/notes.txt'])
  assert.equal(result.deliverables[2].generated, true)
  assert.deepEqual(result.deliverables[2].block.attachment, image)
  assert.deepEqual(result.sources.map(item => [item.name, item.seq]), [['source.png', 7]])
})
