import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import * as React from 'react'
import { indexRoster } from '../src/client/sources.js'
import { workflowActivityRows, workflowToolEvidence } from '../src/client/workflows/activity-model.js'
import { sessionWorkflowScope, watchWorkflowScope } from '../src/client/workflows/scope.js'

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

async function mount(name, props, rpc, timers = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  dom.window.Element.prototype.getAnimations = () => []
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
    AbortController, setTimeout: timers.setTimeout ?? setTimeout, clearTimeout: timers.clearTimeout ?? clearTimeout, console,
    fetch: async (_url, init) => {
      const { endpoint, payload } = JSON.parse(init.body)
      calls.push({ endpoint, payload, signal: init.signal })
      try {
        const value = await rpc(endpoint, payload, init.signal)
        return { ok: true, json: async () => ({ ok: true, value }) }
      }
      catch (error) { return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: error.message } }) } }
    },
  })
  const { createRoot } = require('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root'))
  const render = async next => { props = { ...props, ...next }; await React.act(async () => {
    const view = Array.isArray(name) ? React.createElement(React.Fragment, null, ...name.map((entry, key) => React.createElement(module.exports[entry.name], { ...props, ...entry.props, key }))) : React.createElement(module.exports[name], props)
    root.render(view); await tick()
  }) }
  await render()
  const button = label => [...dom.window.document.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label || node.textContent.trim() === label)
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
  const changed = async sessionId => React.act(async () => {
    const event = new dom.window.Event('momo:workflows-changed')
    event.sessionId = sessionId
    dom.window.dispatchEvent(event)
    await tick()
  })
  return { calls, render, click, input, button, checkbox, changed, document: dom.window.document, text: () => dom.window.document.body.textContent, flush: async () => React.act(async () => { await tick() }), close: async () => {
    await React.act(async () => { root.unmount(); await tick() })
    dom.window.close()
    for (const [key, descriptor] of Object.entries(previous)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
  } }
}

async function mountCapture({ turn, actions, passthroughLocal = false, ...props }, rpc) {
  let facts = { turns: new Map([[turn.turn, turn]]) }
  const listeners = new Set()
  const turnActions = actions ?? {
    turnFacts: () => facts,
    watchTurns: (_sessionId, listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const ui = await mount('WorkflowActivityDock', { ...props, actions: turnActions }, (endpoint, payload, signal) => (
    endpoint === 'workflow-runs' ? { runs: [], changes: [] }
      : endpoint === 'workflow-preview' && payload.localOnly && !passthroughLocal
        ? { draftId: 'local-draft', source: { sessionId: payload.sessionId, turn: payload.turn }, workflow, decisionStatus: 'pending' }
        : rpc(endpoint, payload, signal)
  ))
  return {
    ...ui,
    button(label) {
      return label === 'Review steps' ? ui.document.querySelector('.bt-workflow-capture-pill') ?? undefined : ui.button(label)
    },
    async click(label) {
      if (label !== 'Review steps') return ui.click(label)
      const pill = ui.document.querySelector('.bt-workflow-capture-pill')
      assert.ok(pill, 'Missing workflow capture button')
      assert.equal(pill.disabled, false, 'Workflow capture button disabled')
      await React.act(async () => { pill.click(); await tick() })
    },
    get calls() { return ui.calls.filter(call => call.endpoint !== 'workflow-runs') },
    async render({ turn: nextTurn, ...next } = {}) {
      if (nextTurn) facts = { turns: new Map([[nextTurn.turn, nextTurn]]) }
      await ui.render(next)
      if (nextTurn) await React.act(async () => { for (const listener of listeners) listener(); await tick() })
    },
  }
}

test('a completed turn previews locally before user-requested analysis and saves its full draft', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, (endpoint, payload) => endpoint === 'workflow-preview' ? { draftId: 'draft-1', source, workflow } : { ...item, title: payload.title, workflow: payload.workflow })
  try {
    assert.deepEqual(ui.calls.map(call => call.payload), [{ sessionId: 'session-a', turn: 1, localOnly: true }])
    await ui.click('Review steps')
    assert.deepEqual(ui.calls[1].payload, { sessionId: 'session-a', turn: 1 })
    await ui.input('Workflow name', 'A new report')
    await ui.click('Add to Workflows')
    assert.equal(ui.calls.at(-1).endpoint, 'workflow-save')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', draftId: 'draft-1', title: 'A new report', workflow, shared: false })
    assert.match(ui.text(), /Added to Workflows/)
  } finally { await ui.close() }
})

test('workflow step selection preserves dependencies and identifies manual computer actions', async () => {
  const definition = { ...workflow, steps: [
    ...workflow.steps,
    { id: 's2', kind: 'file', label: 'Copy report', path: 'copy.txt', content: { $step: 's1' } },
    { id: 's3', kind: 'file', label: 'Copy again', path: 'again.txt', content: { $step: 's2' } },
    { id: 's4', kind: 'browser', label: 'Open in person', where: 'yourComputer', action: 'open', url: 'https://example.com/' },
  ] }
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-preview'
    ? { draftId: 'step-draft', source, workflow: definition }
    : item)
  try {
    await ui.click('Review steps')
    const pill = ui.document.querySelector('.bt-workflow-capture-pill')
    assert.match(pill.textContent, /4 steps/)
    const checkbox = name => ui.checkbox(`Include step: ${name}`)
    const toggle = async name => React.act(async () => { checkbox(name).click(); await tick() })
    assert.match(checkbox('Open in person').closest('li').textContent, /Manual step/)
    await toggle('Write report')
    assert.equal(checkbox('Copy report').checked, false)
    assert.equal(checkbox('Copy again').checked, false)
    assert.equal(checkbox('Open in person').checked, true)
    assert.match(pill.textContent, /1 step/)
    await ui.click('Collapse steps')
    assert.equal(pill.getAttribute('aria-expanded'), 'false')
    await ui.click(pill.textContent.trim())
    assert.equal(pill.getAttribute('aria-expanded'), 'true')
    assert.equal(checkbox('Copy again').checked, false)
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-preview').length, 2)
    await toggle('Copy again')
    assert.equal(checkbox('Write report').checked, true)
    assert.equal(checkbox('Copy report').checked, true)
    await toggle('Open in person')
    await ui.click('Add to Workflows')
    assert.deepEqual(ui.calls.at(-1).payload.workflow.steps.map(step => step.id), ['s1', 's2', 's3'])
  } finally { await ui.close() }
})

test('workflow previews explain suggested or unavailable conditions without changing the saved definition', async () => {
  const detected = 'Review the suggested conditions before saving.'
  const unavailable = 'No conditions were suggested. Verify any conditional steps before saving.'
  for (const decisionStatus of ['detected', 'unavailable', 'none', undefined]) {
    const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-preview' ? { draftId: 'condition-draft', source, workflow, decisionStatus } : item)
    try {
      assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', turn: 1, localOnly: true })
      await ui.click('Review steps')
      assert.equal(ui.text().includes(detected), decisionStatus === 'detected')
      assert.equal(ui.text().includes(unavailable), decisionStatus === 'unavailable')
      await ui.click('Add to Workflows')
      assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', draftId: 'condition-draft', title: workflow.summary, workflow, shared: false })
    } finally { await ui.close() }
  }
})

test('switching the preview source aborts its pending request and ignores its late response', async () => {
  const finishes = []
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), passthroughLocal: true, useRoster: pick => pick(roster) }, () => new Promise(resolve => { finishes.push(resolve) }))
  try {
    await ui.click('Review steps')
    await ui.render({ sessionId: 'session-b' })
    assert.equal(ui.calls[0].signal.aborted, true)
    await React.act(async () => { finishes[0]({ draftId: 'old-draft', source, workflow }); await tick() })
    assert.doesNotMatch(ui.text(), /Workflow name|Write report/)
    assert.equal(ui.calls.length, 2)
  } finally { await ui.close() }
})

