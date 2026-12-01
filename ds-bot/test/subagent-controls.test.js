import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installSubagentControls } from '../src/host/subagent-controls.js'

function fixture() {
  const seen = []
  const service = {
    listDescendants: async () => [
      { id: 'child', parentId: 'root', kind: 'child', mode: 'continuable', activity: 'inactive' },
      { id: 'once', parentId: 'root', kind: 'child', mode: 'one-shot', activity: 'running' },
    ],
    prompt: async request => { seen.push(['prompt', request]); return { messageId: 'accepted' } },
    selectModelByUser: async request => { seen.push(['model', request]); return { selected: request } },
    interruptByUser: async id => { seen.push(['interrupt', id]); return { accepted: true } },
  }
  let released = false
  const rt = { ctx: { get: name => name === 'subagents' ? service : name === 'sessionQuery' ? {
    observeSession: async () => ({ projections: { values: { modelSelection: { pending: { provider: 'p', model: 'm', reasoningEffort: 'high' } } } }, [Symbol.dispose]: () => { released = true } }),
  } : undefined }, agentOf: id => ['root', 'side'].includes(id) ? {} : undefined, readOnly: () => undefined }
  installSubagentControls(rt)
  const body = { rootSessionId: 'root', parentSessionId: 'root', sessionId: 'child' }
  return { rt, body, seen, released: () => released }
}

test('authorized continuable child accepts text and inline images through public subagent prompt', async () => {
  const { rt, body, seen } = fixture()
  const content = [{ type: 'text', text: 'Continue' }, { type: 'image', mediaType: 'image/png', data: 'aA==' }]
  assert.deepEqual(await rt.sendSubagent({ ...body, requestId: 'request', mode: 'steer', content }), { messageId: 'accepted' })
  assert.deepEqual(seen[0], ['prompt', { childSessionId: 'child', requestId: 'request', delivery: 'steer', content }])
})

test('subagent model read stays passive and model/stop use public authorized control methods', async () => {
  const { rt, body, seen, released } = fixture()
  const state = await rt.subagentEndpoint('session-subagent-controls', body)
  assert.equal(state.current.reasoningEffort, 'high')
  assert.equal(released(), true)
  await rt.subagentEndpoint('session-subagent-model', { ...body, ref: 'provider/model', reasoningEffort: 'low' })
  await rt.subagentEndpoint('session-subagent-stop', body)
  assert.deepEqual(seen, [['model', { childSessionId: 'child', provider: 'provider', model: 'model', reasoningEffort: 'low' }], ['interrupt', 'child']])
})

test('subagent controls reject foreign roots, wrong parents, side Sessions, one-shot input and files', async () => {
  const { rt, body, seen } = fixture()
  for (const patch of [{ rootSessionId: 'foreign' }, { parentSessionId: 'foreign' }, { sessionId: 'side' }, { sessionId: 'once' }, { files: ['file'] }]) {
    await assert.rejects(rt.sendSubagent({ ...body, ...patch, content: [{ type: 'text', text: 'Hi' }] }))
  }
  assert.deepEqual(seen, [])
})
