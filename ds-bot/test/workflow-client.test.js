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
const workflow = { version: 1, summary: 'Write the report', args: { text: { label: 'Report text', default: 'old text' } }, steps: [{ id: 's1', kind: 'file', label: 'Write report', path: 'report.txt', content: { $arg: 'text' } }] }
const toolResult = (name, overrides = {}) => ({ kind: 'tool-result', phase: 'result', name, call: { name }, argsRaw: JSON.stringify({ path: 'report.txt', content: 'Report' }), isError: false, subCalls: [], ...overrides })
const writes = () => [toolResult('write'), toolResult('write', { argsRaw: JSON.stringify({ path: 'summary.txt', content: 'Summary' }) })]
const completedTurn = (toolCallCount = 2, subagentCount = 0) => ({ turn: 1, status: 'closed', start: { seq: 1 }, end: { seq: 5, data: { reason: { kind: 'completed' } } }, data: new Map([['turn-process', { toolCallCount, subagentCount }]]), workflowTools: [...Array.from({ length: toolCallCount }, (_, i) => toolResult('write', { argsRaw: JSON.stringify({ path: `report-${i}.txt`, content: 'Report' }) })), ...Array.from({ length: subagentCount }, () => toolResult('subagent'))] })
const source = { sessionId: 'session-a', turn: 1, ownerKey: 'bot:a', kind: 'bot' }
const item = { id: 'flow-1', title: 'Report', revision: 1, workflow, source, status: 'active', shared: false, updatedAt: 1, runnable: true }
const roster = indexRoster({ bots: [{ id: 'a', name: 'Writer', sessionId: 'session-a' }], agents: [{ id: 'agent', sessions: ['session-b'] }] })

async function mount(name, props, rpc) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const previous = {}
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const calls = []
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('../src/client/workflows/index.js', import.meta.url))], bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent', external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'] })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, require, window: dom.window, document: dom.window.document,
    AbortController, setTimeout, clearTimeout, console,
    fetch: async (_url, init) => {
      const { endpoint, payload } = JSON.parse(init.body)
      calls.push({ endpoint, payload, signal: init.signal })
      try { return { ok: true, json: async () => ({ ok: true, value: await rpc(endpoint, payload, init.signal) }) } }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: error.message } }) } }
    },
  })
  const { createRoot } = require('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root'))
  const render = async next => { props = { ...props, ...next }; await React.act(async () => { root.render(React.createElement(module.exports[name], props)); await tick() }) }
  await render()
  const button = label => [...dom.window.document.querySelectorAll('button')].find(node => node.textContent.trim() === label)
  const checkbox = label => [...dom.window.document.querySelectorAll('input[type=checkbox]')].find(node => node.getAttribute('aria-label') === label || [...node.labels].some(element => element.textContent.trim() === label))
  const click = async label => { const node = button(label); assert.ok(node, `Missing button: ${label}`); assert.equal(node.disabled, false, `${label} disabled`); await React.act(async () => { node.click(); await tick() }) }
  const input = async (label, value) => {
    const node = [...dom.window.document.querySelectorAll('input,textarea')].find(element => element.getAttribute('aria-label') === label || element.labels?.[0]?.textContent.includes(label))
    assert.ok(node, `Missing input: ${label}`)
    await React.act(async () => {
      const prototype = node.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
      node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await tick()
    })
  }
  return { calls, render, click, input, button, checkbox, document: dom.window.document, text: () => dom.window.document.body.textContent, flush: async () => React.act(async () => { await tick() }), close: async () => {
    await React.act(async () => { root.unmount(); await tick() })
    dom.window.close()
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
  } }
}

test('a completed turn previews only on request and saves edited content with its source turn', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, (endpoint, payload) => endpoint === 'workflow-preview' ? { draftId: 'draft-1', source, workflow } : { ...item, title: payload.title, workflow: payload.workflow })
  try {
    assert.equal(ui.calls.length, 0)
    await ui.click('Save workflow')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', turn: 1 })
    await ui.input('Workflow name', 'A new report')
    await ui.click('Save workflow')
    assert.equal(ui.calls.at(-1).endpoint, 'workflow-save')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', draftId: 'draft-1', title: 'A new report', workflow, shared: false })
    assert.match(ui.text(), /Workflow saved/)
  } finally { await ui.close() }
})