test('desktop capture facts publish without replacing turn rows and scope changes discard the preview', async () => {
  const turn = { ...completedTurn(), end: { seq: 5 }, workflowTools: undefined }
  let facts = { turns: new Map([[turn.turn, turn]]) }
  let scope = 'workspace-a'
  let notifyTurns, notifyScope
  const finishes = []
  const actions = {
    turnFacts: () => facts,
    watchTurns: (_sessionId, notify) => { notifyTurns = notify; return () => {} },
    workflowScope: () => scope,
    watchWorkflowScope: (_sessionId, notify) => { notifyScope = notify; return () => {} },
  }
  const ui = await mountCapture({ turn, actions, sessionId: 'session-a', passthroughLocal: true, useRoster: pick => pick(roster) }, () => new Promise(resolve => { finishes.push(resolve) }))
  try {
    assert.equal(ui.button('Review steps'), undefined)
    facts = { ...facts, workflowCaptureTurn: turn.turn }
    await React.act(async () => { notifyTurns(); await tick() })
    await ui.click('Review steps')
    const pending = ui.calls[0]
    assert.deepEqual(pending.payload, { sessionId: 'session-a', turn: 1, localOnly: true })
    scope = 'workspace-b'
    await React.act(async () => { notifyScope(); await tick() })
    assert.equal(pending.signal.aborted, true)
    await React.act(async () => { finishes[0]({ draftId: 'old-workspace', source, workflow }); await tick() })
    assert.equal(ui.button('Review steps')?.getAttribute('aria-expanded'), 'false')
    assert.doesNotMatch(ui.text(), /Write report/)
    assert.equal(ui.calls.length, 2)
  } finally { await ui.close() }
})

test('read-only, archived and uncaptured local-agent turns cannot start a workflow preview', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick({ ...roster, readOnly: true }) }, () => { throw new Error('No request allowed') })
  try {
    assert.equal(ui.button('Review steps')?.disabled, true)
    await ui.render({ useRoster: pick => pick(indexRoster({ bots: [{ ...roster.bots[0], model: 'local-codex-cli/default' }] })) })
    assert.equal(Boolean(ui.button('Review steps')), false)
    await ui.render({ useRoster: pick => pick(indexRoster({ bots: [{ ...roster.bots[0], conversations: [{ id: 'a', isMain: true, sessionId: 'session-a', archived: true }] }] })) })
    assert.equal(Boolean(ui.button('Review steps')), false)
    assert.equal(ui.calls.length, 0)
  } finally { await ui.close() }
})

test('workflow capture requires completed action evidence and hides partial or text-only history', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(0), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
  try {
    assert.equal(Boolean(ui.button('Review steps')), false)
    for (const reason of ['error', 'aborted', 'interrupted']) {
      await ui.render({ turn: { ...completedTurn(), end: { data: { reason: { kind: reason } } } } })
      assert.equal(Boolean(ui.button('Review steps')), false, reason)
    }
    for (const turn of [
      { ...completedTurn(), workflowTools: undefined },
      { ...completedTurn(), start: undefined },
      { ...completedTurn(), end: { seq: 5 } },
      { ...completedTurn(), workflowTools: [toolResult('write', { isError: true })] },
    ]) {
      await ui.render({ turn })
      assert.equal(Boolean(ui.button('Review steps')), false)
    }
    for (const turn of [completedTurn(), { ...completedTurn(), data: undefined }, { ...completedTurn(), workflowTools: [toolResult('run_code', { subCalls: writes() })] }]) {
      await ui.render({ turn })
      assert.equal(ui.button('Review steps')?.disabled, false)
    }
    assert.ok(ui.calls.every(call => call.endpoint === 'workflow-preview' && call.payload.localOnly === true))
  } finally { await ui.close() }
})

test('ordinary answers with internal discovery tools do not offer a workflow in Bot or Agent chats', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const ui = await mountCapture({ sessionId, turn: completedTurn(), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
    try {
      for (const name of ['list_bots', 'list_bot_models', 'list_capabilities', 'list_agents', 'tool_search', 'run_code']) {
        const root = toolResult(name)
        for (const workflowTools of [[root], [toolResult('run_code', { subCalls: [root] })]]) {
          await ui.render({ turn: { ...completedTurn(), workflowTools } })
          assert.equal(Boolean(ui.button('Review steps')), false, `${sessionId}: ${name}`)
        }
      }
      await ui.render({ turn: { ...completedTurn(), workflowTools: [toolResult('list_bots'), ...writes()] } })
      assert.equal(ui.button('Review steps')?.disabled, false)
      assert.ok(ui.calls.every(call => call.endpoint === 'workflow-preview' && call.payload.localOnly === true))
    } finally { await ui.close() }
  }
})

test('workflow suggestions skip installation checks and never offer blocked actions, including nested calls', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const ui = await mountCapture({ sessionId, turn: completedTurn(0), useRoster: pick => pick(roster) }, () => null)
    try {
      const status = toolResult('capability_install_status')
      for (const name of ['capability_install', 'mcp__momo__dsbot_request_secret', 'update_bot', 'api_config', 'schedule_create']) {
        const admin = toolResult(name)
        for (const root of [admin, toolResult('run_code', { subCalls: [admin] })]) {
          await ui.render({ turn: { ...completedTurn(), workflowTools: [root, ...writes()] } })
          assert.equal(Boolean(ui.button('Review steps')), false, name)
        }
      }
      await ui.render({ turn: { ...completedTurn(), workflowTools: [status, toolResult('write')] } })
      assert.equal(ui.calls.length, 0)
      await ui.render({ turn: { ...completedTurn(), workflowTools: [status, ...writes()] } })
      assert.ok(ui.button('Review steps'))
      assert.equal(ui.calls.length, 1)
    } finally { await ui.close() }
  }
})

test('a local preview with no eligible actions clears the stale workflow suggestion', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster), passthroughLocal: true }, () => null)
  try {
    assert.equal(ui.calls.length, 1)
    assert.equal(Boolean(ui.button('Review steps')), false)
    assert.equal(Boolean(ui.button('Add to Workflows')), false)
  } finally { await ui.close() }
})

test('save suggestions reuse Skill Burger action folding and worthiness in both modes', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const ui = await mountCapture({ sessionId, turn: completedTurn(), useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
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
        assert.equal(Boolean(ui.button('Review steps')), false)
      }
      for (const workflowTools of [writes(), [toolResult('mcp__docs__get_page'), toolResult('mcp__docs__create_page')], [toolResult('delegate_work', { argsRaw: JSON.stringify({ to: 'Helper', goal: 'Review the report' }) }), toolResult('write')]]) {
        await ui.render({ turn: { ...completedTurn(), workflowTools } })
        assert.equal(ui.button('Review steps')?.disabled, false)
      }
      assert.ok(ui.calls.every(call => call.endpoint === 'workflow-preview' && call.payload.localOnly === true))
    } finally { await ui.close() }
  }
})

test('only the latest completed task offers a suggestion and saved turns survive remounts', async () => {
  let facts = { turns: new Map([[1, completedTurn()]]), openTurn: undefined }
  let notify
  const actions = { turnFacts: () => facts, watchTurns: (_id, listener) => { notify = listener; return () => {} } }
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), actions, useRoster: pick => pick(roster) }, endpoint => endpoint === 'workflow-preview' ? { draftId: 'draft-1', source, workflow } : item)
  try {
    await ui.click('Review steps')
    await ui.click('Add to Workflows')
    await ui.render({ sessionId: 'session-b' })
    await ui.render({ sessionId: 'session-a' })
    assert.match(ui.text(), /Added to Workflows/)
    assert.equal(ui.document.querySelector('.bt-workflow-capture-pill').disabled, false)
    facts = { turns: new Map([[1, completedTurn()], [2, { turn: 2, status: 'open' }]]), openTurn: 2 }
    await React.act(async () => { notify(); await tick() })
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-save').length, 1)
    assert.ok(ui.calls.filter(call => call.endpoint === 'workflow-preview').every(call => call.payload.localOnly || call.payload.sessionId === 'session-a'))
  } finally { await ui.close() }
})

