import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useClassicBackgroundJobs } = await import('../ui/src/background-job-list.js')

test('background job lists coalesce feed updates and ignore requests from a closed or switched session', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', (_url, { body, signal }) => {
    const { endpoint, payload } = JSON.parse(body)
    const { promise, resolve } = Promise.withResolvers()
    requests.push({ endpoint, payload, signal, resolve })
    return promise
  })
  const listeners = new Set()
  const feed = { on: listener => { listeners.add(listener); return () => listeners.delete(listener) } }
  const emit = (event, data) => { for (const listener of listeners) listener(event, data) }
  const notify = sessionId => emit('jobs', { sessionId })
  const finish = (index, value) => act(async () => requests[index].resolve({ ok: true, json: async () => ({ ok: true, value }) }))
  const root = createRoot(document.createElement('div'))
  t.after(() => act(() => root.unmount()))
  let state
  function Probe({ sessionId, enabled }) {
    state = useClassicBackgroundJobs(sessionId, feed, enabled)
    return null
  }
  const show = (sessionId, enabled = true) => act(() => root.render(h(Probe, { sessionId, enabled })))

  show('a', false)
  assert.equal(requests.length, 0)
  assert.equal(state.loading, false)
  show('a')
  assert.equal(state.loading, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].endpoint, 'job-list')
  assert.deepEqual(requests[0].payload, { sessionId: 'a' })
  notify('b')
  notify('a')
  notify('a')
  assert.equal(requests.length, 1)
  await finish(0, { jobs: [{ id: '01', status: 'running' }] })
  assert.equal(requests.length, 2)
  assert.equal(state.jobs[0].id, '01')
  assert.equal(state.loading, false)

  show('b')
  assert.equal(requests[1].signal.aborted, true)
  assert.deepEqual(requests[2].payload, { sessionId: 'b' })
  await finish(1, { jobs: [{ id: 'stale', status: 'completed' }] })
  assert.deepEqual(state.jobs, [])
  assert.equal(state.loading, true)

  show('b', false)
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(listeners.size, 0)
  await finish(2, { jobs: [{ id: 'hidden', status: 'running' }] })
  assert.deepEqual(state.jobs, [])
  assert.equal(requests.length, 3)

  show('b')
  assert.deepEqual(requests[3].payload, { sessionId: 'b' })
  await finish(3, { jobs: [{ id: '02', status: 'stopping' }] })
  assert.equal(state.jobs[0].id, '02')
  emit('hello', { resumed: true })
  assert.equal(requests.length, 4)
  emit('hello', { resumed: false })
  assert.deepEqual(requests[4].payload, { sessionId: 'b' })
  await finish(4, { jobs: [{ id: '02', status: 'killed' }] })
  assert.equal(state.jobs[0].status, 'killed')
})
