import assert from 'node:assert/strict'
import { test } from 'node:test'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { useAgentSummaryChanges } from '../ui/src/agent-summary-changes.js'
import { installMiniDom } from './mini-dom.mjs'

function mountChanges(t) {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const requests = []
  let current
  t.mock.method(globalThis, 'fetch', (_url, { body, signal }) => new Promise(resolve => {
    requests.push({
      ...JSON.parse(body), signal,
      resolve: response => act(async () => resolve(Response.json(response))),
    })
  }))
  t.after(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  function Probe(props) {
    current = useAgentSummaryChanges(props)
    return null
  }
  return {
    requests,
    get current() { return current },
    render: props => act(async () => root.render(h(Probe, props))),
    retry: () => act(async () => current.retry()),
  }
}

test('summary requests only the selected change, aborts obsolete requests and preserves recorded file order', async t => {
  const view = mountChanges(t)
  const first = { sessionId: 'root', seq: 4, enabled: false }
  await view.render(first)
  assert.equal(view.current.status, 'idle')
  assert.equal(view.requests.length, 0)

  await view.render({ ...first, enabled: true })
  assert.equal(view.current.status, 'loading')
  const obsolete = view.requests[0]
  assert.equal(obsolete.endpoint, 'workspace-changes')
  assert.deepEqual(obsolete.payload, { sessionId: 'root', seq: 4 })

  const latest = { sessionId: 'root', seq: 8, enabled: true }
  await view.render(latest)
  assert.equal(obsolete.signal.aborted, true)
  assert.equal(view.current.status, 'loading')
  assert.deepEqual(view.requests[1].payload, { sessionId: 'root', seq: 8 })
  await view.requests[1].resolve({ ok: true, value: {
    sessionId: 'root', seq: 8, turn: 2, total: 2, added: 12, deleted: 3,
    files: [
      { index: 5, path: '/repo/src/z.js', display: 'src/z.js', added: 12, deleted: 3 },
      { index: 1, path: 'a.png', binary: true, oversized: true },
    ],
  } })
  assert.equal(view.current.status, 'ready')
  assert.deepEqual(view.current.summary, {
    turn: 2, total: 2, added: 12, deleted: 3,
    files: [
      { index: 5, path: '/repo/src/z.js', name: 'src/z.js', added: 12, deleted: 3, binary: false, oversized: false },
      { index: 1, path: 'a.png', name: 'a.png', added: null, deleted: null, binary: true, oversized: true },
    ],
  })
  await obsolete.resolve({ ok: false, error: { code: 'bot/stale' } })
  assert.equal(view.current.status, 'ready')
  await view.render(latest)
  assert.equal(view.requests.length, 2)

  await view.render({ ...latest, enabled: false })
  assert.equal(view.requests[1].signal.aborted, true)
  assert.equal(view.current.status, 'idle')
  assert.equal(view.current.summary, null)
})

test('summary distinguishes expired records from retryable broken responses and rejects cross-session data', async t => {
  const view = mountChanges(t)
  await view.render({ sessionId: 'next', seq: 2, enabled: true })
  await view.requests[0].resolve({ ok: false, error: { code: 'bot/stale' } })
  assert.equal(view.current.status, 'unavailable')

  await view.retry()
  assert.equal(view.current.status, 'loading')
  await view.requests[1].resolve({ ok: true, value: { sessionId: 'old', seq: 2, files: [] } })
  assert.equal(view.current.status, 'error')
  assert.equal(view.current.summary, null)

  await view.retry()
  await view.requests[2].resolve({ ok: true, value: {
    sessionId: 'next', seq: 2, total: 0, added: '42', deleted: -1,
    files: [{ index: 0, path: 'report.txt', added: 0, deleted: 0 }],
  } })
  assert.equal(view.current.status, 'ready')
  assert.deepEqual(view.current.summary, {
    turn: null, total: null, added: null, deleted: null,
    files: [{ index: 0, path: 'report.txt', name: 'report.txt', added: 0, deleted: 0, binary: false, oversized: false }],
  })
})