test('plugin turn tools provide the same action evidence without a desktop projection', async () => {
  const turn = { ...completedTurn(), workflowTools: undefined }
  let tools = [{ root: toolResult('list_bots') }]
  const useTurnTools = key => { assert.equal(key, '1'); return tools }
  const ui = await mountCapture({ sessionId: 'session-a', turn, useTurnTools, useRoster: pick => pick(roster) }, () => { throw new Error('No automatic preview allowed') })
  try {
    assert.equal(Boolean(ui.button('Review steps')), false)
    tools = [{ root: toolResult('run_code', { subCalls: writes() }) }]
    await ui.render({})
    assert.equal(ui.button('Review steps')?.disabled, false)
    tools = [{ root: toolResult('run_code', { subCalls: [toolResult('write', { isError: true })] }) }]
    await ui.render({})
    assert.equal(Boolean(ui.button('Review steps')), false)
    assert.ok(ui.calls.every(call => call.endpoint === 'workflow-preview' && call.payload.localOnly === true))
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

test('the desktop workflow card shows the step count and opens named inputs directly from Run', async () => {
  const run = { id: 'run-1', workflowId: item.id, sessionId: 'session-a', status: 'done', steps: [] }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster, renderHeader: () => null }, endpoint => {
    if (endpoint === 'workflow-list') return { items: [item] }
    if (endpoint === 'workflow-read') return { ...item, history: [] }
    if (endpoint === 'workflow-run') return run
    throw new Error(endpoint)
  })
  try {
    const title = ui.button('Report')
    assert.match(title.closest('li').textContent, /1 step/)
    await ui.click('Run')
    assert.equal(title.getAttribute('aria-expanded'), 'true')
    assert.equal(ui.document.activeElement.getAttribute('aria-label'), 'Report text')
    assert.equal(ui.calls.some(call => call.endpoint === 'workflow-run'), false)
    await ui.input('Report text', 'desktop report')
    await ui.click('Run workflow')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-run').payload, {
      sessionId: 'session-a', id: item.id, revision: item.revision, inputs: { text: 'desktop report' },
    })
  } finally { await ui.close() }
})

test('a completed script refreshes a busy library until the owner is idle without manual refresh', async () => {
  const clock = activityClock()
  const task = { id: 'availability-run', sessionId: 'session-a', workflowId: item.id, kind: 'script', status: 'running', steps: [] }
  const definition = { ...item, workflow: { version: 1, kind: 'script', summary: 'Return a value', source: 'return 1;', args: {} } }
  let busy = false
  let started = false
  let status = 'running'
  let reads = 0
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => {
    const available = { ...definition, runnable: !busy, runnableReason: busy ? 'Wait for the current turn to finish before running the workflow.' : undefined, history: started ? [{ ...task, status }] : [] }
    if (endpoint === 'workflow-list') return { items: [available], context: { busy } }
    if (endpoint === 'workflow-read') { reads++; return available }
    if (endpoint === 'workflow-run') { started = true; busy = true; return task }
    if (endpoint === 'workflow-run-status') return { ...task, status }
    throw new Error(endpoint)
  }, clock)
  const advance = async () => React.act(async () => {
    const timers = [...clock.pending]
    clock.pending.clear()
    for (const [, timer] of timers) timer.callback()
    await tick()
    await tick()
  })
  try {
    await ui.click('Report')
    await ui.click('Run workflow')
    status = 'done'
    await advance()
    assert.equal(ui.button('Run workflow').disabled, true)
    assert.match(ui.text(), /Wait for the current turn/)
    assert.ok(clock.pending.size > 0, 'busy Agent availability remains scheduled after the script finishes')
    busy = false
    await advance()
    assert.equal(ui.button('Run workflow').disabled, false)
    assert.doesNotMatch(ui.text(), /Wait for the current turn/)
    assert.equal(clock.pending.size, 0, 'availability polling ends once the Agent is idle')
    const finishedReads = reads
    await advance()
    assert.equal(reads, finishedReads)
  } finally { await ui.close() }
})

test('library availability does not poll unavailable tools or read-only targets', async () => {
  for (const readOnly of [false, true]) {
    const clock = activityClock()
    const blocked = { ...item, runnable: false, runnableReason: readOnly ? 'Wait for the current turn to finish before running the workflow.' : 'This workflow includes a tool unavailable in the selected conversation.', history: [] }
    const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster: { ...roster, readOnly } }, endpoint => endpoint === 'workflow-list' ? { items: [blocked] } : blocked, clock)
    try {
      await ui.click('Report')
      assert.equal(ui.button('Run workflow').disabled, true)
      assert.equal([...clock.pending.values()].filter(timer => timer.ms === 1200).length, 0)
    } finally { await ui.close() }
  }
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
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'typed-draft', source, workflow: previewWorkflow }))
  try {
    await ui.click('Review steps')
    await ui.input('Default value: text', 'not a number')
    await ui.click('Add to Workflows')
    assert.equal(ui.calls.length, 2)
    assert.ok(ui.document.querySelector('[role=alert]'))
    await ui.input('Default value: text', '5')
    await ui.click('Add to Workflows')
    assert.equal(ui.calls.at(-1).payload.workflow.args.text.default, 5)
  } finally { await ui.close() }
})

test('advanced JSON rejects unsafe editor shapes and retains conditional and teammate fields', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'shape-draft', source, workflow }))
  try {
    await ui.click('Review steps')
    const advanced = () => ui.checkbox('Edit workflow definition (JSON)')
    await React.act(async () => { advanced().click(); await tick() })
    for (const value of [null, [], { ...workflow, args: { bad: null } }, { ...workflow, steps: [null] }, { ...workflow, steps: [{ id: 's1', kind: 'delegate', label: 'Ask', tasks: [null] }] }]) {
      await ui.input('Workflow definition (JSON)', JSON.stringify(value))
      await React.act(async () => { advanced().click(); await tick() })
      assert.equal(advanced().checked, true)
      assert.ok(ui.document.querySelector('[role=alert]'))
      assert.equal(ui.button('Add to Workflows').disabled, true)
      assert.equal(ui.calls.length, 2)
    }
    const edited = { ...workflow, steps: [{ id: 's1', kind: 'delegate', label: 'Review', tasks: [{ bot: { name: 'Reviewer' }, message: ['Review ', { $arg: 'text' }], doneWhen: 'Checked' }], review: { rounds: 2 }, when: { $step: 'decision', path: 'case', op: 'eq', value: 'go' }, check: { says: 'Review completed' } }] }
    await ui.input('Workflow definition (JSON)', JSON.stringify(edited))
    await React.act(async () => { advanced().click(); await tick() })
    assert.equal(advanced().checked, false)
    await ui.click('Step details: Review')
    assert.match(ui.text(), /Reviewer · Checked/)
    await ui.click('Add to Workflows')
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
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, () => ({ draftId: 'detail-draft', source, workflow: definition, draft: { steps: views, outcome: 'The report is ready' } }))
  try {
    await ui.click('Review steps')
    const detailsSelector = '[data-workflow-step-details="s1"]'
    const disclosure = ui.button('Step details: Ask Reviewer')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    assert.equal(ui.document.querySelector(detailsSelector), null)
    await ui.click('Step details: Ask Reviewer')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'true')
    const details = ui.document.querySelector(detailsSelector)
    assert.ok(details, 'The disclosure shows the recorded delegation')
    assert.match(details.textContent, /Check the figures/)
    assert.match(details.textContent, /The totals match/)
    assert.match(details.textContent, /2 rounds/)
    assert.match(details.textContent, /2 attempts/)
    assert.match(details.textContent, /All totals match/)
    assert.match(ui.text(), /The report is ready/)
  } finally { await ui.close() }
})

test('saving a workflow offers an explicit one-shot undo using the server token', async () => {
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => {
    if (endpoint === 'workflow-preview') return { draftId: 'undo-draft', source, workflow }
    if (endpoint === 'workflow-save') return { ...item, undo: { token: 'server-undo', expiresAt: Date.now() + 60_000 } }
    if (endpoint === 'workflow-undo') return { ...item, status: 'deleted', revision: 2 }
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    await ui.click('Review steps')
    await ui.click('Add to Workflows')
    assert.match(ui.text(), /Added to Workflows/)
    await ui.click('Undo')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId: 'session-a', token: 'server-undo' })
    assert.match(ui.text(), /Removed from Workflows/)
    assert.equal(ui.button('Undo'), undefined)
    const pill = ui.document.querySelector('.bt-workflow-capture-pill')
    assert.ok(pill)
    assert.equal(pill.disabled, false)
    await ui.render({ sessionId: 'session-b' })
    await ui.render({ sessionId: 'session-a' })
    assert.equal(ui.button('Review steps')?.disabled, false)
  } finally { await ui.close() }
})