test('workflow step selection preserves dependencies and identifies manual computer actions', async () => {
  const definition = { ...workflow, steps: [
    ...workflow.steps,
    { id: 's2', kind: 'file', label: 'Copy report', path: 'copy.txt', content: { $step: 's1' } },
    { id: 's3', kind: 'file', label: 'Copy again', path: 'again.txt', content: { $step: 's2' } },
    { id: 's4', kind: 'browser', label: 'Open in person', where: 'yourComputer', action: 'open', url: 'https://example.com/' },
  ] }
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-preview'
    ? { draftId: 'step-draft', source, workflow: definition }
    : item)
  try {
    await ui.click('Save workflow')
    const checkbox = name => ui.checkbox(`Include step: ${name}`)
    const toggle = async name => React.act(async () => { checkbox(name).click(); await tick() })
    assert.match(checkbox('Open in person').closest('li').textContent, /Manual step/)
    await toggle('Write report')
    assert.equal(checkbox('Copy report').checked, false)
    assert.equal(checkbox('Copy again').checked, false)
    assert.equal(checkbox('Open in person').checked, true)
    await toggle('Copy again')
    assert.equal(checkbox('Write report').checked, true)
    assert.equal(checkbox('Copy report').checked, true)
    await toggle('Open in person')
    await ui.click('Save workflow')
    assert.deepEqual(ui.calls.at(-1).payload.workflow.steps.map(step => step.id), ['s1', 's2', 's3'])
  } finally { await ui.close() }
})

test('workflow previews explain suggested or unavailable conditions without changing the saved definition', async () => {
  const detected = 'Review the suggested conditions before saving.'
  const unavailable = 'No conditions were suggested. Verify any conditional steps before saving.'
  for (const decisionStatus of ['detected', 'unavailable', 'none', undefined]) {
    const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-preview' ? { draftId: 'condition-draft', source, workflow, decisionStatus } : item)
    try {
      assert.equal(ui.calls.length, 0)
      await ui.click('Save workflow')
      assert.equal(ui.text().includes(detected), decisionStatus === 'detected')
      assert.equal(ui.text().includes(unavailable), decisionStatus === 'unavailable')
      await ui.click('Save workflow')
      assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', draftId: 'condition-draft', title: workflow.summary, workflow, shared: false })
    } finally { await ui.close() }
  }
})

test('switching the preview source aborts its pending request and ignores its late response', async () => {
  let finish
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => new Promise(resolve => { finish = resolve }))
  try {
    await ui.click('Save workflow')
    await ui.render({ sessionId: 'session-b' })
    assert.equal(ui.calls[0].signal.aborted, true)
    await React.act(async () => { finish({ source, workflow }); await tick() })
    assert.doesNotMatch(ui.text(), /Workflow name|Write report/)
    assert.equal(ui.calls.length, 1)
  } finally { await ui.close() }
})

