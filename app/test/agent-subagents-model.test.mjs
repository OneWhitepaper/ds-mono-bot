import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'
import { loadClientModule } from './helpers/client-module.mjs'

const { agentSubagentAddress, groupAgentSubagents, useAgentSubagents } = await loadClientModule(new URL('../ui/src/agent-subagents-model.js', import.meta.url))

const child = (id, parentId, overrides) => ({
  id, parentId, mode: 'continuable', status: 'running', title: id, transcriptAvailable: true, ...overrides,
})

test('subagent addresses preserve nested lineage and reject external, unavailable, and unrooted rows', () => {
  const running = child('running', 'root')
  const inactive = child('inactive', 'running', { mode: 'one-shot', status: 'inactive' })
  const external = child('external', 'root', { external: true, status: 'inactive', transcriptAvailable: false })
  const diagnostic = child('diagnostic', 'root', { status: 'unknown', reason: 'corrupt' })
  const items = [running, inactive, external, diagnostic]

  assert.deepEqual(groupAgentSubagents(items), { active: [running], finished: [inactive], unavailable: [external, diagnostic] })
  assert.deepEqual(agentSubagentAddress(items, 'root', 'inactive'), {
    sessionId: 'inactive', parentSessionId: 'running', mode: 'one-shot', label: 'inactive',
    ancestors: [{ sessionId: 'root' }, { sessionId: 'running', mode: 'continuable' }],
  })
  assert.equal(agentSubagentAddress(items, 'some-root', 'running'), null)
  assert.equal(agentSubagentAddress(items, 'root', 'external'), null)
  assert.equal(agentSubagentAddress(items, 'root', 'diagnostic'), null)
  assert.equal(agentSubagentAddress([...items, child('orphan', 'external')], 'root', 'orphan'), null)
})

test('subagent catalog ignores late replies from a previous session, stays idle when disabled, and deduplicates unchanged rows', async t => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  const root = createRoot(node)
  const requests = []
  t.mock.method(globalThis, 'fetch', (_url, options) => new Promise(resolve => {
    const { endpoint, payload } = JSON.parse(options.body)
    const sessionId = payload.sessionId
    assert.equal(endpoint, 'session-subagents')
    requests.push({ sessionId, signal: options.signal, respond: rows => resolve({
      ok: true, json: async () => ({ ok: true, value: { sessionId, descendants: rows } }),
    }) })
  }))
  let catalog
  function Harness({ sessionId, enabled }) {
    catalog = useAgentSubagents({ sessionId, enabled, live: false })
    return null
  }
  const render = (sessionId, enabled = true) => act(async () => root.render(h(Harness, { sessionId, enabled })))
  try {
    await render('first', false)
    assert.equal(requests.length, 0)
    await render('first')
    assert.equal(catalog.loading, true)
    await render('second')
    assert.equal(requests[0].signal.aborted, true)
    assert.deepEqual(catalog.rows, [])
    await act(async () => requests[0].respond([child('first-child', 'first')]))
    assert.deepEqual(catalog.rows, [])

    await act(async () => requests[1].respond([child('second-child', 'second')]))
    assert.deepEqual(catalog.rows.map(item => item.id), ['second-child'])
    const previous = catalog
    await act(async () => catalog.refresh())
    await act(async () => requests[2].respond([child('second-child', 'second')]))
    assert.equal(catalog, previous)
  } finally {
    await act(async () => root.unmount())
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})