test('save and undo results remain with the source when switching conversations mid-request', async () => {
  let completeSave, completeUndo
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => {
    if (endpoint === 'workflow-preview') return { draftId: 'switch-draft', source, workflow }
    if (endpoint === 'workflow-save') return new Promise(resolve => { completeSave = resolve })
    if (endpoint === 'workflow-undo') return new Promise(resolve => { completeUndo = resolve })
    throw new Error(endpoint)
  })
  try {
    await ui.click('Review steps')
    await ui.click('Add to Workflows')
    await ui.render({ sessionId: 'session-b' })
    assert.equal(ui.calls.at(-1).signal.aborted, false)
    await React.act(async () => { completeSave({ ...item, undo: { token: 'switch-undo' } }); await tick() })
    assert.doesNotMatch(ui.text(), /Added to Workflows/)
    await ui.render({ sessionId: 'session-a' })
    assert.match(ui.text(), /Added to Workflows/)
    await ui.click('Undo')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', token: 'switch-undo' })
    await ui.render({ sessionId: 'session-b' })
    assert.equal(ui.calls.at(-1).signal.aborted, false)
    await ui.render({ sessionId: 'session-a' })
    assert.match(ui.text(), /Added to Workflows/)
    await React.act(async () => { completeUndo(item); await tick() })
    assert.equal(ui.document.querySelector('.bt-workflow-capture-pill')?.disabled, false)
    assert.equal(ui.button('Undo'), undefined)
  } finally { await ui.close() }
})

test('local and full preview failures can be retried', async () => {
  for (const failedPhase of ['local', 'full']) {
    let failures = 0
    const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), passthroughLocal: true, useRoster: pick => pick(roster) }, (endpoint, payload) => {
      assert.equal(endpoint, 'workflow-preview')
      const phase = payload.localOnly ? 'local' : 'full'
      if (phase === failedPhase && failures++ === 0) throw new Error('Temporary preview failure')
      return { draftId: phase + '-draft', source, workflow, decisionStatus: phase === 'local' ? 'pending' : 'none' }
    })
    try {
      if (failedPhase === 'local') {
        assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', turn: 1, localOnly: true })
        await ui.click('Review steps')
      } else {
        await ui.click('Review steps')
        assert.match(ui.text(), /Temporary preview failure/)
        await ui.click('Refresh preview')
      }
      assert.equal(ui.calls.at(-1).payload.localOnly, undefined)
      assert.ok(ui.button('Add to Workflows'))
      assert.match(ui.text(), /Write report/)
    } finally { await ui.close() }
  }
})

test('a failed save keeps edits until the user refreshes the preview', async () => {
  let previews = 0
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => {
    if (endpoint === 'workflow-preview') return { draftId: 'full-' + ++previews, source, workflow }
    if (endpoint === 'workflow-save') throw new Error('Draft expired')
    throw new Error(endpoint)
  })
  try {
    await ui.click('Review steps')
    await ui.input('Workflow name', 'My edited report')
    await ui.click('Add to Workflows')
    assert.match(ui.text(), /Draft expired/)
    const name = ui.document.querySelector('input[aria-label="Workflow name"]')
    assert.equal(name.value, 'My edited report')
    await ui.click('Refresh preview')
    assert.equal(previews, 2)
    assert.equal(ui.document.querySelector('input[aria-label="Workflow name"]').value, workflow.summary)
  } finally { await ui.close() }
})

test('a pending save stays blocked after remount and a failed save can be retried', async () => {
  let failSave
  let attempts = 0
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), useRoster: pick => pick(roster) }, endpoint => {
    if (endpoint === 'workflow-preview') return { draftId: 'retry-draft', source, workflow }
    if (endpoint === 'workflow-save' && ++attempts === 1) return new Promise((_resolve, reject) => { failSave = reject })
    if (endpoint === 'workflow-save') return item
    throw new Error(endpoint)
  })
  try {
    await ui.click('Review steps')
    await ui.click('Add to Workflows')
    await ui.render({ sessionId: 'session-b' })
    await ui.render({ sessionId: 'session-a' })
    const pill = ui.document.querySelector('.bt-workflow-capture-pill')
    assert.ok(pill)
    if (!pill.disabled) {
      await React.act(async () => { pill.click(); await tick() })
      const submitters = [...ui.document.querySelectorAll('button[type=submit]')]
      assert.ok(submitters.every(button => button.disabled))
    }
    assert.equal(attempts, 1)
    await React.act(async () => { failSave(new Error('Temporary failure')); await tick() })
    if (pill.getAttribute('aria-expanded') === 'false') await React.act(async () => { pill.click(); await tick() })
    await ui.click('Add to Workflows')
    assert.equal(attempts, 2)
    assert.match(ui.text(), /Added to Workflows/)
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
  const run = { id: 'chat-run', workflowId: item.id, revision: 2, title: 'Report', sessionId: 'session-a', anchorTurn: 9, turn: 9, status: 'done', steps: [] }
  let finish
  const ui = await mount('WorkflowActivity', { sessionId: 'session-a', turn: 9, roster }, (endpoint, payload) => {
    if (endpoint === 'workflow-runs') return payload.sessionId === 'session-a' ? { runs: [run], changes: [{ id: 'edit-1', title: 'Report', undo: { token: 'chat-undo' }, turn: 9, at: 1 }] } : new Promise(resolve => { finish = resolve })
    if (endpoint === 'workflow-undo') return item
    throw new Error(`Unexpected request: ${endpoint}`)
  })
  try {
    const cards = ui.document.querySelectorAll('[data-workflow-chat-card]')
    assert.equal(cards.length, 2)
    assert.equal([...cards].every(card => card.querySelector('button[aria-expanded=false]')), true)
    assert.match(ui.text(), /Report/)
    await ui.click('Workflow updated · Report')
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

test('the first live turn keeps a paused run by the composer until completion returns it to its original turn', async () => {
  let facts = { turns: new Map([[1, { turn: 1, status: 'open' }]]), openTurn: 1 }
  const watchers = new Set()
  const actions = { turnFacts: () => facts, watchTurns: (_id, listener) => { watchers.add(listener); return () => watchers.delete(listener) } }
  let run = { id: 'first-run', title: 'First task', sessionId: 'session-a', anchorTurn: 1, turn: 1, status: 'waiting', steps: [] }
  let hold = false, finish
  const ui = await mount([{ name: 'WorkflowActivityDock' }, { name: 'WorkflowActivity', props: { turn: 1 } }], { sessionId: 'session-a', roster, actions, useRoster: pick => pick(roster) }, endpoint => {
    assert.equal(endpoint, 'workflow-runs')
    return hold ? new Promise(resolve => { finish = resolve }) : { runs: [run], changes: [] }
  })
  try {
    const card = ui.document.querySelector('[data-workflow-chat-card=run]')
    assert.ok(card)
    assert.equal(card.open, false)
    assert.match(ui.text(), /First task/)
    facts = { turns: new Map([[1, completedTurn()]]), openTurn: undefined }
    await React.act(async () => { for (const notify of watchers) notify(); await tick() })
    assert.match(ui.document.querySelector('[data-workflow-placement=dock]').textContent, /First task/)
    assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card=run]').length, 1)
    run = { ...run, status: 'done', turn: 2 }
    await ui.changed('session-a')
    assert.equal(ui.document.querySelector('[data-workflow-placement=dock]'), null)
    assert.match(ui.document.querySelector('[data-workflow-turn="1"]').textContent, /First task/)
    assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card=run]').length, 1)
    hold = true
    await ui.changed('session-a')
    const pending = ui.calls.at(-1)
    await ui.render({ roster: { ...roster, prefs: { workflows: false } }, useRoster: pick => pick({ ...roster, prefs: { workflows: false } }) })
    assert.equal(ui.text(), '')
    assert.equal(pending.signal.aborted, true)
    await React.act(async () => { finish({ runs: [run], changes: [] }); await tick() })
    assert.equal(ui.text(), '')
  } finally { await ui.close() }
})

