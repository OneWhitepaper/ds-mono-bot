import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowLifecycle } from '../src/host/workflows/lifecycle.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const original = { version: 1, summary: 'Prepare and convert a report', args: {}, steps: [
  { id: 'fetch', kind: 'file', label: 'Fetch report', path: 'source.json', content: '{}' },
  { id: 'convert', kind: 'shell', label: 'Convert report', run: 'convert source.json > report.csv' },
  { id: 'archive', kind: 'file', label: 'Archive report', path: 'archive.txt', content: { $step: 'convert' } },
] }

async function fixture(t, workflow = original) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-learning-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let at = 2_000
  let readOnly
  const rt = { home, readOnly: () => readOnly, botOf: id => ({ id, name: id }), redactSecrets: text => text.replaceAll('fixture-sensitive-value', '[hidden]') }
  const context = { sessionId: 'conversation', ownerKey: 'bot:owner', scopeKey: 'scope:folder', logicalAddress: 'owner/conversation', cwd: home, private: false, botId: 'owner', captureSupported: true }
  const store = createWorkflowStore(home, rt.readOnly)
  const item = { version: 1, id: randomUUID(), revision: 1, workflow: structuredClone(workflow), title: 'Prepare report', source: { ...context, turn: 1 }, status: 'active', shared: false, createdAt: 500, updatedAt: 500 }
  store.write('items', item, { create: true })
  const run = { version: 1, id: randomUUID(), workflowId: item.id, revision: 1, workflow: structuredClone(workflow), sha256: hash(workflow), title: item.title, sessionId: context.sessionId, ownerKey: context.ownerKey, scopeKey: context.scopeKey, status: 'needs_verification', startedAt: 1_000, updatedAt: 2_000, state: { args: {}, results: { fetch: { state: 'done' }, convert: { state: 'failed' } }, waiting: { type: 'failed', step: 'convert' } }, error: { step: 'convert' } }
  const captured = { sessionId: context.sessionId, ownerKey: context.ownerKey, logicalAddress: context.logicalAddress, scopeKey: context.scopeKey, cwd: home, turn: 4, firstSeq: 20, lastSeq: 25, startedAt: 3_000, finishedAt: 3_500, messages: [
    { id: 'ask', role: 'user', kind: 'text', text: 'Fix the report conversion by writing setup.txt and config.txt' },
    { id: 'one', role: 'bot', kind: 'activity', tool: { name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: 'setup.txt', content: 'prepare conversion' }), itemId: 'one', ok: true, output: 'Wrote setup.txt' } },
    { id: 'two', role: 'bot', kind: 'activity', tool: { name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: 'config.txt', content: 'configuration' }), itemId: 'two', ok: true, output: 'Wrote config.txt' } },
    { id: 'answer', role: 'bot', kind: 'text', text: 'The conversion setup is ready.' },
  ] }
  const lifecycle = createWorkflowLifecycle(rt, { store, now: () => at, getContext: async id => { assert.equal(id, context.sessionId); return { ...context } }, capture: async (_context, opts) => { assert.equal(opts.turn, 4); return structuredClone(captured) }, assertWrite: () => { if (readOnly) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' }) }, assertEnabled: () => {}, canRead: (entry, active) => entry?.source.ownerKey === active?.ownerKey, itemView: entry => ({ ...entry }) })
  lifecycle.noteRun(run)
  store.write('runs', run, { create: true })
  t.after(() => lifecycle.dispose())
  const body = extra => ({ sessionId: context.sessionId, id: item.id, revision: item.revision, runId: run.id, ...extra })
  const api = (action, extra) => lifecycle.endpoint(action, body(extra))
  return { rt, store, item, run, captured, context, lifecycle, api, body, setNow: value => { at = value }, setReadOnly: value => { readOnly = value } }
}

test('keeps captured corrective actions before the failed step and safely undoes the exact write', async t => {
  const f = await fixture(t)
  const preview = await f.api('fix-preview', { turn: 4, step: 'convert' })
  assert.equal(preview.kind, 'fix')
  assert.equal(preview.draft.steps.length, 2)
  assert.equal(preview.draft.outcome, 'The conversion setup is ready.')
  assert.deepEqual(f.store.read('items', f.item.id).workflow, original)
  const saved = await f.api('keep-fix', { draftId: preview.draftId })
  assert.equal(saved.revision, 2)
  assert.deepEqual(saved.workflow.steps.map(step => step.id), ['fetch', 'convert_fix1', 'convert_fix2', 'convert', 'archive'])
  assert.deepEqual(saved.workflow.steps.at(-1).content, { $step: 'convert' })
  assert.equal(saved.workflow.steps[1].path, 'setup.txt')
  const undone = await f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo: saved.undo })
  assert.deepEqual(undone.workflow, original)
  assert.equal(undone.revision, 3)
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo: saved.undo }), /nothing to undo/i)
})