test('read-only, archived and uncaptured local-agent turns cannot start a workflow preview', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick({ ...roster, readOnly: true }) }, () => { throw new Error('No request allowed') })
  try {
    assert.equal(ui.button('Save workflow')?.disabled, true)
    await ui.render({ useRoster: pick => pick(indexRoster({ bots: [{ ...roster.bots[0], model: 'local-codex-cli/default' }] })) })
    assert.equal(Boolean(ui.button('Save workflow')), false)
    await ui.render({ useRoster: pick => pick(indexRoster({ bots: [{ ...roster.bots[0], conversations: [{ id: 'a', isMain: true, sessionId: 'session-a', archived: true }] }] })) })
    assert.equal(Boolean(ui.button('Save workflow')), false)
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('workflow capture requires completed action evidence and hides partial or text-only history', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(0), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
  try {
    assert.equal(Boolean(ui.button('Save workflow')), false)
    for (const reason of ['error', 'aborted', 'interrupted']) {
      await ui.render({ turn: { ...completedTurn(), end: { data: { reason: { kind: reason } } } } })
      assert.equal(Boolean(ui.button('Save workflow')), false, reason)
    }
    for (const turn of [
      { ...completedTurn(), workflowTools: undefined },
      { ...completedTurn(), start: undefined },
      { ...completedTurn(), end: { seq: 5 } },
      { ...completedTurn(), workflowTools: [toolResult('write', { isError: true })] },
    ]) {
      await ui.render({ turn })
      assert.equal(Boolean(ui.button('Save workflow')), false)
    }
    for (const turn of [completedTurn(), { ...completedTurn(), data: undefined }, { ...completedTurn(), workflowTools: [toolResult('run_code', { subCalls: writes() })] }]) {
      await ui.render({ turn })
      assert.equal(ui.button('Save workflow')?.disabled, false)
    }
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('ordinary answers with internal discovery tools do not offer a workflow in Bot or Agent chats', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const ui = await mount('WorkflowTurnTail', { sessionId, turn: completedTurn(), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
    try {
      for (const name of ['list_bots', 'list_bot_models', 'list_capabilities', 'list_agents', 'tool_search', 'run_code']) {
        const root = toolResult(name)
        for (const workflowTools of [[root], [toolResult('run_code', { subCalls: [root] })]]) {
          await ui.render({ turn: { ...completedTurn(), workflowTools } })
          assert.equal(Boolean(ui.button('Save workflow')), false, `${sessionId}: ${name}`)
        }
      }
      await ui.render({ turn: { ...completedTurn(), workflowTools: [toolResult('list_bots'), ...writes()] } })
      assert.equal(ui.button('Save workflow')?.disabled, false)
      assert.equal(ui.calls.length, 0)
    } finally { await ui.close() }
  }
})

test('save suggestions reuse Skill Burger action folding and worthiness in both modes', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const ui = await mount('WorkflowTurnTail', { sessionId, turn: completedTurn(), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
    try {
      const hidden = [
        completedTurn(1), completedTurn(0, 1),
        [toolResult('write'), toolResult('write')],
        [toolResult('mcp__docs__get_page'), toolResult('mcp__docs__search_pages')],
        [toolResult('list_bots'), toolResult('write')],
        [toolResult('tool_search'), toolResult('list_agents')],
        [toolResult('browser_snapshot'), toolResult('browser_screenshot')],
        [toolResult('run_code', { subCalls: [toolResult('write')] })],
      ]
      for (const value of hidden) {
        await ui.render({ turn: Array.isArray(value) ? { ...completedTurn(), workflowTools: value } : value })
        assert.equal(Boolean(ui.button('Save workflow')), false)
      }
      for (const workflowTools of [writes(), [toolResult('mcp__docs__get_page'), toolResult('mcp__docs__create_page')], [toolResult('delegate_work', { argsRaw: JSON.stringify({ to: 'Helper', goal: 'Review the report' }) }), toolResult('write')]]) {
        await ui.render({ turn: { ...completedTurn(), workflowTools } })
        assert.equal(ui.button('Save workflow')?.disabled, false)
      }
      assert.equal(ui.calls.length, 0)
    } finally { await ui.close() }
  }
})

test('only the latest completed task offers a suggestion and saved turns survive remounts', async () => {
  let facts = { turns: new Map([[1, completedTurn()]]), openTurn: undefined }
  let notify
  const actions = { turnFacts: () => facts, watchTurns: (_id, listener) => { notify = listener; return () => {} } }
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), actions, useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-runs' ? { runs: [], changes: [] } : endpoint === 'workflow-preview' ? { draftId: 'draft-1', source, workflow } : item)
  try {
    await ui.click('Save workflow')
    await ui.click('Save workflow')
    await ui.render({ sessionId: 'session-b' })
    await ui.render({ sessionId: 'session-a' })
    assert.match(ui.text(), /Workflow saved/)
    assert.equal(Boolean(ui.button('Save workflow')), false)
    facts = { turns: new Map([[1, completedTurn()], [2, { turn: 2, status: 'open' }]]), openTurn: 2 }
    await React.act(async () => { notify(); await tick() })
    assert.equal(ui.text(), '')
    assert.deepEqual(ui.calls.filter(call => call.endpoint !== 'workflow-runs').map(call => call.endpoint), ['workflow-preview', 'workflow-save'])
  } finally { await ui.close() }
})

test('closing a workflow suggestion hides only that turn without fetching a draft', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => { throw new Error('No preview allowed') })
  try {
    const close = ui.document.querySelector('button[aria-label="Close"]')
    assert.ok(close)
    await React.act(async () => { close.click(); await tick() })
    assert.equal(ui.text(), '')
    await ui.render({ sessionId: 'session-b' })
    assert.equal(ui.button('Save workflow')?.disabled, false)
    await ui.render({ sessionId: 'session-a' })
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('plugin turn tools provide the same action evidence without a desktop projection', async () => {
  const turn = { ...completedTurn(), workflowTools: undefined }
  let tools = [{ root: toolResult('list_bots') }]
  const useTurnTools = key => { assert.equal(key, '1'); return tools }
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn, useTurnTools, useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
  try {
    assert.equal(Boolean(ui.button('Save workflow')), false)
    tools = [{ root: toolResult('run_code', { subCalls: writes() }) }]
    await ui.render({})
    assert.equal(ui.button('Save workflow')?.disabled, false)
    tools = [{ root: toolResult('run_code', { subCalls: [toolResult('write', { isError: true })] }) }]
    await ui.render({})
    assert.equal(Boolean(ui.button('Save workflow')), false)
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('library runs use the chosen conversation and edited named inputs, then cancel that run', async () => {
  const run = { id: 'run-1', workflowId: item.id, sessionId: 'session-b', status: 'running', steps: [{ id: 's1', label: 'Write report', state: 'running' }] }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-b', roster }, (endpoint) => endpoint === 'workflow-list' ? { items: [item] } : endpoint === 'workflow-read' ? { ...item, history: [] } : endpoint === 'workflow-cancel' ? { ...run, status: 'cancelled' } : run)
  try {
    await ui.click('Report')
    await ui.input('Report text', 'new text')
    await ui.click('Run workflow')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-run').payload, { sessionId: 'session-b', id: 'flow-1', revision: 1, inputs: { text: 'new text' } })
    assert.match(ui.text(), /Running/)
    await ui.click('Cancel run')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-cancel').payload, { sessionId: 'session-b', runId: 'run-1' })
    assert.match(ui.text(), /Cancelled/)
  } finally { await ui.close() }
})

test('run history keeps cancelled statuses and newly started runs when another run is selected', async () => {
  const waiting = { id: 'run-old', workflowId: item.id, sessionId: 'session-b', status: 'waiting', steps: [], startedAt: 1 }
  let started = 0
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-b', roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-list') return { items: [item] }
    if (endpoint === 'workflow-read') return { ...item, history: [waiting] }
    if (endpoint === 'workflow-run-status') return waiting
    if (endpoint === 'workflow-cancel') return { ...waiting, id: payload.runId, status: 'cancelled' }
    if (endpoint === 'workflow-run') return { ...waiting, id: `run-new-${++started}`, startedAt: started + 1 }
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  const statuses = () => [...ui.document.querySelectorAll('.bt-workflow-history li > span')].map(node => node.textContent)
  try {
    await ui.click('Report')
    await ui.click('Check run status')
    await ui.click('Cancel run')
    await ui.click('Run workflow')
    assert.deepEqual(statuses(), ['Waiting for input', 'Cancelled'])
    await ui.click('Cancel run')
    await ui.click('Run workflow')
    assert.deepEqual(statuses(), ['Waiting for input', 'Cancelled', 'Cancelled'])
  } finally { await ui.close() }
})

test('refreshing an open workflow loads runs started in chat without requiring another selection', async () => {
  let history = []
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => endpoint === 'workflow-list' ? { items: [item] } : { ...item, history })
  try {
    await ui.click('Report')
    assert.match(ui.text(), /No runs yet/)
    history = [{ id: 'chat-started', sessionId: 'session-a', status: 'done', startedAt: 50, updatedAt: 60 }]
    await ui.click('Refresh')
    await ui.flush()
    assert.doesNotMatch(ui.text(), /No runs yet/)
    assert.equal(ui.document.querySelectorAll('.bt-workflow-history li').length, 1)
    assert.match(ui.document.querySelector('.bt-workflow-history')?.textContent, /Done/)
  } finally { await ui.close() }
})

test('library mutations preserve revision and require delete confirmation before restore', async () => {
  let current = item
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-list') return { items: [current] }
    if (endpoint === 'workflow-read') return { ...current, history: [] }
    current = { ...current, revision: current.revision + 1, title: payload.title ?? current.title, status: endpoint === 'workflow-delete' ? 'deleted' : endpoint === 'workflow-restore' ? 'active' : current.status }
    return current
  })
  try {
    await ui.click('Report')
    await ui.click('Rename')
    await ui.input('Workflow name', 'Renamed')
    await ui.click('Save name')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-rename').payload, { sessionId: 'session-a', id: 'flow-1', revision: 1, title: 'Renamed' })
    await ui.click('Delete workflow')
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-delete').length, 0)
    await ui.click('Confirm delete')
    assert.equal(ui.calls.find(call => call.endpoint === 'workflow-delete').payload.revision, 2)
    await ui.click('Show deleted')
    await ui.click('Renamed')
    await ui.click('Restore workflow')
    assert.equal(ui.calls.find(call => call.endpoint === 'workflow-restore').payload.revision, 3)
    assert.match(ui.text(), /Renamed/)
  } finally { await ui.close() }
})

test('changing the run target clears old workflow details and read-only changes block stale write controls', async () => {
  let finish
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => endpoint === 'workflow-list' ? { items: [item] } : new Promise(resolve => { finish = resolve }))
  try {
    await ui.click('Report')
    const read = ui.calls.find(call => call.endpoint === 'workflow-read')
    await ui.render({ sessionId: 'session-b' })
    assert.equal(read.signal.aborted, true)
    await React.act(async () => { finish({ ...item, history: [] }); await tick() })
    assert.doesNotMatch(ui.text(), /Run workflow|Workflow name/)
    await ui.render({ roster: { ...roster, readOnly: true } })
    assert.equal(ui.calls.filter(call => !['workflow-list', 'workflow-read'].includes(call.endpoint)).length, 0)
  } finally { await ui.close() }
})

test('failed side effects require explicit verification before skip or retry, bound to the saved run target', async () => {
  const run = { id: 'run-failed', workflowId: item.id, sessionId: 'session-a', status: 'needs_verification', steps: [{ id: 's1', label: 'Write report', state: 'failed' }], error: { message: 'The connection closed', canRetry: true }, requiresInput: { type: 'verification', label: 'Check the file' } }
  const updates = []
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange: value => updates.push(value) }, () => ({ ...run, status: 'done' }))
  try {
    assert.equal(ui.button('Skip completed step').disabled, true)
    assert.equal(ui.button('Retry failed step').disabled, true)
    await React.act(async () => { ui.checkbox('I checked whether the step completed').click(); await tick() })
    await ui.input('Response', '{"path":"report.txt"}')
    await ui.click('Skip completed step')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: 'run-failed', response: '{"path":"report.txt"}', action: 'skip', verified: true })
    assert.equal(updates[0].status, 'done')
    await ui.render({ readOnly: true })
    assert.equal(ui.button('Skip completed step').disabled, true)
    assert.equal(ui.button('Retry failed step').disabled, true)
    assert.equal(ui.calls.length, 1)
  } finally { await ui.close() }
})