test('turn suggestions follow the workflow switch and disabling aborts an open preview', async () => {
  let finish
  let current = { ...roster, prefs: { workflows: false } }
  const ui = await mountCapture({ sessionId: 'session-a', turn: completedTurn(), passthroughLocal: true, useRoster: pick => pick(current) }, () => new Promise(resolve => { finish = resolve }))
  try {
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.length, 0)
    current = { ...roster, prefs: { workflows: true } }
    await ui.render({})
    await ui.click('Review steps')
    current = { ...roster, prefs: { workflows: false } }
    await ui.render({})
    assert.equal(ui.calls[0].signal.aborted, true)
    await React.act(async () => { finish({ draftId: 'disabled-draft', source, workflow }); await tick() })
    assert.equal(ui.text(), '')
    assert.equal(ui.calls.length, 1)
    current = { ...roster, prefs: {} }
    await ui.render({})
    assert.equal(ui.button('Review steps')?.disabled, false)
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


test('plain greetings do not inherit completed or cancelled workflow history', async () => {
  const greeting = { ...completedTurn(0), turn: 2 }
  const facts = { turns: new Map([[1, completedTurn()], [2, greeting]]), openTurn: undefined }
  const actions = { turnFacts: () => facts, watchTurns: () => () => {} }
  const runs = ['done', 'done', 'cancelled'].map((status, i) => ({ id: `old-${i}`, title: 'Bot QA files', sessionId: 'session-a', anchorTurn: 1, turn: 1, status, steps: [] }))
  const ui = await mount('WorkflowTurnTail', { sessionId: 'session-a', turn: greeting, actions, useRoster: pick => pick(roster) }, () => ({ runs, changes: [] }))
  try {
    assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card]').length, 0)
    assert.doesNotMatch(ui.text(), /Bot QA files/)
    assert.equal(ui.calls.filter(call => call.endpoint !== 'workflow-runs').length, 0)
  } finally { await ui.close() }
})

test('idle conversations keep paused workflows available in the actual activity dock', async () => {
  const facts = { turns: new Map([[1, completedTurn()]]), openTurn: undefined }
  const actions = { turnFacts: () => facts, watchTurns: () => () => {} }
  const run = { id: 'idle-paused', title: 'Verify task', sessionId: 'session-a', anchorTurn: 1, turn: 1, status: 'needs_verification', steps: [] }
  const ui = await mount('WorkflowActivityDock', { sessionId: 'session-a', actions, useRoster: pick => pick(roster) }, () => ({ runs: [run], changes: [] }))
  try { assert.match(ui.text(), /Verify task/); assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card=run]').length, 1) }
  finally { await ui.close() }
})

test('historical Agent versions do not fetch workflow activity', async () => {
  const revised = indexRoster({ agents: [{ id: 'agent', sessions: ['original'], conversationVersions: {
    original: { executionId: 'current', versions: [{ executionId: 'original' }, { executionId: 'intermediate' }, { executionId: 'current' }] },
  } }] })
  const actions = { turnFacts: () => ({ turns: new Map() }), watchTurns: () => () => {} }
  const ui = await mount([{ name: 'WorkflowActivityDock' }, { name: 'WorkflowTurnTail', props: { turn: completedTurn() } }], {
    sessionId: 'current', actions, useRoster: pick => pick(revised),
  }, () => ({ runs: [], changes: [] }))
  try {
    assert.deepEqual(ui.calls.map(call => [call.endpoint, call.payload.sessionId]), [['workflow-runs', 'current']])
    await ui.render({ sessionId: 'original' })
    await ui.render({ sessionId: 'intermediate' })
    assert.equal(ui.calls.length, 1)
  } finally { await ui.close() }
})

test('multiple workflow tails share one session read and place each terminal run once', async () => {
  const runs = [1, 2].map(turn => ({ id: `run-${turn}`, title: `Task ${turn}`, sessionId: 'session-a', anchorTurn: turn, turn, status: 'done', steps: [] }))
  const ui = await mount([{ name: 'WorkflowActivity', props: { turn: 1 } }, { name: 'WorkflowActivity', props: { turn: 2 } }], { sessionId: 'session-a', roster }, () => ({ runs, changes: [] }))
  try { assert.equal(ui.calls.length, 1); assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card=run]').length, 2) }
  finally { await ui.close() }
})

function activityClock() {
  const pending = new Map()
  let id = 0
  return { pending, setTimeout: (callback, ms) => { pending.set(++id, { callback, ms }); return id }, clearTimeout: id => pending.delete(id) }
}

function factsSource(initial) {
  let facts = initial
  const listeners = new Set()
  return {
    actions: { turnFacts: () => facts, watchTurns: (_sessionId, listener) => { listeners.add(listener); return () => listeners.delete(listener) } },
    set: async value => React.act(async () => { facts = value; for (const listener of listeners) listener(); await tick() }),
  }
}

test('history anchors remain independent of resume turns and unknown history stays out of ordinary replies', () => {
  const snapshot = {
    runs: [{ id: 'resumed', status: 'done', anchorTurn: 1, turn: 9 }, { id: 'legacy', status: 'cancelled', turn: 1 }, { id: 'never-executed', status: 'cancelled', anchorTurn: null, turn: 1 }, { id: 'unknown', status: 'done' }, { id: 'invalid', status: 'done', turn: 0 }, ...Array.from({ length: 40 }, (_, i) => ({ id: `done-${i}`, status: 'done', turn: 8 })), { id: 'waiting', status: 'waiting', anchorTurn: 1, turn: 9 }, { id: 'verify', status: 'needs_verification' }],
    changes: [{ id: 'known-edit', turn: 1 }, { id: 'open-edit', turn: 9 }, { id: 'unknown-edit' }],
  }
  assert.deepEqual(workflowActivityRows(snapshot, { turn: 1 }).runs.map(row => row.id), ['resumed', 'legacy'])
  assert.deepEqual(workflowActivityRows(snapshot, { turn: 9 }).runs, [])
  assert.deepEqual(workflowActivityRows(snapshot, { turn: undefined }).runs, [])
  assert.deepEqual(workflowActivityRows(snapshot, { dock: true }).runs.map(row => row.id), ['waiting', 'verify'])
  assert.deepEqual(workflowActivityRows(snapshot, { dock: true, openTurn: 9 }).changes.map(row => row.id), ['open-edit', 'unknown-edit'])
  assert.deepEqual(workflowActivityRows(snapshot, { turn: 1 }).changes.map(row => row.id), ['known-edit'])
})

test('ordinary greeting starts and closes without polling terminal workflow history or launching tools', async () => {
  for (const sessionId of ['session-a', 'session-b']) {
    const clock = activityClock()
    const evidence = { turn: 1, key: 'workflow-call:result' }
    const source = factsSource({ turns: new Map([[1, completedTurn(0)]]), workflowActivity: evidence })
    const run = { id: 'old-done', title: 'Previous report', sessionId, anchorTurn: 1, turn: 1, status: 'done', steps: [] }
    const ui = await mount([{ name: 'WorkflowActivityDock' }, { name: 'WorkflowActivity', props: { turn: 1 } }, { name: 'WorkflowActivity', props: { turn: 2 } }], { sessionId, roster, useRoster: pick => pick(roster), actions: source.actions }, () => ({ runs: [run], changes: [] }), clock)
    try {
      assert.equal(ui.calls.length, 1)
      await source.set({ turns: new Map([[1, completedTurn(0)], [2, { turn: 2, status: 'open' }]]), openTurn: 2, workflowActivity: evidence })
      await source.set({ turns: new Map([[1, completedTurn(0)], [2, { ...completedTurn(0), turn: 2 }]]), openTurn: undefined, workflowActivity: evidence })
      assert.deepEqual(ui.calls.map(call => call.endpoint), ['workflow-runs'], sessionId)
      assert.equal(clock.pending.size, 0)
      assert.equal(ui.document.querySelectorAll('[data-workflow-chat-card=run]').length, 1)
      assert.equal(ui.document.querySelector('[data-workflow-turn="2"]'), null)
    } finally { await ui.close() }
  }
})

test('workflow tool progress refreshes a shared in-flight read and uses one activity poll until completion', async () => {
  const clock = activityClock()
  const source = factsSource({ turns: new Map([[1, { turn: 1, status: 'open' }]]), openTurn: 1 })
  const run = { id: 'new-running', title: 'New report', sessionId: 'session-a', anchorTurn: 1, turn: 1, status: 'running', steps: [] }
  let finish, reads = 0, current = run
  const ui = await mount([{ name: 'WorkflowActivityDock' }, { name: 'WorkflowActivity', props: { turn: 1 } }], { sessionId: 'session-a', roster, useRoster: pick => pick(roster), actions: source.actions }, endpoint => {
    assert.equal(endpoint, 'workflow-runs')
    if (++reads === 1) return new Promise(resolve => { finish = resolve })
    return { runs: [current], changes: [] }
  }, clock)
  try {
    await source.set({ turns: new Map([[1, { turn: 1, status: 'open' }]]), openTurn: 1, workflowActivity: { turn: 1, key: 'run-call:start' } })
    assert.equal(reads, 1, 'one request remains in flight')
    await React.act(async () => { finish({ runs: [], changes: [] }); await tick() })
    assert.equal(reads, 2, 'tool evidence invalidates the earlier snapshot')
    assert.match(ui.text(), /New report/)
    assert.deepEqual([...clock.pending.values()].map(row => row.ms), [1800], 'folded runs do not start individual 1200 ms polls')
    current = { ...run, status: 'done' }
    await source.set({ turns: new Map([[1, completedTurn(0)]]), workflowActivity: { turn: 1, key: 'run-call:result' } })
    assert.equal(reads, 3)
    assert.equal(clock.pending.size, 0)
    assert.equal(ui.document.querySelector('[data-workflow-placement=dock]'), null)
    assert.match(ui.document.querySelector('[data-workflow-turn="1"]').textContent, /New report/)
  } finally { await ui.close() }
})

test('plugin tool evidence tracks native and nested workflow writes but ignores discovery and argument streaming', () => {
  assert.equal(workflowToolEvidence([toolResult('list_workflows'), toolResult('read_workflow'), toolResult('tool_search')], 1), undefined)
  assert.equal(workflowToolEvidence([toolResult('run_workflow')], -1), undefined)
  const running = { kind: 'tool-call', phase: 'running', name: 'run_code', subCalls: [{ id: 'nested', kind: 'tool-call', phase: 'running', name: 'workflow_edit', argsRaw: '{' }] }
  const initial = workflowToolEvidence([running], 2)
  running.subCalls[0].argsRaw = '{"more":"streaming"}'
  assert.deepEqual(workflowToolEvidence([running], 2), initial)
  running.subCalls[0] = { ...running.subCalls[0], kind: 'tool-result', phase: 'result' }
  assert.notEqual(workflowToolEvidence([running], 2).key, initial.key)
  assert.ok(workflowToolEvidence([toolResult('run_workflow', { callId: 'native' })], 2))
})

test('accepted cancellation survives a late status response or error without resurrecting the run', async () => {
  for (const failed of [false, true]) {
    const clock = activityClock()
    const running = { id: 'cancel-race', title: 'Cancel race', sessionId: 'session-a', anchorTurn: 1, turn: 1, status: 'running', steps: [] }
    const cancelled = { ...running, status: 'cancelled' }
    let finish, reject, settle, reads = 0
    const ui = await mount([{ name: 'WorkflowActivity', props: { dock: true } }, { name: 'WorkflowActivity', props: { turn: 1 } }], { sessionId: 'session-a', roster }, endpoint => {
      if (endpoint === 'workflow-cancel') return cancelled
      assert.equal(endpoint, 'workflow-runs')
      reads++
      if (reads === 1) return { runs: [running], changes: [] }
      if (reads === 2) return new Promise((resolve, fail) => { finish = resolve; reject = fail })
      return new Promise(resolve => { settle = resolve })
    }, clock)
    try {
      await ui.changed('session-a')
      await ui.click('Cancel run')
      assert.equal(ui.document.querySelector('[data-workflow-placement=dock]'), null)
      await React.act(async () => { if (failed) reject(new Error('Stale failure')); else finish({ runs: [running], changes: [] }); await tick() })
      assert.equal(reads, 3)
      assert.doesNotMatch(ui.text(), /Stale failure/)
      assert.equal(ui.document.querySelector('[data-workflow-placement=dock]'), null)
      assert.match(ui.document.querySelector('[data-workflow-turn="1"]').textContent, /Cancelled/)
      await React.act(async () => { settle({ runs: [cancelled], changes: [] }); await tick() })
      assert.equal(clock.pending.size, 0)
    } finally { await ui.close() }
  }
})

test('failed refresh clears stale history, reports once in the dock and can retry pending tasks', async () => {
  const clock = activityClock()
  const done = { id: 'was-done', title: 'Old record', sessionId: 'session-a', anchorTurn: 1, turn: 1, status: 'done', steps: [] }
  const pending = { ...done, id: 'paused', title: 'Pending review', status: 'needs_verification' }
  let reads = 0
  const ui = await mount([{ name: 'WorkflowActivity', props: { dock: true } }, { name: 'WorkflowActivity', props: { turn: 1 } }, { name: 'WorkflowActivity', props: { turn: 2 } }], { sessionId: 'session-a', roster }, () => {
    if (++reads === 2) throw new Error('Scope temporarily unavailable')
    return { runs: reads === 1 ? [done] : [pending], changes: [] }
  }, clock)
  try {
    assert.match(ui.text(), /Old record/)
    await ui.changed('session-a')
    assert.doesNotMatch(ui.text(), /Old record/)
    assert.equal(ui.document.querySelectorAll('[role=alert]').length, 1)
    assert.equal(ui.document.querySelector('[data-workflow-placement=turn]'), null)
    assert.equal(clock.pending.size, 0)
    await ui.click('Retry')
    assert.match(ui.document.querySelector('[data-workflow-placement=dock]').textContent, /Pending review/)
    assert.equal(ui.document.querySelectorAll('[role=alert]').length, 0)
    assert.equal(reads, 3)
  } finally { await ui.close() }
})

test('unknown edit feedback retains Undo in the dock without attaching to the latest greeting', async () => {
  let undone = false
  const ui = await mount([{ name: 'WorkflowActivity', props: { dock: true } }, { name: 'WorkflowActivity', props: { turn: 9 } }], { sessionId: 'session-a', roster }, endpoint => {
    if (endpoint === 'workflow-undo') { undone = true; return item }
    return { runs: [{ id: 'unknown', title: 'Unknown old run', status: 'done' }], changes: undone ? [] : [{ id: item.id, title: 'Unknown edit', undo: { token: 'unanchored-undo' } }] }
  })
  try {
    assert.match(ui.document.querySelector('[data-workflow-placement=dock]').textContent, /Unknown edit/)
    assert.equal(ui.document.querySelector('[data-workflow-placement=turn]'), null)
    assert.doesNotMatch(ui.text(), /Unknown old run/)
    await ui.click('Workflow updated · Unknown edit')
    await ui.click('Undo')
    assert.equal(undone, true)
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-runs').length, 2)
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-undo').payload, { sessionId: 'session-a', token: 'unanchored-undo' })
  } finally { await ui.close() }
})

test('public plugin scope signals follow projected directories and ignore unrelated metadata changes', () => {
  const listeners = new Set(), workspaceListeners = new Set()
  let workspaceId = 'project-a'
  let list = { byId: { 'session-b': { cwd: '/old', projectionValues: { workingDirectory: '/projected' } } } }
  const read = sessionId => sessionWorkflowScope(list, sessionId, workspaceId)
  let changes = 0
  const off = watchWorkflowScope(read, [{ subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) } }, { subscribe: listener => { workspaceListeners.add(listener); return () => workspaceListeners.delete(listener) } }], 'session-b', () => { changes++ })
  const notify = () => { for (const listener of listeners) listener() }
  assert.deepEqual(JSON.parse(read('session-b')), ['project-a', '/projected'])
  list = { ...list, byId: { ...list.byId, other: { cwd: '/another' }, 'session-b': { ...list.byId['session-b'], title: 'Renamed' } } }
  notify(); assert.equal(changes, 0)
  list = { ...list, projectionsBySession: { 'session-b': { values: { workingDirectory: '/new' } } } }
  notify(); assert.equal(changes, 1)
  workspaceId = 'project-b'
  for (const listener of workspaceListeners) listener()
  assert.equal(changes, 2)
  off(); assert.equal(listeners.size, 0); assert.equal(workspaceListeners.size, 0)
})