for (const mutation of ['no-stop', 'wrong-step', 'old-turn', 'wrong-scope', 'snapshot', 'unsupported']) test(`refuses unrelated corrective actions: ${mutation}`, async t => {
  const f = await fixture(t)
  let step = 'convert'
  if (mutation === 'no-stop') { f.run.learningStops = []; f.run.state.waiting = undefined; f.run.error = undefined; f.run.status = 'done'; f.store.write('runs', f.run) }
  if (mutation === 'wrong-step') step = 'fetch'
  if (mutation === 'old-turn') { f.captured.startedAt = 1_000; f.captured.finishedAt = 1_500 }
  if (mutation === 'wrong-scope') f.context.scopeKey = 'scope:another-folder'
  if (mutation === 'snapshot') { f.item.workflow.summary = 'Changed after run'; f.store.write('items', f.item) }
  if (mutation === 'unsupported') f.context.captureSupported = false
  await assert.rejects(f.api('fix-preview', { turn: 4, step }), /run|step|source|changed|capture|conversation|workspace/i)
  assert.equal(f.store.read('items', f.item.id).revision, 1)
})

test('a preview cannot accept invented history, a replacement workflow or a changed captured turn', async t => {
  const f = await fixture(t)
  await assert.rejects(f.api('fix-preview', { turn: 4, workflow: original, messages: f.captured.messages }), /request|field|recorded/i)
  const preview = await f.api('fix-preview', { turn: 4 })
  f.captured.messages[1].tool.input = JSON.stringify({ file_path: 'substituted.txt', content: 'different action' })
  await assert.rejects(f.api('keep-fix', { draftId: preview.draftId }), /changed|preview/i)
  assert.equal(f.store.read('items', f.item.id).revision, 1)
})

test('a late correction from after the run continued cannot be written back as its repair', async t => {
  const f = await fixture(t)
  f.setNow(2_500)
  f.run.status = 'done'
  f.run.state.waiting = undefined
  f.run.error = undefined
  f.lifecycle.noteRun(f.run)
  f.store.write('runs', f.run)
  await assert.rejects(f.api('fix-preview', { turn: 4 }), /after|continued|run|correction/i)
})

test('retains recorded stop evidence after successful continuation for corrections inside its pause', async t => {
  const f = await fixture(t)
  f.setNow(4_000)
  f.run.status = 'done'
  f.run.state.waiting = undefined
  f.run.error = undefined
  f.run.turn = 5
  f.lifecycle.noteRun(f.run)
  f.store.write('runs', f.run)
  const preview = await f.api('fix-preview', { turn: 4 })
  const saved = await f.api('keep-fix', { draftId: preview.draftId })
  assert.equal(saved.workflow.steps[1].path, 'setup.txt')
  assert.equal(f.store.read('runs', f.run.id).status, 'done')
})