test('run polling continues when the timestamp is unchanged and stops after completion', async () => {
  const run = { id: 'run-poll', workflowId: item.id, sessionId: 'session-b', status: 'running', steps: [], updatedAt: 100 }
  const updates = []
  let polls = 0
  const ui = await mount('WorkflowRun', { run, onChange: value => updates.push(value), readOnly: false }, () => ({ ...run, status: ++polls < 2 ? 'running' : 'done' }))
  try {
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 2600)) })
    assert.deepEqual(updates.map(value => value.status), ['running', 'done'])
    assert.deepEqual(ui.calls.map(call => call.payload), [{ sessionId: 'session-b', runId: 'run-poll' }, { sessionId: 'session-b', runId: 'run-poll' }])
    await ui.render({ run: updates.at(-1) })
    assert.match(ui.text(), /Done/)
    assert.equal(ui.button('Cancel run'), undefined)
  } finally { await ui.close() }
})

test('a completed run shows the chosen branch and the recorded teammate reply', async () => {
  const run = { id: 'run-detail', sessionId: 'session-a', status: 'done', steps: [
    { id: 'd1', label: 'Decide what to write', state: 'done', chosen: 'Team report' },
    { id: 's1', label: 'Gather reports', state: 'done', depth: 1, caseHeading: 'Team report', detail: { replies: [{ name: 'Reviewer', ok: true, text: 'The report is ready.' }] } },
  ] }
  const ui = await mount('WorkflowRun', { run, readOnly: true }, () => { throw new Error('No request needed') })
  try {
    assert.match(ui.text(), /Selected branch: Team report/)
    assert.match(ui.document.querySelector('summary')?.textContent, /Teammate replies/)
    assert.match(ui.document.querySelector('details')?.textContent, /Reviewer · The report is ready\./)
    await ui.render({ run: { ...run, defaults: [{ name: 'format', value: 'Markdown' }, { name: 'copies', value: 2 }] } })
    assert.match(ui.text(), /Saved defaults used/)
    assert.match(ui.document.querySelector('dl')?.textContent, /formatMarkdowncopies2/)
  } finally { await ui.close() }
})