test('changing the current workspace scope aborts and discards prior session activity', async () => {
  let scope = '["project-a","/a"]'
  const listeners = new Set()
  const actions = { workflowScope: () => scope, watchWorkflowScope: (_id, listener) => { listeners.add(listener); return () => listeners.delete(listener) } }
  let finish, reads = 0
  const ui = await mount([{ name: 'WorkflowActivity', props: { dock: true } }, { name: 'WorkflowActivity', props: { turn: 1 } }], { sessionId: 'session-b', roster, actions }, () => {
    if (++reads === 1) return new Promise(resolve => { finish = resolve })
    return { runs: [{ id: 'current', title: 'Current workspace task', sessionId: 'session-b', status: 'needs_verification' }], changes: [] }
  })
  try {
    const old = ui.calls[0]
    await React.act(async () => { scope = '["project-b","/b"]'; for (const listener of listeners) listener(); await tick() })
    assert.equal(old.signal.aborted, true)
    assert.equal(reads, 2, 'the tails and dock still share the new scope read')
    await React.act(async () => { finish({ runs: [{ id: 'old', title: 'Private old workspace', sessionId: 'session-b', status: 'needs_verification' }], changes: [] }); await tick() })
    assert.match(ui.text(), /Current workspace task/)
    assert.doesNotMatch(ui.text(), /Private old workspace/)
  } finally { await ui.close() }
  assert.equal(listeners.size, 0)
})