test('adds only the actual missing case path and its actions, with undo', async t => {
  const workflow = { version: 1, summary: 'Choose report format', args: {}, steps: [
    { id: 'choose', kind: 'decide', label: 'Choose report', prompt: 'Which report?', cases: ['known', 'new'] },
    { id: 'known', kind: 'file', label: 'Known report', path: 'known.txt', content: 'known', when: { $step: 'choose', path: 'case', op: 'eq', value: 'known' } },
    { id: 'end', kind: 'file', label: 'Finish', path: 'end.txt', content: 'done' },
  ] }
  const f = await fixture(t, workflow)
  f.run.learningStops = []
  f.run.status = 'waiting'
  f.run.error = undefined
  f.run.state = { args: {}, waiting: { type: 'missing_case', step: 'choose' }, results: { choose: { state: 'handed', case: 'new', output: { case: 'new' } } } }
  f.lifecycle.noteRun(f.run)
  f.store.write('runs', f.run)
  await assert.rejects(f.api('path-preview', { turn: 4, decide: 'choose', case: 'known' }), /case|path|run/i)
  const preview = await f.api('path-preview', { turn: 4, decide: 'choose', case: 'new' })
  assert.equal(preview.case, 'new')
  const saved = await f.api('add-path', { draftId: preview.draftId })
  assert.deepEqual(saved.workflow.steps.map(step => step.id), ['choose', 'known', 'c1', 'c2', 'end'])
  assert.deepEqual(saved.workflow.steps[2].when, { $step: 'choose', path: 'case', op: 'eq', value: 'new' })
  assert.equal(saved.workflow.steps[2].path, 'setup.txt')
  const restored = await f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo: saved.undo })
  assert.deepEqual(restored.workflow, workflow)
})

for (const binding of ['missing', 'collision', 'shared']) test(`learning preserves current inputs and recorded correction values with ${binding} bindings`, async t => {
  const value = 'new@example.com'
  const existing = binding === 'shared' ? value : 'old@example.com'
  const workflow = { ...original, args: binding === 'missing' ? {} : { email: { default: existing, label: 'Original email' } }, steps: [
    { id: 'fetch', kind: 'file', label: 'Original address', path: 'old.txt', content: binding === 'missing' ? 'unchanged' : { $arg: 'email' } },
    ...original.steps.slice(1),
  ] }
  const f = await fixture(t, workflow)
  f.captured.messages[0].text = `Fix the report for ${value}`
  f.captured.messages[1].tool.input = JSON.stringify({ file_path: 'address.txt', content: value })
  const preview = await f.api('fix-preview', { turn: 4 })
  const saved = await f.api('keep-fix', { draftId: preview.draftId })
  if (binding !== 'missing') assert.deepEqual(saved.workflow.args.email, workflow.args.email)
  const arg = Object.entries(saved.workflow.args).find(([, spec]) => spec.default === value)
  assert.ok(arg)
  assert.deepEqual(saved.workflow.steps[1].content, { $arg: arg[0] })
  if (binding === 'collision') assert.notEqual(arg[0], 'email')
  if (binding === 'shared') assert.deepEqual(Object.keys(saved.workflow.args), ['email'])
})

test('undo refuses concurrent writes even when a caller failed to increment revision', async t => {
  const f = await fixture(t)
  const previous = structuredClone(f.item)
  const next = { ...previous, title: 'Edited report', revision: 2, updatedAt: 2_000 }
  f.store.write('items', next)
  const undo = f.lifecycle.rememberChange(previous, next, f.context)
  f.store.write('items', { ...next, shared: true })
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo }), /changed/i)
  assert.equal(f.store.read('items', f.item.id).shared, true)
})

test('a rejected older undo leaves the newer edit undo usable', async t => {
  const f = await fixture(t)
  const first = { ...f.item, title: 'First edit', revision: 2, updatedAt: 2_000 }
  const second = { ...first, title: 'Second edit', revision: 3, updatedAt: 2_100 }
  f.store.write('items', first)
  const old = f.lifecycle.rememberChange(f.item, first, f.context)
  f.store.write('items', second)
  const latest = f.lifecycle.rememberChange(first, second, f.context)
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo: old }), /changed/i)
  const restored = await f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo: latest })
  assert.equal(restored.title, 'First edit')
  assert.equal(restored.revision, 4)
})