test('workflow edits retain typed defaults and references while invalid JSON remains editable', async () => {
  let current = item
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-list') return { items: [current] }
    if (endpoint === 'workflow-read') return { ...current, history: [] }
    return current = { ...current, ...payload, revision: 2 }
  })
  try {
    await ui.click('Report')
    await ui.click('Edit workflow')
    await React.act(async () => { ui.checkbox('Edit workflow definition (JSON)').click(); await tick() })
    await ui.input('Workflow definition (JSON)', '{broken')
    await ui.click('Save changes')
    assert.equal(ui.calls.some(call => call.endpoint === 'workflow-edit'), false)
    assert.ok(ui.document.querySelector('[role=alert]'))
    const edited = { ...workflow, args: { count: { default: 2 } }, steps: [{ ...workflow.steps[0], content: { $arg: 'count' } }] }
    await ui.input('Workflow definition (JSON)', JSON.stringify(edited))
    await ui.click('Save changes')
    const call = ui.calls.find(entry => entry.endpoint === 'workflow-edit')
    assert.equal(call.payload.revision, 1)
    assert.equal(call.payload.workflow.args.count.default, 2)
    assert.deepEqual(call.payload.workflow.steps[0].content, { $arg: 'count' })
  } finally { await ui.close() }
})

test('invalid typed defaults block saving instead of silently reusing the previous default', async () => {
  const previewWorkflow = { ...workflow, args: { text: { label: 'Count', default: 3 } } }
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'typed-draft', source, workflow: previewWorkflow }))
  try {
    await ui.click('Save workflow')
    await ui.input('Default value: text', 'not a number')
    await ui.click('Save workflow')
    assert.equal(ui.calls.length, 1)
    assert.ok(ui.document.querySelector('[role=alert]'))
    await ui.input('Default value: text', '5')
    await ui.click('Save workflow')
    assert.equal(ui.calls.at(-1).payload.workflow.args.text.default, 5)
  } finally { await ui.close() }
})