const script = { version: 1, kind: 'script', summary: 'Read a report', source: 'return args.name;', args: { name: { label: 'File name', default: 'report.txt' } } }
const scriptDraft = { draftId: 'script-draft', digest: 'approved-content', title: 'Report reader', workflow: script, source, missingCapabilities: ['file_read'] }
const scriptItem = { ...item, title: scriptDraft.title, workflow: script }

test('an explicit skill-center workflow choice opens the existing script editor', async () => {
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster, initialCreate: true }, () => ({ items: [] }))
  try {
    assert.ok(ui.document.querySelector('textarea[aria-label="Script source"]'))
    assert.equal(ui.button('Preview workflow').disabled, true)
    await ui.click('Cancel')
    assert.equal(ui.document.querySelector('textarea[aria-label="Script source"]'), null)
    assert.equal(ui.button('Create script workflow').disabled, false)
    assert.deepEqual(ui.calls.map(call => call.endpoint), ['workflow-list'])
  } finally { await ui.close() }
})

test('an empty library previews the full script and parsed inputs before confirming its digest', async () => {
  let saved = false
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => {
    if (endpoint === 'workflow-list') return { items: saved ? [scriptItem] : [] }
    if (endpoint === 'workflow-script-preview') return scriptDraft
    if (endpoint === 'workflow-script-save') { saved = true; return scriptItem }
    if (endpoint === 'workflow-read') return scriptItem
    throw new Error(endpoint)
  })
  try {
    await ui.click('Create script workflow')
    await ui.input('Workflow name', scriptItem.title)
    await ui.input('Summary', script.summary)
    await ui.input('Script source', script.source)
    await ui.input('Input definitions (JSON)', '[]')
    await ui.click('Preview workflow')
    assert.equal(ui.calls.length, 1)
    await ui.input('Input definitions (JSON)', JSON.stringify(script.args))
    await ui.click('Preview workflow')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', title: scriptItem.title, source: script.source, summary: script.summary, args: script.args })
    assert.match(ui.text(), /return args.name;/)
    assert.match(ui.text(), /report.txt/)
    assert.match(ui.text(), /file_read/)
    await ui.click('Edit draft')
    assert.equal(ui.button('Confirm and save'), undefined)
    await ui.click('Preview workflow')
    await ui.click('Confirm and save')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-script-save').payload, { sessionId: 'session-a', draftId: scriptDraft.draftId, title: scriptItem.title, digest: scriptDraft.digest })
    assert.equal(ui.button('Run workflow').disabled, false)
  } finally { await ui.close() }
})

test('model proposals use the same confirmation in the dock and refresh only through existing activity reads', async () => {
  const ui = await mount([{ name: 'WorkflowActivity', props: { dock: true } }, { name: 'WorkflowActivity', props: { turn: 1 } }], { sessionId: 'session-a', roster }, endpoint => endpoint === 'workflow-runs' ? { drafts: [scriptDraft] } : scriptItem)
  try {
    assert.deepEqual(ui.calls.map(call => call.endpoint), ['workflow-runs'])
    assert.equal(ui.document.querySelectorAll('[data-workflow-draft]').length, 1)
    assert.match(ui.text(), /return args.name;/)
    await ui.click('Confirm and save')
    assert.equal(ui.calls.filter(call => call.endpoint === 'workflow-script-save').length, 1)
    assert.ok(workflowToolEvidence([toolResult('propose_workflow')], 1))
  } finally { await ui.close() }
})

test('script revision previews preserve the old run and wait for cancellation cleanup before a fresh run', async () => {
  let current = scriptItem
  let old = { id: 'old-run', sessionId: 'session-a', workflowId: item.id, kind: 'script', revision: 1, status: 'waiting', title: 'Old report', steps: [{ id: 'call1', label: 'Read report', state: 'done' }] }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => {
    if (endpoint === 'workflow-list') return { items: [current] }
    if (endpoint === 'workflow-read') return { ...current, history: [old] }
    if (endpoint === 'workflow-script-edit-preview') return { ...scriptDraft, workflow: { ...script, source: 'return 2;' } }
    if (endpoint === 'workflow-script-save') { current = { ...current, revision: 2, workflow: { ...script, source: 'return 2;' } }; return current }
    if (endpoint === 'workflow-cancel') { old = { ...old, status: 'cancelled', cleanupPending: true }; return old }
    if (endpoint === 'workflow-run-status') return old
    throw new Error(endpoint)
  })
  try {
    await ui.click(scriptItem.title)
    assert.equal(ui.button('Run workflow').disabled, true)
    assert.match(ui.text(), /Old report/)
    await ui.click('Edit workflow')
    await ui.input('Script source', 'return 2;')
    await ui.click('Preview workflow')
    assert.equal(ui.calls.at(-1).payload.revision, 1)
    await ui.click('Confirm and save')
    assert.equal(ui.button('Run workflow').disabled, true)
    await ui.click('Cancel run')
    assert.equal(ui.button('Run workflow').disabled, true)
    old = { ...old, cleanupPending: false, updatedAt: 20 }
    await ui.click('Check run status')
    assert.equal(ui.button('Run workflow').disabled, false)
  } finally { await ui.close() }
})

test('repair reads the failing script revision and previews a fresh draft bound to that run', async () => {
  const run = { id: 'failed-script', workflowId: scriptItem.id, sessionId: 'session-a', revision: 1, kind: 'script', status: 'failed', steps: [{ id: 'slot-1', label: 'Inspect report', state: 'done', output: { lines: 17 } }], error: { message: 'Missing file' }, learning: { fix: {} } }
  let revision = 2
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange: () => {} }, endpoint => {
    if (endpoint === 'workflow-read') return { ...scriptItem, revision }
    if (endpoint === 'workflow-script-edit-preview') return scriptDraft
    throw new Error(endpoint)
  })
  try {
    assert.match(ui.text(), /"lines": 17/)
    assert.equal(ui.button('Preview fix'), undefined)
    await ui.click('Edit failed script')
    assert.match(ui.text(), /A newer revision is already saved/)
    assert.equal(ui.button('Preview workflow'), undefined)
    revision = 1
    await ui.click('Edit failed script')
    await ui.input('Script source', 'return 17;')
    await ui.click('Preview workflow')
    assert.equal(ui.calls.at(-1).payload.runId, run.id)
    assert.equal(ui.calls.at(-1).payload.revision, run.revision)
    assert.match(ui.text(), /Missing file/)
  } finally { await ui.close() }
})

test('changing the library workspace aborts script preview and drops its editable source', async () => {
  let scope = 'workspace-a', finish
  const listeners = new Set()
  const actions = { workflowScope: () => scope, watchWorkflowScope: (_id, listener) => { listeners.add(listener); return () => listeners.delete(listener) } }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster, actions }, endpoint => endpoint === 'workflow-list' ? { items: [] } : new Promise(resolve => { finish = resolve }))
  try {
    await ui.click('Create script workflow')
    await ui.input('Workflow name', 'Old scope')
    await ui.input('Summary', script.summary)
    await ui.input('Script source', script.source)
    await ui.click('Preview workflow')
    const pending = ui.calls.at(-1)
    scope = 'workspace-b'
    await React.act(async () => { for (const listener of listeners) listener(); await tick() })
    assert.equal(pending.signal.aborted, true)
    await React.act(async () => { finish(scriptDraft); await tick() })
    assert.equal(ui.button('Confirm and save'), undefined)
    assert.equal(ui.button('Preview workflow'), undefined)
  } finally { await ui.close() }
})