test('subagents pane groups and expands rows, keeps child details local, and can continue an editable child', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const app = fileURLToPath(new URL('..', import.meta.url))
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../ui/src/agent-subagents-pane.js', import.meta.url))],
    absWorkingDir: app, bundle: true, format: 'cjs', external: ['react', 'react-dom'], write: false,
    plugins: [{ name: 'child-follow', setup(builder) {
      builder.onResolve({ filter: /^\.\/(session-chat|classic-trajectory|classic-trajectory-model)\.js$/ }, args => ({ path: args.path, namespace: 'child-follow' }))
      builder.onLoad({ filter: /.*/, namespace: 'child-follow' }, args => ({
        contents: args.path.endsWith('/session-chat.js') ? `
          import { createElement as h } from 'react'
          const log = { events: [], writing: null }
          export function useSessionFollow(props) {
            if (props.enabled) childFollows.push(props)
            return { log }
          }
          export function SessionTranscript({ readOnly, ancestors }) {
            return h('p', { 'data-subagent-read-only': readOnly, 'data-ancestors': (ancestors ?? []).map(item => item.sessionId).join(',') }, 'Recorded child reply')
          }
        ` : args.path.endsWith('/classic-trajectory.js') ? 'export const ClassicTrajectory = () => null'
          : 'export const buildTrajectoryRows = () => []',
      }))
    } }],
  })
  const childFollows = []
  const sandbox = { module: { exports: {} }, require: createRequire(import.meta.url), childFollows }
  runInNewContext(outputFiles[0].text, sandbox)
  const { AgentSubagentsPane } = sandbox.module.exports
  const node = document.createElement('div')
  document.body.appendChild(node)
  const root = createRoot(node)
  const rows = [
    child('live', 'root'),
    child('live-nested', 'live'),
    ...Array.from({ length: 65 }, (_, i) => child(`ended-${i}`, i === 0 ? 'live' : 'root', { status: 'inactive', mode: i === 1 ? 'one-shot' : 'continuable' })),
    child('external', 'root', { external: true, transcriptAvailable: false }),
  ]
  const catalog = { sessionId: 'root', rows, loading: false }
  const continuations = []
  const team = { actions: { openAgentSubagentConversation: (...args) => { continuations.push(args); return true } } }
  const render = (readOnly = false) => act(async () => root.render(h(AgentSubagentsPane, { sessionId: 'root', readOnly, catalog, team })))
  const click = element => act(async () => element.dispatchEvent(new window.Event('click')))
  const displayed = () => node.querySelectorAll('[data-subagent-id]').length
  try {
    await render()
    assert.equal(displayed(), 12)
    assert.deepEqual(node.querySelectorAll('h3').map(heading => heading.textContent), ['Active · 2', 'Ended · 65', 'Unavailable · 1'])
    assert.match(node.querySelector('[data-subagent-id="live-nested"]').textContent, /Assigned by liveRunning/)
    assert.equal(node.querySelector('[data-subagent-id="ended-0"]').textContent, 'ended-0')
    assert.equal(node.querySelector('[data-subagent-id="external"]'), null)
    assert.equal(childFollows.length, 0)
    assert.equal(node.querySelector('.dsb-subagents-more').textContent, 'Show 50 more')
    await click(node.querySelector('.dsb-subagents-more'))
    assert.equal(displayed(), 62)
    const entry = node.querySelector('[data-subagent-id="ended-0"]')
    await click(entry)
    assert.equal(node.querySelector('.dsb-subagents-list').hidden, true)
    assert.equal(node.querySelector('[data-subagent-read-only]').getAttribute('data-ancestors'), 'root,live')
    assert.equal(childFollows.at(-1).parent, 'live')
    assert.equal(childFollows.at(-1).sessionId, 'ended-0')
    assert.equal(node.querySelector('[data-subagent-read-only]').getAttribute('data-subagent-read-only'), 'true')
    assert.equal(document.activeElement, node.querySelector('.dsb-subagents-back'))
    await click(node.querySelector('.dsb-subagents-continue'))
    assert.equal(continuations[0][0], 'root')
    assert.deepEqual(Array.from(continuations[0][1], item => item.sessionId), ['live', 'ended-0'])
    assert.equal(node.querySelector('.dsb-subagents-list').hidden, true)
    await render(true)
    assert.equal(node.querySelector('.dsb-subagents-continue'), null)
    await render()
    await click(node.querySelector('.dsb-subagents-back'))
    assert.equal(node.querySelector('.dsb-subagents-list').hidden, false)
    assert.equal(document.activeElement, entry)
    assert.equal(displayed(), 62)
    await click(node.querySelector('[data-subagent-id="ended-1"]'))
    assert.equal(node.querySelector('.dsb-subagents-continue'), null)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