test('advanced JSON rejects unsafe editor shapes and retains conditional and teammate fields', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'shape-draft', source, workflow }))
  try {
    await ui.click('Save workflow')
    const advanced = () => ui.checkbox('Edit workflow definition (JSON)')
    await React.act(async () => { advanced().click(); await tick() })
    for (const value of [null, [], { ...workflow, args: { bad: null } }, { ...workflow, steps: [null] }, { ...workflow, steps: [{ id: 's1', kind: 'delegate', label: 'Ask', tasks: [null] }] }]) {
      await ui.input('Workflow definition (JSON)', JSON.stringify(value))
      await React.act(async () => { advanced().click(); await tick() })
      assert.equal(advanced().checked, true)
      assert.ok(ui.document.querySelector('[role=alert]'))
      await ui.click('Save workflow')
      assert.equal(ui.calls.length, 1)
    }
    const edited = { ...workflow, steps: [{ id: 's1', kind: 'delegate', label: 'Review', tasks: [{ bot: { name: 'Reviewer' }, message: ['Review ', { $arg: 'text' }], doneWhen: 'Checked' }], review: { rounds: 2 }, when: { $step: 'decision', path: 'case', op: 'eq', value: 'go' }, check: { says: 'Review completed' } }] }
    await ui.input('Workflow definition (JSON)', JSON.stringify(edited))
    await React.act(async () => { advanced().click(); await tick() })
    assert.equal(advanced().checked, false)
    assert.match(ui.text(), /Reviewer · Checked/)
    await ui.click('Save workflow')
    assert.deepEqual(ui.calls.at(-1).payload.workflow, edited)
  } finally { await ui.close() }
})

test('shared workflows respect ownership and show the host availability reason', async () => {
  const shared = { ...item, shared: true, editable: false, runnable: false, runnableReason: 'Wait for the current turn to finish before running the workflow.' }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-b', roster }, endpoint => endpoint === 'workflow-list' ? { items: [shared] } : { ...shared, history: [] })
  try {
    await ui.click('Report')
    for (const label of ['Edit workflow', 'Rename', 'Delete workflow', 'Run workflow']) assert.equal(ui.button(label).disabled, true, label)
    assert.match(ui.text(), /Wait for the current turn/)
    assert.match(ui.text(), /Shared with other conversations/)
    assert.equal(ui.calls.length, 2)
  } finally { await ui.close() }
})

test('terminal launch failures never offer step skip or retry controls', async () => {
  const run = { id: 'launch-failed', sessionId: 'session-b', status: 'failed', steps: [], error: { message: 'Target unavailable', canRetry: false } }
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange() {} }, () => { throw new Error('No mutation allowed') })
  try {
    assert.match(ui.text(), /Target unavailable/)
    assert.equal(ui.button('Skip completed step'), undefined)
    assert.equal(ui.button('Retry failed step'), undefined)
    assert.equal(ui.document.querySelector('input[type=checkbox]'), null)
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('waiting teammate runs continue with the public back response and no invented output', async () => {
  const run = { id: 'teammates', sessionId: 'session-a', status: 'waiting', steps: [], requiresInput: { type: 'teammates', label: 'Review replies' } }
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange() {} }, () => ({ ...run, status: 'done' }))
  try {
    assert.equal(ui.document.querySelector('textarea'), null)
    await ui.click('Continue run')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: 'teammates', response: 'back' })
  } finally { await ui.close() }
})

test('manual workflow handoffs show resolved context and saved examples before accepting a response', async () => {
  const run = { id: 'manual-ai', sessionId: 'session-a', status: 'waiting', steps: [], requiresInput: { type: 'ai_step', step: 's2', label: 'Summarize report', prompt: 'Summarize the source material.', input: 'The quarterly report contains 17 completed projects.', example: 'A short report summary.' } }
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange() {} }, () => ({ ...run, status: 'done' }))
  try {
    const context = [...ui.document.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === 'Input context')
    assert.ok(context, 'Resolved input has an accessible disclosure')
    assert.equal(context.open, true)
    assert.equal(context.querySelector('pre').textContent, run.requiresInput.input)
    const example = [...ui.document.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === 'Saved example')
    assert.equal(example.querySelector('pre').textContent, run.requiresInput.example)
    assert.ok(context.compareDocumentPosition(ui.document.querySelector('textarea')) & ui.document.defaultView.Node.DOCUMENT_POSITION_FOLLOWING)
    await ui.input('Response', '17 projects completed.')
    await ui.click('Continue run')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: 'manual-ai', response: '17 projects completed.' })
  } finally { await ui.close() }
})