test('only listed imports can request a scoped preview and its confirmation selects the new local copy', async () => {
  let saved = false
  const imported = { id: 'old-id', manifestId: 'import-record', title: 'Imported reader', summary: 'Read imported reports' }
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => {
    if (endpoint === 'workflow-list') return { items: saved ? [scriptItem] : [], imports: [imported] }
    if (endpoint === 'workflow-import-preview') return scriptDraft
    if (endpoint === 'workflow-script-save') { saved = true; return scriptItem }
    if (endpoint === 'workflow-read') return scriptItem
    throw new Error(endpoint)
  })
  try {
    assert.equal(ui.calls.length, 1)
    await ui.click('Imported workflows')
    assert.equal(ui.button('Review').getAttribute('aria-label'), 'Review Imported reader')
    await ui.click('Review')
    assert.deepEqual(ui.calls.at(-1).payload, { sessionId: 'session-a', manifestId: imported.manifestId, id: imported.id })
    assert.match(ui.text(), /return args.name;/)
    assert.equal(ui.calls.some(call => call.endpoint === 'workflow-read'), false)
    await ui.click('Confirm and save')
    assert.deepEqual(ui.calls.find(call => call.endpoint === 'workflow-script-save').payload, { sessionId: 'session-a', draftId: scriptDraft.draftId, digest: scriptDraft.digest, title: scriptItem.title })
    assert.equal(ui.button('Run workflow').disabled, false)
  } finally { await ui.close() }
})

test('refreshing recent history retains older script runs that still need to finish', async () => {
  const old = { id: 'older', sessionId: 'session-a', status: 'waiting', revision: 1, title: 'Unfinished report', kind: 'script', updatedAt: 1, steps: [] }
  const history = Array.from({ length: 24 }, (_, index) => ({ ...old, id: `newer-${index}`, title: 'Completed run', status: 'done', updatedAt: index + 10 }))
  const ui = await mount('WorkflowLibrary', { sessionId: 'session-a', roster }, endpoint => endpoint === 'workflow-list' ? { items: [scriptItem] } : { ...scriptItem, history: [...history, old] })
  try {
    await ui.click(scriptItem.title)
    await ui.click('Refresh')
    assert.match(ui.text(), /Unfinished report/)
    assert.equal(ui.button('Run workflow').disabled, true)
  } finally { await ui.close() }
})

test('cancelled scripts require explicit stopped-task confirmation before clearing pending cleanup', async () => {
  const run = { id: 'cancelled-script', sessionId: 'session-a', kind: 'script', status: 'cancelled', cleanupPending: true, steps: [] }
  const updates = []
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange: value => updates.push(value) }, () => ({ ...run, cleanupPending: false }), activityClock())
  try {
    assert.equal(ui.button('Confirm stopped')?.disabled, true)
    assert.equal(ui.button('Cancel run'), undefined)
    await React.act(async () => { ui.checkbox('I verified that the tasks have stopped').click(); await tick() })
    await ui.click('Confirm stopped')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: run.id, verified: true })
    assert.equal(updates[0].cleanupPending, false)
    await ui.render({ run: updates[0] })
    assert.equal(ui.button('Confirm stopped'), undefined)
  } finally { await ui.close() }
})

test('a completed script can stop its remaining background tasks while retaining its output', async () => {
  const run = { id: 'completed-with-job', sessionId: 'session-a', kind: 'script', status: 'done', cleanupPending: true, steps: [], output: 'file won' }
  const updates = []
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange: value => updates.push(value) }, () => ({ ...run, cleanupPending: false }), activityClock())
  try {
    assert.equal(ui.button('Stop remaining tasks').disabled, false)
    await ui.click('Stop remaining tasks')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: run.id })
    assert.equal(updates[0].status, 'done')
    assert.equal(updates[0].output, 'file won')
  } finally { await ui.close() }
})

test('script recovery needs an actual verified result before it can skip dispatch', async () => {
  const run = { id: 'verify-script', sessionId: 'session-a', kind: 'script', status: 'needs_verification', steps: [], requiresInput: { type: 'verification', step: 'save#1' }, error: { canRetry: true } }
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange() {} }, () => ({ ...run, status: 'done' }))
  try {
    assert.equal(Boolean(ui.button('Skip completed step')), false)
    assert.equal(ui.button('Use verified result')?.disabled, true)
    await React.act(async () => { ui.checkbox('I checked whether the step completed').click(); await tick() })
    assert.equal(ui.button('Use verified result').disabled, true)
    assert.equal(ui.button('Retry failed step').disabled, false)
    await ui.input('Response', '   ')
    assert.equal(ui.button('Use verified result').disabled, true)
    await ui.input('Response', '{"path":"saved.txt"}')
    await ui.click('Use verified result')
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: run.id, response: '{"path":"saved.txt"}', action: 'skip', verified: true })
  } finally { await ui.close() }
})

test('local task waits poll their result without asking for a model response', async () => {
  const run = { id: 'job-script', sessionId: 'session-b', kind: 'script', status: 'waiting', steps: [], requiresInput: { type: 'job', label: 'Build report', prompt: 'Waiting for the local task.' } }
  const clock = activityClock()
  const updates = []
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange: value => updates.push(value) }, () => ({ ...run, status: 'done' }), clock)
  try {
    assert.equal(Boolean(ui.document.querySelector('textarea')), false)
    assert.equal(Boolean(ui.button('Continue run')), false)
    assert.equal(ui.button('Cancel run').disabled, false)
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [1200])
    await React.act(async () => {
      const [id, timer] = [...clock.pending][0]
      clock.pending.delete(id)
      timer.callback()
      await tick()
    })
    assert.equal(ui.calls[0].endpoint, 'workflow-run-status')
    assert.equal(updates[0].status, 'done')
    assert.equal(clock.pending.size, 0)
  } finally { await ui.close() }
})

test('script execution details load full saved events on demand and paginate in read-only views', async () => {
  const run = { id: 'history-script', sessionId: 'session-a', kind: 'script', status: 'done', totalSteps: 300, steps: [{ id: '299', label: 'Recent result', state: 'done' }, { id: '300', label: 'Final result', state: 'done' }] }
  const first = { sequence: 1, event: 'intent', slot: 'write#1', kind: 'step.file', input: { path: 'old.txt', content: '<img src=x onerror=alert(1)>' } }
  const second = { sequence: 2, event: 'result', slot: 'write#1', value: 'x'.repeat(1400), ok: true }
  const ui = await mount('WorkflowRun', { run, readOnly: true, onChange() {} }, (_endpoint, payload) => payload.cursor === 1 ? { events: [second] } : { events: [first], nextCursor: 1 })
  try {
    assert.equal(ui.calls.length, 0)
    assert.match(ui.text(), /Showing 2 of 300 recorded actions/)
    const details = [...ui.document.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === 'Execution details')
    assert.ok(details)
    await React.act(async () => { details.open = true; details.dispatchEvent(new ui.document.defaultView.Event('toggle')); await tick() })
    assert.deepEqual(ui.calls[0].payload, { sessionId: 'session-a', runId: run.id, limit: 40 })
    assert.match(ui.text(), /old\.txt/)
    assert.equal(ui.document.querySelector('img'), null)
    await ui.click('Load more events')
    assert.deepEqual(ui.calls[1].payload, { sessionId: 'session-a', runId: run.id, cursor: 1, limit: 40 })
    assert.equal(details.querySelectorAll('pre').length, 2)
    assert.ok(details.textContent.includes(second.value))
    assert.equal(ui.button('Load more events'), undefined)
  } finally { await ui.close() }
})

test('execution details can retry a deferred journal read and discard an old run response', async () => {
  const run = { id: 'deferred-script', sessionId: 'session-a', kind: 'script', status: 'running', steps: [] }
  let finish
  let reads = 0
  const ui = await mount('WorkflowRun', { run, readOnly: false, onChange() {} }, () => ++reads === 1 ? { events: [], deferred: true } : new Promise(resolve => { finish = resolve }), activityClock())
  try {
    const details = [...ui.document.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === 'Execution details')
    assert.ok(details)
    await React.act(async () => { details.open = true; details.dispatchEvent(new ui.document.defaultView.Event('toggle')); await tick() })
    assert.match(ui.text(), /Execution details will be available when the current action settles/)
    await ui.click('Refresh execution details')
    const pending = ui.calls.at(-1)
    await ui.render({ run: { ...run, id: 'another-script', status: 'done' } })
    assert.equal(pending.signal.aborted, true)
    await React.act(async () => { finish({ events: [{ sequence: 1, event: 'result', value: 'Old private result' }] }); await tick() })
    assert.doesNotMatch(ui.text(), /Old private result/)
  } finally { await ui.close() }
})