test('save undo removes exactly the saved version and cannot be used by a different owner or workspace', async t => {
  const f = await fixture(t)
  const undo = f.lifecycle.rememberChange(null, f.item, f.context)
  f.context.ownerKey = 'bot:intruder'
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo }), /available|own|conversation|workspace/i)
  f.context.ownerKey = 'bot:owner'
  f.context.scopeKey = 'scope:another-folder'
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo }), /available|own|conversation|workspace/i)
  f.context.scopeKey = 'scope:folder'
  const result = await f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo })
  assert.equal(result.status, 'deleted')
  assert.equal(f.store.read('items', f.item.id).status, 'deleted')
})

test('preview and undo expire, and read-only blocks writeback without consuming its draft', async t => {
  const f = await fixture(t)
  const preview = await f.api('fix-preview', { turn: 4 })
  f.setReadOnly('The host is read-only')
  await assert.rejects(f.api('keep-fix', { draftId: preview.draftId }), /read-only/i)
  f.setReadOnly(undefined)
  f.setNow(25 * 60 * 60_000)
  await assert.rejects(f.api('keep-fix', { draftId: preview.draftId }), /expired|preview/i)
  f.setNow(2_000)
  const undo = f.lifecycle.rememberChange(null, f.item, f.context)
  f.setNow(25 * 60 * 60_000)
  await assert.rejects(f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, undo }), /nothing to undo|expired/i)
})

test('undo accepts the displayed token descriptor, and learning offers disappear after the template changes', async t => {
  const f = await fixture(t)
  assert.deepEqual(f.lifecycle.learningView(f.run), { fix: { step: 'convert' } })
  const preview = await f.api('fix-preview', { turn: 4 })
  const saved = await f.api('keep-fix', { draftId: preview.draftId })
  assert.equal(typeof saved.undo.token, 'string')
  assert.equal(saved.undo.expiresAt, 2_000 + 24 * 60 * 60_000)
  assert.deepEqual(f.lifecycle.learningView(f.run), {})
  const restored = await f.lifecycle.endpoint('undo', { sessionId: f.context.sessionId, token: saved.undo.token })
  assert.equal(restored.revision, 3)
})

for (const choices of [{ skip: 2 }, { inputs: [] }, { inputs: { unknown: { value: 'invention' } } }, { skip: ['unknown'] }, { actions: [] }]) test(`rejects malformed or invented correction choices ${JSON.stringify(choices)}`, async t => {
  const f = await fixture(t)
  const preview = await f.api('fix-preview', { turn: 4 })
  await assert.rejects(f.api('keep-fix', { draftId: preview.draftId, choices }), error => error.code === 'bot/invalid')
  assert.equal(f.store.read('items', f.item.id).revision, 1)
})

test('new correction input choices may rename and override only recorded new bindings', async t => {
  const workflow = { ...original, args: { recipient: { default: 'old@example.com' } } }
  const f = await fixture(t, workflow)
  f.captured.messages[0].text = 'Fix the report for new@example.com'
  f.captured.messages[1].tool.input = JSON.stringify({ file_path: 'address.txt', content: 'new@example.com' })
  const preview = await f.api('fix-preview', { turn: 4 })
  await assert.rejects(f.api('keep-fix', { draftId: preview.draftId, choices: { inputs: { recipient: { name: 'recipient', value: 'changed@example.com' } } } }), /existing.*unchanged/i)
  const freshInput = Object.entries(preview.workflow.args).find(([, input]) => input.default === 'new@example.com')[0]
  const saved = await f.api('keep-fix', { draftId: preview.draftId, choices: { skip: ['s2'], inputs: { [freshInput]: { name: 'repair_email', value: 'override@example.com' } } } })
  assert.deepEqual(saved.workflow.args.recipient, { default: 'old@example.com' })
  assert.equal(saved.workflow.args.repair_email.default, 'override@example.com')
  assert.deepEqual(saved.workflow.steps[1].content, { $arg: 'repair_email' })
  assert.equal(saved.workflow.steps.some(step => step.path === 'config.txt'), false)
})