test('draft details disclose real delegation goals, replies, rounds and retry counts', async () => {
  const definition = { version: 1, summary: 'Review the report', args: {}, steps: [{ id: 's1', kind: 'delegate', label: 'Ask Reviewer', tasks: [{ bot: { name: 'Reviewer' }, message: 'Check the figures', doneWhen: 'All totals match' }], review: { rounds: 2 } }] }
  const views = [{ id: 's1', exact: true, who: [{ name: 'Reviewer', role: 'Finance' }], asked: [{ who: 'Reviewer', text: 'Check the figures' }], back: [{ who: 'Reviewer', text: 'The totals match', ok: true, round: 2 }], rounds: 2, tries: 1, doneWhen: 'All totals match', reviewRounds: 2 }]
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'detail-draft', source, workflow: definition, draft: { steps: views, outcome: 'The report is ready' } }))
  try {
    await ui.click('Save workflow')
    const details = ui.document.querySelector('[data-workflow-step-details="s1"]')
    assert.ok(details, 'The actual draft has a disclosure for the recorded delegation')
    assert.equal(details.open, false)
    assert.match(details.textContent, /Check the figures/)
    assert.match(details.textContent, /The totals match/)
    assert.match(details.textContent, /2 rounds/)
    assert.match(details.textContent, /2 attempts/)
    assert.match(details.textContent, /All totals match/)
    assert.match(ui.text(), /The report is ready/)
  } finally { await ui.close() }
})

test('saving a workflow offers an explicit one-shot undo using the server token', async () => {
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => {
    if (endpoint === 'workflow-preview') return { draftId: 'undo-draft', source, workflow }
    if (endpoint === 'workflow-save') return { ...item, undo: { token: 'server-undo', expiresAt: Date.now() + 60_000 } }
    if (endpoint === 'workflow-undo') return { ...item, status: 'deleted', revision: 2 }
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    await ui.click('Save workflow')
    await ui.click('Save workflow')
    assert.match(ui.text(), /Workflow saved/)
    await ui.click('Undo')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', token: 'server-undo' })
    assert.match(ui.text(), /Change undone/)
    assert.equal(ui.button('Undo'), undefined)
    assert.equal(ui.button('Save workflow')?.disabled, false)
    await ui.render({ sessionId: 'session-b' })
    await ui.render({ sessionId: 'session-a' })
    assert.equal(ui.button('Save workflow')?.disabled, false)
  } finally { await ui.close() }
})

test('library edits keep the server undo in reach after detail refresh and undo the same revision', async () => {
  let current = item
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-list') return { items: [current] }
    if (endpoint === 'workflow-read') return { ...current, history: [] }
    if (endpoint === 'workflow-rename') return current = { ...current, title: payload.title, revision: 2, undo: { token: 'rename-undo' } }
    if (endpoint === 'workflow-undo') return current = { ...item, revision: 3 }
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    await ui.click('Report')
    await ui.click('Rename')
    await ui.input('Workflow name', 'Updated report')
    await ui.click('Save name')
    await ui.click('Undo')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId: 'session-a', token: 'rename-undo' })
    assert.match(ui.text(), /Report/)
    assert.match(ui.text(), /Change undone/)
  } finally { await ui.close() }
})

test('a run fix is previewed before saving and sends only server draft choices', async () => {
  const run = { id: 'fixed-run', workflowId: item.id, revision: 4, sessionId: 'session-a', status: 'done', steps: [], learning: { fix: { step: 's1' } } }
  const ui = await mount('WorkflowLearning', { run, turn: 9, readOnly: false }, endpoint => {
    if (endpoint === 'workflow-fix-preview') return { draftId: 'fix-draft', kind: 'fix', workflow, draft: { steps: [] }, lockedInputs: ['text'] }
    if (endpoint === 'workflow-keep-fix') return { ...item, revision: 5, undo: { token: 'fix-undo' } }
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    assert.equal(ui.calls.length, 0)
    await ui.click('Preview fix')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', id: item.id, revision: 4, runId: run.id, step: 's1' })
    assert.equal(ui.document.querySelector('[aria-label="Input name: text"]').disabled, true)
    assert.equal(ui.checkbox('Edit workflow definition (JSON)'), undefined)
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-keep-fix').length, 0)
    await ui.click('Keep fix')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', id: item.id, revision: 4, runId: run.id, draftId: 'fix-draft', choices: { skip: [], inputs: {} } })
    assert.match(ui.text(), /Workflow updated/)
    assert.ok(ui.button('Undo'))
  } finally { await ui.close() }
})

test('a missing branch offers only the recorded path and rejects stale preview responses after target changes', async () => {
  let finish
  const run = { id: 'branch-run', workflowId: item.id, revision: 4, sessionId: 'session-a', status: 'waiting', steps: [], learning: { path: { decide: 'choose', case: 'receipt' } } }
  const ui = await mount('WorkflowLearning', { run, turn: 9, readOnly: false }, () => new Promise(resolve => { finish = resolve }))
  try {
    assert.equal(ui.button('Preview fix'), undefined)
    await ui.click('Preview new path')
    assert.equal(ui.calls[0].payload.decide, 'choose')
    assert.equal(ui.calls[0].payload.case, 'receipt')
    await ui.render({ run: { ...run, sessionId: 'session-b' } })
    assert.equal(ui.calls[0].signal.aborted, true)
    await React.act(async () => { finish({ draftId: 'old-path', workflow }); await tick() })
    assert.equal(ui.button('Save new path'), undefined)
    await ui.render({ readOnly: true })
    assert.equal(ui.button('Preview new path').disabled, true)
  } finally { await ui.close() }
})

test('chat activity keeps run and edit cards folded, exposes undo, and cancels requests on session changes', async () => {
  const run = { id: 'chat-run', workflowId: item.id, revision: 2, title: 'Report', sessionId: 'session-a', status: 'done', steps: [] }
  let finish
  const ui = await mount('WorkflowActivity', { sessionId: 'session-a', turn: 9, roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-runs') return payload.sessionId === 'session-a' ? { runs: [run], changes: [{ id: 'edit-1', title: 'Report', undo: { token: 'chat-undo' }, at: 1 }] } : new Promise(resolve => { finish = resolve })
    if (endpoint === 'workflow-undo') return item
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    const cards = ui.document.querySelectorAll('[data-workflow-chat-card]')
    assert.equal(cards.length, 2)
    assert.equal([...cards].every(card => !card.open), true)
    assert.match(ui.text(), /Report/)
    await ui.click('Undo')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId: 'session-a', token: 'chat-undo' })
    await ui.render({ sessionId: 'session-b' })
    const pending = ui.calls.at(-1)
    await ui.render({ sessionId: 'session-a' })
    assert.equal(pending.signal.aborted, true)
    await React.act(async () => { finish({ runs: [{ ...run, title: 'Wrong session' }] }); await tick() })
    assert.doesNotMatch(ui.text(), /Wrong session/)
  } finally { await ui.close() }
})

