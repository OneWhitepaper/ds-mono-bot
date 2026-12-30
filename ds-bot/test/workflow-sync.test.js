import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import * as React from 'react'
import { indexRoster } from '../src/client/sources.js'

const require = createRequire(import.meta.url)
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS, 'package.json'))('jsdom')
const tick = () => new Promise(resolve => setImmediate(resolve))
const item = { id: 'flow-1', title: 'Report', revision: 1, status: 'active', source: { sessionId: 'session-a', turn: 1 }, workflow: { version: 1, summary: 'Write report', args: {}, steps: [{ id: 's1', kind: 'file', label: 'Write report', path: 'report.txt', content: 'report' }] } }

async function mount(rpc) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const previous = {}
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const { outputFiles } = await build({ stdin: {
    contents: "export { WorkflowLibrary } from './library.js'; export { useWorkflowRequest } from './request.js'; export * from './state.js'",
    resolveDir: fileURLToPath(new URL('../src/client/workflows/', import.meta.url)),
  }, bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, require, window: dom.window, document: dom.window.document,
    AbortController, setTimeout, clearTimeout, console,
    fetch: async (_url, init) => {
      const { endpoint, payload } = JSON.parse(init.body)
      try {
        const value = await rpc(endpoint, payload, init.signal)
        return { ok: true, json: async () => ({ ok: true, value }) }
      }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: error.message } }) } }
    },
  })
  const roster = indexRoster({ bots: [{ id: 'a', name: 'Writer', sessionId: 'session-a' }] })
  function Probe({ action, scope, readOnly }) {
    const request = module.exports.useWorkflowRequest(scope, readOnly)
    return React.createElement('div', null,
      React.createElement('button', { onClick: () => { void request.run(action, { sessionId: scope }) } }, 'Request'),
      React.createElement('p', { role: 'alert' }, request.error))
  }
  const { createRoot } = require('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root'))
  let props = { action: 'preview', scope: 'session-a', readOnly: false }
  const render = async next => {
    props = { ...props, ...next }
    await React.act(async () => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(module.exports.WorkflowLibrary, { sessionId: 'session-a', roster }),
        React.createElement(Probe, props)))
      await tick()
    })
  }
  await render()
  const button = label => [...dom.window.document.querySelectorAll('button')].find(node => node.textContent.trim() === label)
  return { window: dom.window, render, button, changed: module.exports.onChanged, text: () => dom.window.document.body.textContent,
    click: async (label = 'Request') => React.act(async () => { assert.ok(button(label), `Missing button: ${label}`); button(label).click(); await tick() }),
    input: async (label, value) => React.act(async () => {
      const node = [...dom.window.document.querySelectorAll('input')].find(element => element.getAttribute('aria-label') === label || element.labels?.[0]?.textContent.includes(label))
      assert.ok(node, `Missing input: ${label}`)
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(node, value)
      node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await tick()
    }),
    flush: async callback => React.act(async () => { callback?.(); await tick() }),
    close: async () => {
      await React.act(async () => { root.unmount(); await tick() })
      dom.window.close()
      for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
    },
  }
}

test('a workflow saved from another component refreshes the open library, while previews and refused writes do not', async () => {
  let items = []
  let lists = 0
  const ui = await mount(endpoint => {
    if (endpoint === 'workflow-list') { lists += 1; return { items } }
    if (endpoint === 'workflow-save') { items = [item]; return item }
    if (endpoint === 'workflow-preview') return { workflow: item.workflow }
    throw new Error('Write refused')
  })
  try {
    assert.match(ui.text(), /No workflows saved/)
    await ui.click()
    assert.equal(lists, 1)
    await ui.render({ action: 'save' })
    await ui.click()
    assert.match(ui.text(), /Report/)
    assert.equal(lists, 2)
    await ui.render({ action: 'rename' })
    await ui.click()
    assert.match(ui.text(), /Write refused/)
    assert.equal(lists, 2)
  } finally { await ui.close() }
})

test('the open workflow library refreshes when another client bundle publishes a change', async () => {
  let items = []
  const ui = await mount(endpoint => endpoint === 'workflow-list' ? { items } : item)
  try {
    const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('../src/client/workflows/state.js', import.meta.url))], bundle: true, format: 'cjs', write: false, logLevel: 'silent' })
    const other = { exports: {} }
    runInNewContext(outputFiles[0].text, { module: other, exports: other.exports, window: ui.window })
    items = [item]
    await ui.flush(() => other.exports.onChanged())
    assert.match(ui.text(), /Report/)
  } finally { await ui.close() }
})

test('an aborted workflow request cannot refresh a new scope when its response arrives late', async () => {
  let finish
  let lists = 0
  const ui = await mount(endpoint => {
    if (endpoint === 'workflow-list') { lists += 1; return { items: [] } }
    return new Promise(resolve => { finish = resolve })
  })
  try {
    await ui.render({ action: 'save' })
    await ui.click()
    await ui.render({ scope: 'session-b' })
    await ui.flush(() => finish(item))
    assert.equal(lists, 1)
    assert.doesNotMatch(ui.text(), /Report/)
  } finally { await ui.close() }
})

test('automatic library refresh preserves the current run and its cancellation controls', async () => {
  let run
  const requests = []
  const ui = await mount((endpoint, payload) => {
    requests.push({ endpoint, payload })
    if (endpoint === 'workflow-list') return { items: [item] }
    if (endpoint === 'workflow-read') return { ...item, history: run ? [run] : [] }
    if (endpoint === 'workflow-run') return run = { id: 'run-1', workflowId: item.id, sessionId: 'session-a', status: 'running', steps: [] }
    if (endpoint === 'workflow-cancel') return { ...run, status: 'cancelled' }
    return run
  })
  try {
    await ui.click('Report')
    await ui.click('Run workflow')
    assert.ok(ui.button('Cancel run'))
    await ui.flush(ui.changed)
    assert.ok(ui.button('Cancel run'))
    await ui.click('Cancel run')
    assert.equal(requests.find(request => request.endpoint === 'workflow-cancel').payload.runId, 'run-1')
  } finally { await ui.close() }
})

test('automatic library refresh retains unsaved edits and their original revision guard', async () => {
  let current = item
  let edited
  const ui = await mount((endpoint, payload) => {
    if (endpoint === 'workflow-list') return { items: [current] }
    if (endpoint === 'workflow-read') return { ...current, history: [] }
    if (endpoint === 'workflow-edit') { edited = payload; throw new Error('The workflow changed. Refresh before editing.') }
    return current
  })
  try {
    await ui.click('Report')
    await ui.click('Edit workflow')
    await ui.input('Workflow name', 'My unsaved report')
    current = { ...item, revision: 2, title: 'Changed elsewhere' }
    await ui.flush(ui.changed)
    const input = ui.window.document.querySelector('input[aria-label="Workflow name"]')
    assert.equal(input?.value, 'My unsaved report')
    await ui.click('Save changes')
    assert.equal(edited.revision, 1)
    assert.equal(edited.title, 'My unsaved report')
    assert.match(ui.text(), /Refresh before editing/)
  } finally { await ui.close() }
})