test('a conditional fix preserves its internal branch guards and inherits the outer guard only at roots', async () => {
  const { insertFix } = await import('../src/host/workflows/core/learning.js')
  const outer = { $step: 'outer', path: 'case', op: 'eq', value: 'repair' }
  const workflow = { version: 1, summary: 'Nested fix', args: {}, steps: [
    { id: 'outer', kind: 'decide', label: 'Outer', prompt: 'Repair?', cases: ['repair', 'skip'] },
    { id: 'broken', kind: 'file', label: 'Broken', path: 'broken.txt', content: 'original', when: outer },
  ] }
  const fixed = insertFix(workflow, 'broken', [
    { id: 'pick', kind: 'decide', label: 'Pick fix', prompt: 'Which fix?', cases: ['one', 'two'] },
    { id: 'first', kind: 'file', label: 'First fix', path: 'one.txt', content: 'one', when: { $step: 'pick', path: 'case', op: 'eq', value: 'one' } },
    { id: 'second', kind: 'file', label: 'Second fix', path: 'two.txt', content: 'two', when: { $step: 'pick', path: 'case', op: 'eq', value: 'two' } },
  ])
  assert.deepEqual(fixed.steps[1].when, outer)
  assert.deepEqual(fixed.steps[2].when, { $step: 'broken_fix1', path: 'case', op: 'eq', value: 'one' })
  assert.deepEqual(fixed.steps[3].when, { $step: 'broken_fix1', path: 'case', op: 'eq', value: 'two' })
  assert.match(insertFix(workflow, 'broken', [{ id: 'external', kind: 'file', label: 'External', path: 'outside.txt', content: 'no', when: { $step: 'outer', path: 'case', op: 'eq', value: 'skip' } }]).error, /condition|guard/i)
})

test('a nested conditional fix executes only the chosen inner branch', async () => {
  const { insertFix } = await import('../src/host/workflows/core/learning.js')
  const { runFrom, resumeRun } = await import('../src/host/workflows/core/runner.js')
  const outer = { $step: 'outer', path: 'case', op: 'eq', value: 'repair' }
  const original = { version: 1, summary: 'Repair one branch', args: {}, steps: [
    { id: 'outer', kind: 'decide', label: 'Outer', prompt: 'Repair?', cases: ['repair', 'skip'] },
    { id: 'broken', kind: 'file', label: 'Broken', path: 'broken.txt', content: 'done', when: outer },
  ] }
  const workflow = insertFix(original, 'broken', [
    { id: 'pick', kind: 'decide', label: 'Pick', prompt: 'Which fix?', cases: ['one', 'two'] },
    { id: 'first', kind: 'file', label: 'First', path: 'one.txt', content: 'one', when: { $step: 'pick', path: 'case', op: 'eq', value: 'one' } },
    { id: 'second', kind: 'file', label: 'Second', path: 'two.txt', content: 'two', when: { $step: 'pick', path: 'case', op: 'eq', value: 'two' } },
  ])
  const sent = []
  let paused
  const deps = { signal: new AbortController().signal, exec: { file: async input => { sent.push(input.path); return { ok: true, output: input.path } } }, events: { started() {}, ended() {} }, save: state => { paused = state } }
  const handed = await runFrom({ id: 'run', workflow, args: {}, results: { outer: { state: 'done', case: 'repair', output: { case: 'repair' } } }, from: 1 }, deps)
  assert.equal(handed.requiresInput.type, 'decide')
  const completed = await resumeRun(paused, 'one', deps)
  assert.equal(completed.ok, true)
  assert.deepEqual(sent, ['one.txt', 'broken.txt'])
  assert.equal(completed.steps.find(step => step.id === 'broken_fix3').state, 'not_taken')
})