test('the first live turn exposes a folded run by the composer and releases it when the turn closes', async () => {
  let facts = { turns: new Map([[1, { turn: 1, status: 'open' }]]), openTurn: 1 }
  let notify
  const actions = { turnFacts: () => facts, watchTurns: (_id, listener) => { notify = listener; return () => {} } }
  const run = { id: 'first-run', title: 'First task', sessionId: 'session-a', status: 'waiting', steps: [] }
  const ui = await mount('WorkflowActivityDock', { sessionId: 'session-a', actions, useRoster: pick => pick(roster) }, endpoint => {
    assert.equal(endpoint, 'workflow-runs')
    return { runs: [run], changes: [] }
  })
  try {
    const card = ui.document.querySelector('[data-workflow-chat-card=run]')
    assert.ok(card)
    assert.equal(card.open, false)
    assert.match(ui.text(), /First task/)
    facts = { turns: new Map([[1, completedTurn()]]), openTurn: undefined }
    await React.act(async () => { notify(); await tick() })
    assert.equal(ui.text(), '')
    assert.equal(ui.calls[0].signal.aborted, true)
  } finally { await ui.close() }
})

test('turn suggestions follow the workflow switch and disabling aborts an open preview', async () => {
  let finish
  let current = { ...roster, prefs: { workflows: false } }
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(current) }, () => new Promise(resolve => { finish = resolve }))
  try {
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.length, 0)
    current = { ...roster, prefs: { workflows: true } }
    await ui.render({})
    await ui.click('Save workflow')
    current = { ...roster, prefs: { workflows: false } }
    await ui.render({})
    assert.equal(ui.calls[0].signal.aborted, true)
    await React.act(async () => { finish({ draftId: 'disabled-draft', source, workflow }); await tick() })
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.length, 1)
    current = { ...roster, prefs: {} }
    await ui.render({})
    assert.equal(ui.button('Save workflow')?.disabled, false)
  } finally { await ui.close() }
})

test('a directly mounted workflow library makes no requests while switched off', async () => {
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster: { ...roster, prefs: { workflows: false } } }, endpoint => endpoint === 'workflow-list' ? { items: [item] } : { ...item, history: [] })
  try {
    assert.equal(ui.calls.length, 0)
    assert.match(ui.text(), /Workflows are turned off/)
    assert.equal(ui.button('Run workflow'), undefined)
    await ui.render({ roster: { ...roster, prefs: {} } })
    await ui.click('Report')
    assert.equal(ui.button('Run workflow')?.disabled, false)
    await ui.render({ roster: { ...roster, prefs: { workflows: false } } })
    assert.equal(ui.button('Run workflow'), undefined)
    assert.deepEqual(ui.calls.map(call => call.endpoint), ['workflow-list', 'workflow-read'])
    await ui.render({ roster: { ...roster, prefs: { workflows: true } } })
    await ui.click('Report')
    assert.equal(ui.button('Run workflow')?.disabled, false)
  } finally { await ui.close() }
})
