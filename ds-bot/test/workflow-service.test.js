import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowChatTools } from '../src/host/workflows/chat-tools.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

const allowed = { localUI: true }
const inputStep = { id: 'save', kind: 'file', label: 'Save note', path: 'note.txt', content: { $arg: 'note' } }
const workflow = { version: 1, summary: 'Write a sample note', args: { note: { default: 'example', label: 'Note' } }, steps: [inputStep] }

async function fixture(t, extras = {}) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-service-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const agents = new Map()
  const calls = []
  const contexts = new Map()
  let readonly
  const bots = { first: { id: 'first', name: 'First' }, other: { id: 'other', name: 'Other' }, own: { id: 'own', name: 'Private', private: true } }
  const rt = { home, botOf: id => bots[id], readOnly: () => readonly, redactSecrets: value => value.replaceAll('fixture-sensitive-value', '[hidden]') }
  const store = createWorkflowStore(home, rt.readOnly)
  function add(sessionId, botId) {
    const agent = { session: { id: sessionId }, followup: marker => { agent.marker = marker }, whenIdle: () => new Promise(() => {}) }
    agents.set(sessionId, agent)
    const context = { agent, sessionId, kind: 'bot', name: bots[botId].name, ownerKey: `bot:${botId}`, botId, private: bots[botId].private === true, scopeKey: `scope:${sessionId}`, captureSupported: true, cwd: home, busy: false }
    contexts.set(sessionId, context)
  }
  add('source', 'first'); add('target', 'first'); add('other', 'other'); add('private', 'own')
  const options = {
    store,
    resolveContext: async id => {
      if (!contexts.has(id)) throw Object.assign(new Error('Not an active conversation'), { code: 'workflow/ineligible-session' })
      return contexts.get(id)
    },
    capture: async (context, { turn }) => ({ sessionId: context.sessionId, turn, messages: [
      { id: 'prompt', role: 'user', kind: 'text', text: 'Write a sample note with example' },
      { id: 'write', role: 'bot', kind: 'activity', tool: { name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: 'note.txt', content: 'example' }), itemId: 'call1', ok: true, output: 'Wrote note.txt' } },
    ] }),
    executors: (_rt, deps) => ({
      file: async input => {
        const context = await deps.resolveTarget(input.signal)
        deps.beforeDispatch()
        calls.push({ sessionId: context.sessionId, path: input.path, content: input.content })
        return extras.file ? extras.file(input, deps) : { ok: true, output: { content: input.content } }
      },
    }),
  }
  const service = createWorkflowService(rt, options)
  t.after(() => service.dispose())
  const api = (action, body, meta = allowed) => service.endpoint(action, body, undefined, meta)
  const preview = (sessionId = 'source') => api('preview', { sessionId, turn: 12 })
  const save = async ({ sessionId = 'source', shared = false, definition = workflow } = {}) => {
    const draft = await preview(sessionId)
    return api('save', { sessionId, draftId: draft.draftId, title: 'Example workflow', shared, workflow: definition })
  }
  const start = (item, sessionId = 'target', inputs) => api('run', { id: item.id, revision: item.revision, sessionId, inputs })
  const status = run => api('run-status', { runId: run.id, sessionId: run.sessionId })
  const flush = (sessionId = 'target', active = service, messages) => {
    const agent = agents.get(sessionId)
    return active.preStep({ agent, messages: messages ?? [agent.marker], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: messages ?? [] }))
  }
  return { home, rt, options, service, store, agents, contexts, calls, api, preview, save, start, status, flush, setReadOnly: value => { readonly = value } }
}

async function delegatedFixture(t, name) {
  const f = await fixture(t)
  const sent = []
  const peer = { id: 'helper', name }
  const service = createWorkflowService(f.rt, { ...f.options, executors: (rt, deps) => ({
    ...f.options.executors(rt, deps),
    teammates: async () => [peer],
    delegate: async input => {
      await deps.resolveTarget(input.signal)
      deps.beforeDispatch()
      sent.push(input)
      return { ok: true, receipts: [{ botId: peer.id, name, requestId: 'review' }] }
    },
    assignment: async () => ({ status: 'completed', result: 'Current reviewed report' }),
  }) })
  t.after(() => service.dispose())
  const api = (action, body) => service.endpoint(action, body, undefined, allowed)
  const definition = { version: 1, summary: 'Review the report', args: {}, steps: [
    { id: 'review', kind: 'delegate', label: 'Review', tasks: [{ bot: peer, message: 'Review the report' }] },
    { id: 'save', kind: 'file', label: 'Save review', path: 'review.txt', content: { $step: 'review', path: 'text' } },
  ] }
  const draft = await api('preview', { sessionId: 'source', turn: 12 })
  return { ...f, sent, service, api, save: () => api('save', { sessionId: 'source', draftId: draft.draftId, workflow: definition }) }
}

test('a blocked turn offers no automatic suggestion and still refuses explicit capture', async t => {
  const f = await fixture(t)
  const service = createWorkflowService(f.rt, { ...f.options, capture: async () => {
    throw Object.assign(new Error('Administration cannot be captured.'), { code: 'workflow/unsafe-tool' })
  } })
  t.after(() => service.dispose())
  const preview = localOnly => service.endpoint('preview', { sessionId: 'source', turn: 12, localOnly }, undefined, allowed)
  assert.equal(await preview(true), null)
  await assert.rejects(preview(false), { code: 'bot/refused' })
})

test('local capture preview derives a draft without calling the model', async t => {
  const f = await fixture(t)
  let modelCalls = 0
  f.rt.assembleLlm = async () => {
    modelCalls++
    return { finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text: '{"conditions":[]}' }] }
  }
  f.contexts.get('source').agent.model = { current: () => ({ provider: 'fixture', model: 'fixture' }) }
  const service = createWorkflowService(f.rt, { ...f.options, capture: async (context, { turn }) => ({
    sessionId: context.sessionId, turn, messages: [
      { id: 'prompt', role: 'user', kind: 'text', text: 'Write two notes' },
      ...['first.txt', 'second.txt'].map((path, index) => ({
        id: `write-${index}`, role: 'bot', kind: 'activity',
        tool: { name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: path, content: 'example' }), ok: true, output: 'Done' },
      })),
      { id: 'reply', role: 'bot', kind: 'text', text: 'Both notes are ready.' },
    ],
  }) })
  t.after(() => service.dispose())
  const preview = body => service.endpoint('preview', { sessionId: 'source', turn: 12, ...body }, undefined, allowed)
  const local = await preview({ localOnly: true })
  assert.equal(local.decisionStatus, 'pending')
  assert.equal(local.workflow.steps.length, 2)
  assert.equal(modelCalls, 0)
  const full = await preview({})
  assert.equal(modelCalls, 1)
  assert.equal(full.workflow.steps.length, 2)
  assert.notEqual(full.decisionStatus, 'pending')
})

test('a queued workflow anchors to its first actual execution rather than the previous chat turn', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 3 }]])
  const item = await f.save()
  const queued = await f.start(item)
  assert.equal(queued.turn, 3)
  assert.equal(queued.anchorTurn, null)

  f.rt.live.set('target', { turn: 4 })
  await f.flush()
  const run = await f.status(queued)
  assert.equal(run.status, 'done')
  assert.equal(run.turn, 4)
  assert.equal(run.anchorTurn, 4)
  assert.equal(f.store.read('runs', run.id).anchorTurn, 4)
})

test('a workflow cancelled before execution does not anchor to the preceding chat turn', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 3 }]])
  const item = await f.save()
  const queued = await f.start(item)
  await f.api('cancel', { sessionId: 'target', runId: queued.id })
  await f.flush()

  const cancelled = await f.status(queued)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.turn, 3)
  assert.equal(cancelled.anchorTurn, null)
  assert.equal((await f.api('runs', { sessionId: 'target' })).runs[0].anchorTurn, null)
  assert.deepEqual(f.calls, [])
  assert.equal(Object.hasOwn(f.store.read('runs', queued.id), 'anchorTurn'), false)
})

test('a workflow queue failure does not anchor to the preceding chat turn', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 3 }]])
  const item = await f.save()
  const queued = await f.start(item)
  await f.flush('target', f.service, [f.agents.get('target').marker, { id: 'normal', source: { kind: 'user' } }])

  const failed = await f.status(queued)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.turn, 3)
  assert.equal(failed.anchorTurn, null)
  assert.equal((await f.api('runs', { sessionId: 'target' })).runs[0].anchorTurn, null)
  assert.deepEqual(f.calls, [])
  assert.equal(Object.hasOwn(f.store.read('runs', queued.id), 'anchorTurn'), false)
})

test('workflow continuation after service restart keeps its first execution anchor and current evidence turn', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 7 }]])
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write.' }, inputStep,
  ] } })
  const exec = { agent: f.agents.get('target') }
  const waiting = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.anchorTurn, 7)
  f.service.dispose()

  const service = createWorkflowService(f.rt, f.options)
  t.after(() => service.dispose())
  f.rt.live.set('target', { turn: 9 })
  const done = await service.modelAction('resume', { resume: waiting.resumeToken, response: 'Current draft' }, exec)
  assert.equal(done.status, 'done')
  assert.equal(done.turn, 9)
  assert.equal(done.anchorTurn, 7)
  assert.equal(f.store.read('runs', done.id).anchorTurn, 7)
  assert.equal(f.calls.length, 1)
})

test('resuming an executed legacy pause retains its last reliable turn as the card anchor', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 7 }]])
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write.' }, inputStep,
  ] } })
  const exec = { agent: f.agents.get('target') }
  const waiting = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  const legacy = f.store.read('runs', waiting.id)
  assert.equal(legacy.status, 'waiting')
  assert.equal(legacy.turn, 7)
  assert.ok(Object.keys(legacy.state.results).length)
  delete legacy.anchorTurn
  f.store.write('runs', legacy)
  f.service.dispose()

  const service = createWorkflowService(f.rt, f.options)
  t.after(() => service.dispose())
  f.rt.live.set('target', { turn: 9 })
  const done = await service.modelAction('resume', { resume: waiting.resumeToken, response: 'Current draft' }, exec)
  assert.equal(done.status, 'done')
  assert.equal(done.turn, 9)
  assert.equal(done.anchorTurn, 7)
  assert.equal(f.store.read('runs', done.id).anchorTurn, 7)
})

test('recovery of a never-executed legacy queue does not anchor to the preceding chat turn', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 3 }]])
  const item = await f.save()
  const queued = await f.start(item)
  const legacy = f.store.read('runs', queued.id)
  assert.equal(legacy.turn, 3)
  assert.deepEqual(legacy.state.results, {})
  assert.equal(legacy.activeStep, undefined)
  assert.equal(legacy.inFlight, undefined)
  assert.equal(legacy.state.waiting, undefined)
  f.service.dispose()

  const service = createWorkflowService(f.rt, f.options)
  t.after(() => service.dispose())
  const target = { sessionId: 'target', runId: queued.id }
  const recovered = await service.endpoint('run-status', target, undefined, allowed)
  assert.equal(recovered.status, 'needs_verification')
  assert.equal(recovered.anchorTurn, null)
  f.rt.live.set('target', { turn: 4 })
  await service.endpoint('resume', { ...target, action: 'retry', verified: true }, undefined, allowed)
  await f.flush('target', service)
  const done = await service.endpoint('run-status', target, undefined, allowed)
  assert.equal(done.status, 'done')
  assert.equal(done.turn, 4)
  assert.equal(done.anchorTurn, 4)
})

test('real teammate receipt continuation keeps the original workflow card anchor', async t => {
  const f = await delegatedFixture(t, 'Helper')
  f.rt.live = new Map([['target', { turn: 5 }]])
  const item = await f.save()
  const exec = { agent: f.agents.get('target') }
  const waiting = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.anchorTurn, 5)

  f.rt.live.set('target', { turn: 8 })
  const reply = { id: 'tracked-reply', role: 'user', source: { kind: 'bot', role: 'reply', replyTo: 'review' } }
  await f.flush('target', f.service, [reply])
  const done = await f.api('run-status', { sessionId: 'target', runId: waiting.id })
  assert.equal(done.status, 'done')
  assert.equal(done.turn, 8)
  assert.equal(done.anchorTurn, 5)
  assert.equal(f.calls.length, 1)
})

test('workflow activity includes older waiting runs without admitting other sessions or workspace scopes', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write.' },
  ] } })
  const queued = await f.start(item)
  await f.flush()
  const waiting = f.store.read('runs', queued.id)
  assert.equal(waiting.status, 'waiting')
  for (let index = 1; index <= 26; index += 1) {
    f.store.write('runs', { ...waiting, id: randomUUID(), status: 'done', updatedAt: waiting.updatedAt + index }, { create: true })
  }
  f.store.write('runs', { ...waiting, id: randomUUID(), scopeKey: 'other-workspace' }, { create: true })
  f.store.write('runs', { ...waiting, id: randomUUID(), sessionId: 'other' }, { create: true })
  f.store.write('runs', { ...waiting, id: randomUUID(), ownerKey: 'bot:other' }, { create: true })

  const activity = await f.api('runs', { sessionId: 'target' })
  assert.equal(activity.runs.length, 27)
  assert.ok(activity.runs.some(run => run.id === waiting.id && run.status === 'waiting'))
  assert.equal(activity.runs[0].updatedAt, waiting.updatedAt + 26)
})

test('activity views reject non-positive turns and expose only reliable legacy anchors without writing them back', async t => {
  const f = await fixture(t)
  f.rt.live = new Map([['target', { turn: 0 }]])
  const item = await f.save()
  const queued = await f.start(item)
  await f.flush()
  const done = await f.status(queued)
  assert.equal(done.anchorTurn, null)

  const legacy = f.store.read('runs', done.id)
  delete legacy.anchorTurn
  legacy.turn = 12
  f.store.write('runs', legacy)
  const activity = await f.api('runs', { sessionId: 'target' })
  assert.equal(activity.runs[0].turn, 12)
  assert.equal(activity.runs[0].anchorTurn, 12)
  assert.equal((await f.status(done)).anchorTurn, 12)
  assert.equal(Object.hasOwn(f.store.read('runs', done.id), 'anchorTurn'), false)
})

for (const name of ['__proto__', 'constructor', 'prototype']) test(`rejects the reserved teammate name ${name} before saving or dispatching a workflow`, async t => {
  const f = await delegatedFixture(t, name)
  await assert.rejects(f.save(), error => error.code === 'bot/invalid' && error.message.includes(`teammate name "${name}"`) && /reserved/.test(error.message))
  await f.flush('target', f.service, [])
  assert.deepEqual(f.store.list('items'), [])
  assert.deepEqual(f.store.list('runs'), [])
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.calls, [])
})

test('a teammate named toString completes service dispatch, collection and file output', async t => {
  const f = await delegatedFixture(t, 'toString')
  const item = await f.save()
  const run = await f.api('run', { sessionId: 'target', id: item.id, revision: item.revision })
  await f.flush('target', f.service)
  assert.deepEqual(f.sent.map(input => input.botIds), [['helper']])
  assert.equal(f.calls.length, 0)
  const target = { sessionId: 'target', runId: run.id }
  assert.equal((await f.api('run-status', target)).requiresInput.type, 'teammates')
  await f.api('resume', { ...target, response: 'back' })
  await f.flush('target', f.service)
  assert.equal((await f.api('run-status', target)).status, 'done')
  assert.equal(f.sent.length, 1)
  assert.equal(f.calls.length, 1)
  assert.match(f.calls[0].content, /Current reviewed report/)
})

test('refuses an older saved workflow with a reserved teammate name before queuing a new run', async t => {
  const f = await delegatedFixture(t, 'toString')
  const item = await f.save()
  const persisted = f.store.read('items', item.id)
  persisted.workflow.steps[0].tasks[0].bot.name = '__proto__'
  f.store.write('items', persisted)
  await assert.rejects(f.api('run', { sessionId: 'target', id: item.id, revision: item.revision }), /reserved/)
  assert.deepEqual(f.store.list('runs'), [])
  assert.equal(f.agents.get('target').marker, undefined)
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.calls, [])
})

test('refuses a persisted paused workflow with a reserved teammate name before resuming it', async t => {
  const f = await delegatedFixture(t, 'toString')
  const item = await f.save()
  const run = await f.api('run', { sessionId: 'target', id: item.id, revision: item.revision })
  await f.flush('target', f.service)
  const persisted = f.store.read('runs', run.id)
  assert.equal(persisted.status, 'waiting')
  persisted.workflow.steps[0].tasks[0].bot.name = '__proto__'
  f.store.write('runs', persisted)
  const marker = f.agents.get('target').marker
  await assert.rejects(f.api('resume', { sessionId: 'target', runId: run.id, response: 'back' }), /reserved/)
  assert.equal(f.store.read('runs', run.id).status, 'waiting')
  assert.equal(f.agents.get('target').marker, marker)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.calls, [])
})

test('passes ordinary and empty pre-step input to the existing session hooks unchanged', async t => {
  const { service, agents, calls } = await fixture(t)
  const agent = agents.get('target')
  const messages = [{ id: 'ordinary-message', source: { kind: 'user' } }]
  const next = async () => ({ kind: 'enter', messages })
  assert.deepEqual(await service.preStep({ agent }, next), { kind: 'enter', messages })
  assert.deepEqual(await service.preStep({ agent, messages }, next), { kind: 'enter', messages })
  assert.deepEqual(calls, [])
})

test('the workflow switch blocks new changes and runs without removing saved templates or status', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const run = await f.start(item)
  f.rt.state = { prefs: { workflows: false } }
  for (const [action, body] of [
    ['preview', { sessionId: 'source', turn: 13 }],
    ['run', { sessionId: 'target', id: item.id, revision: item.revision }],
    ['edit', { sessionId: 'source', id: item.id, revision: item.revision, workflow }],
    ['delete', { sessionId: 'source', id: item.id, revision: item.revision }],
  ]) await assert.rejects(f.api(action, body), /Workflows are turned off/)
  assert.equal((await f.api('list', { sessionId: 'source' })).items.length, 1)
  assert.equal((await f.api('read', { sessionId: 'source', id: item.id })).runnable, false)
  assert.equal((await f.status(run)).status, 'running')
  await f.api('cancel', { sessionId: 'target', runId: run.id })
  await f.flush()
  assert.equal((await f.status(run)).status, 'cancelled')
  assert.deepEqual(f.calls, [])
  f.rt.state.prefs.workflows = true
  const next = await f.start(item)
  await f.flush()
  assert.equal((await f.status(next)).status, 'done')
})

test('a pending preview cannot save a template after workflows are switched off', async t => {
  const f = await fixture(t)
  const draft = await f.preview()
  f.rt.state = { prefs: { workflows: false } }
  await assert.rejects(f.api('save', { sessionId: 'source', draftId: draft.draftId, workflow }), /Workflows are turned off/)
  assert.equal((await f.api('list', { sessionId: 'source' })).items.length, 0)
})

test('switching workflows off before a queued run starts prevents its tool actions', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const run = await f.start(item)
  f.rt.state = { prefs: { workflows: false } }
  await f.flush()
  assert.deepEqual(f.calls, [])
  const result = await f.status(run)
  assert.equal(result.status, 'failed')
  assert.match(result.error.message, /Workflows are turned off/)
})

test('switching workflows off between steps prevents the next side effect and preserves completed steps', async t => {
  let f
  f = await fixture(t, { file: async () => {
    f.rt.state = { prefs: { workflows: false } }
    return { ok: true, output: 'saved' }
  } })
  const item = await f.save({ definition: { ...workflow, steps: [inputStep, { ...inputStep, id: 'next', path: 'next.txt' }] } })
  const run = await f.start(item)
  await f.flush()
  assert.equal(f.calls.length, 1)
  const result = await f.status(run)
  assert.equal(result.steps[0].state, 'done')
  assert.notEqual(result.status, 'done')
  assert.match(result.error.message, /Workflows are turned off/)
  await assert.rejects(f.api('resume', { sessionId: 'target', runId: run.id, action: 'retry', verified: true }), /Workflows are turned off/)
})

test('captures an upstream draft, binds saves to the source, and runs with new inputs in a second conversation', async t => {
  const f = await fixture(t)
  const draft = await f.preview()
  assert.equal(draft.source.turn, 12)
  assert.equal(draft.workflow.steps[0].kind, 'file')
  assert.equal(draft.workflow.steps[0].path, 'note.txt')
  assert.equal(draft.draft.steps.length, 1)
  await assert.rejects(f.api('save', { sessionId: 'target', draftId: draft.draftId }), /source changed/)
  const item = await f.api('save', { sessionId: 'source', draftId: draft.draftId, workflow })
  await assert.rejects(f.api('save', { sessionId: 'source', draftId: draft.draftId }), /expired/)
  const run = await f.start(item, 'target', { note: 'new content' })
  assert.equal(run.status, 'running')
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.start(item, 'target'), /existing run/)
  assert.deepEqual(await f.flush(), { kind: 'enter', messages: [] })
  assert.deepEqual(f.calls, [{ sessionId: 'target', path: 'note.txt', content: 'new content' }])
  assert.equal((await f.status(run)).status, 'done')
  assert.deepEqual((await f.status(run)).output, { content: 'new content' })
  const detail = await f.api('read', { sessionId: 'source', id: item.id })
  assert.deepEqual(detail.history.map(row => [row.id, row.sessionId, row.status]), [[run.id, 'target', 'done']])
  await assert.rejects(f.api('run-status', { sessionId: 'source', runId: run.id }), /not available/)
})

test('requires local authentication, writable ownership, sharing and optimistic revision', async t => {
  const f = await fixture(t)
  const item = await f.save()
  assert.equal((await f.api('list', { sessionId: 'other' })).items.length, 0)
  await assert.rejects(f.api('list', {}, { localUI: true, remote: true }), /locally authenticated/)
  await assert.rejects(f.api('preview', { sessionId: 'source', turn: 1 }, {}), /locally authenticated/)
  await assert.rejects(f.save({ sessionId: 'private', shared: true }), /private Bot/)
  await assert.rejects(f.api('rename', { sessionId: 'target', id: item.id, revision: 0, title: 'wrong' }), /changed/)
  const shared = await f.api('edit', { sessionId: 'source', id: item.id, revision: item.revision, shared: true })
  const listed = await f.api('list', { sessionId: 'other' })
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].editable, false)
  await assert.rejects(f.api('delete', { sessionId: 'other', id: item.id, revision: shared.revision }), /owning Bot/)
  const deleted = await f.api('delete', { sessionId: 'source', id: item.id, revision: shared.revision })
  await assert.rejects(f.start(deleted, 'target'), /Restore/)
  const restored = await f.api('restore', { sessionId: 'source', id: item.id, revision: deleted.revision })
  assert.equal(restored.status, 'active')
  f.setReadOnly('This host is read-only')
  assert.equal((await f.api('list', { sessionId: 'target' })).items[0].editable, false)
  await assert.rejects(f.start(restored, 'target'), /read-only/)
})

test('preserves completed steps and requires explicit verification before retrying a failed action', async t => {
  let attempts = 0
  const f = await fixture(t, { file: async input => input.path === 'second.txt' && attempts++ === 0 ? { ok: false, error: 'Fixture failed' } : { ok: true, output: { content: input.content } } })
  const item = await f.save({ definition: { ...workflow, steps: [inputStep, { ...inputStep, id: 'second', path: 'second.txt', content: { $step: 'save', path: 'content' } }] } })
  const run = await f.start(item, 'target')
  await f.flush()
  const blocked = await f.status(run)
  assert.equal(blocked.status, 'needs_verification')
  assert.deepEqual(blocked.steps.map(step => step.state), ['done', 'failed'])
  await assert.rejects(f.api('resume', { sessionId: run.sessionId, runId: run.id, action: 'retry' }), /Verify/)
  await f.api('resume', { sessionId: run.sessionId, runId: run.id, action: 'retry', verified: true })
  await f.flush()
  assert.equal((await f.status(run)).status, 'done')
  assert.deepEqual(f.calls.map(call => call.path), ['note.txt', 'second.txt', 'second.txt'])
})

test('pauses for a decision and skips the other branch without an extra model step', async t => {
  const f = await fixture(t)
  const condition = value => ({ $step: 'route', path: 'case', op: 'eq', value })
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'route', kind: 'decide', label: 'Choose a route', cases: ['write', 'keep'], prompt: 'Which route?' },
    { ...inputStep, when: condition('write') },
    { ...inputStep, id: 'keep', path: 'untouched.txt', when: condition('keep') },
  ] } })
  const run = await f.start(item)
  await f.flush()
  assert.deepEqual((await f.status(run)).requiresInput.cases, ['write', 'keep'])
  assert.equal(f.calls.length, 0)
  await f.api('resume', { sessionId: run.sessionId, runId: run.id, response: 'write' })
  assert.deepEqual(await f.flush(), { kind: 'enter', messages: [] })
  const { steps } = await f.status(run)
  assert.deepEqual(steps.map(step => step.state), ['done', 'done', 'not_taken'])
  assert.equal(steps[0].chosen, 'write')
  assert.deepEqual(steps.slice(1).map(step => step.caseHeading), ['write', 'keep'])
  assert.deepEqual(f.calls.map(call => call.path), ['note.txt'])
})

for (const review of [false, true]) test(`retains bounded multi-teammate replies${review ? ' through a multibyte review pause' : ''} and resolves a structured reply in the next step`, async t => {
  const f = await fixture(t)
  const peers = Array.from({ length: 8 }, (_, index) => ({ id: `peer${index}`, name: `Peer${index}` }))
  const reply = '文'.repeat(8_000)
  const item = await f.save({ definition: { version: 1, summary: 'Collect teammate reports', args: {}, steps: [
    { id: 'collect', kind: 'delegate', label: 'Collect reports', ...(review ? { review: { rounds: 1 } } : {}), tasks: peers.map(bot => ({ bot, message: 'Return the report', ...(review ? { doneWhen: '核'.repeat(1_000) } : {}) })) },
    { id: 'save', kind: 'file', label: 'Save first report', path: 'report.txt', content: { $step: 'collect', path: 'replies.Peer0' } },
  ] } })
  const service = createWorkflowService(f.rt, { ...f.options, executors: (rt, deps) => ({
    ...f.options.executors(rt, deps),
    teammates: async () => peers,
    delegate: async ({ botIds }) => {
      deps.beforeDispatch()
      return { ok: true, receipts: botIds.map(botId => ({ botId, name: peers.find(bot => bot.id === botId).name, requestId: botId })) }
    },
    assignment: async () => ({ status: 'completed', result: reply }),
  }) })
  t.after(() => service.dispose())
  const api = (action, body) => service.endpoint(action, body, undefined, allowed)
  const run = await api('run', { sessionId: 'target', id: item.id, revision: item.revision })
  await f.flush('target', service)
  assert.equal((await api('run-status', { sessionId: 'target', runId: run.id })).requiresInput.type, 'teammates')
  await api('resume', { sessionId: 'target', runId: run.id, response: 'back' })
  await f.flush('target', service)
  if (review) {
    const waiting = await api('run-status', { sessionId: 'target', runId: run.id })
    assert.equal(waiting.status, 'waiting')
    assert.equal(waiting.requiresInput.type, 'review')
    assert.ok(Buffer.byteLength(JSON.stringify(waiting.requiresInput)) > 24_000)
    assert.match(waiting.requiresInput.input, /文/)
    assert.equal(f.calls.length, 0)
    await api('resume', { sessionId: 'target', runId: run.id, response: '{"redo":{}}' })
    await f.flush('target', service)
  }
  const finished = await api('run-status', { sessionId: 'target', runId: run.id })
  assert.equal(finished.status, 'done')
  assert.deepEqual(finished.steps[0].detail.replies.map(({ name, ok, text }) => [name, ok, text.length]), peers.map(bot => [bot.name, true, 600]))
  assert.equal(f.calls[0].content, reply)
  const record = f.store.read('runs', run.id)
  assert.deepEqual(Object.keys(record.state.results.collect.output.replies), peers.map(bot => bot.name))
  assert.equal(record.state.results.collect.output.replies.Peer7, reply)
  assert.equal(record.state.results.collect.output.rounds, 1)
  assert.ok(Buffer.byteLength(JSON.stringify(record)) < 1024 * 1024)
})

test('recovers a durable interrupted checkpoint without dispatch and honors an explicit skip', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [inputStep, { ...inputStep, id: 'second', path: 'second.txt', content: { $step: 'save', path: 'content' } }] } })
  const run = await f.start(item)
  const record = f.store.read('runs', run.id)
  f.store.write('runs', { ...record, activeStep: 'save', inFlight: 'save' })
  const restarted = createWorkflowService(f.rt, f.options)
  t.after(() => restarted.dispose())
  const api = (action, body) => restarted.endpoint(action, body, undefined, allowed)
  const target = { sessionId: run.sessionId, runId: run.id }
  assert.equal((await api('run-status', target)).status, 'needs_verification')
  assert.equal(f.calls.length, 0)
  await api('resume', { ...target, action: 'skip', verified: true, response: '{"content":"verified"}' })
  await f.flush('target', restarted)
  assert.equal((await api('run-status', target)).status, 'done')
  assert.deepEqual(f.calls.map(call => [call.path, call.content]), [['second.txt', 'verified']])
})

test('recovers an interrupted run after removing only its idle orphaned host marker', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [inputStep, { ...inputStep, id: 'second', path: 'second.txt', content: 'continued' }] } })
  const run = await f.start(item)
  const record = f.store.read('runs', run.id)
  f.store.write('runs', { ...record, activeStep: 'save', inFlight: 'save' })
  f.service.dispose()
  const agent = f.agents.get('target')
  const original = agent.marker
  const removed = []
  agent.status = 'running'
  agent.inbox = { nextStep: [], nextTurn: [original], remove(id) {
    removed.push(id)
    this.nextStep = this.nextStep.filter(message => message.id !== id)
    this.nextTurn = this.nextTurn.filter(message => message.id !== id)
  } }
  const restarted = createWorkflowService(f.rt, { ...f.options, resolveContext: async id => {
    const context = f.contexts.get(id)
    const live = context.agent
    return { ...context, busy: live.status === 'running' || (live.inbox?.nextStep.length ?? 0) > 0 || (live.inbox?.nextTurn.length ?? 0) > 0 }
  } })
  t.after(() => restarted.dispose())
  const resume = () => restarted.endpoint('resume', { sessionId: 'target', runId: run.id, action: 'skip', verified: true }, undefined, allowed)
  await assert.rejects(resume(), /current conversation action/)
  assert.deepEqual(removed, [])
  agent.status = 'idle'
  await resume()
  assert.deepEqual(removed, [original.id])
  assert.deepEqual(agent.inbox.nextTurn, [])
  await f.flush('target', restarted)
  assert.equal((await restarted.endpoint('run-status', { sessionId: 'target', runId: run.id }, undefined, allowed)).status, 'done')
  assert.deepEqual(f.calls.map(call => call.path), ['second.txt'])
})

test('orphaned workflow input cannot hide genuine queued input or remove a current workflow marker', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const run = await f.start(item)
  const agent = f.agents.get('target')
  const original = agent.marker
  const user = { id: 'real-user-input', source: { kind: 'user' } }
  const removed = []
  agent.status = 'idle'
  agent.inbox = { nextStep: [], nextTurn: [original, user], remove(id) {
    removed.push(id)
    this.nextTurn = this.nextTurn.filter(message => message.id !== id)
  } }
  f.contexts.get('target').busy = true
  await assert.rejects(f.start(item), /finish|existing|current/i)
  assert.deepEqual(removed, [])
  const record = f.store.read('runs', run.id)
  f.store.write('runs', { ...record, activeStep: 'save', inFlight: 'save' })
  f.service.dispose()
  const restarted = createWorkflowService(f.rt, { ...f.options, resolveContext: async id => {
    const context = f.contexts.get(id)
    return { ...context, busy: context.agent.inbox?.nextTurn.length > 0 }
  } })
  t.after(() => restarted.dispose())
  await assert.rejects(restarted.endpoint('resume', { sessionId: 'target', runId: run.id, action: 'skip', verified: true }, undefined, allowed), /current conversation action/)
  assert.deepEqual(removed, [original.id])
  assert.deepEqual(agent.inbox.nextTurn, [user])
  assert.deepEqual(f.calls, [])
})

test('does not leak known secret values, supply undefined inputs, or execute a marker in the wrong session', async t => {
  const f = await fixture(t)
  const item = await f.save()
  await assert.rejects(f.start(item, 'target', { note: 'fixture-sensitive-value' }), /credentials|secrets/)
  await assert.rejects(f.start(item, 'target', { extra: 'unknown' }), /does not define/)
  const draft = await f.preview()
  await assert.rejects(f.api('save', { sessionId: 'source', draftId: draft.draftId, workflow: { ...workflow, args: { note: { default: { authorization: 'synthetic-auth' } } } } }), /Credentials/)
  const run = await f.start(item)
  const marker = f.agents.get('target').marker
  await f.flush('other', f.service, [marker])
  assert.equal(f.calls.length, 0)
  await f.flush('target', f.service, [marker, { id: 'normal', source: { kind: 'user' } }])
  assert.equal((await f.status(run)).status, 'failed')
  assert.equal(f.calls.length, 0)
  const files = await readdir(join(f.home, 'workflows', 'runs'))
  const records = await Promise.all(files.map(file => readFile(join(f.home, 'workflows', 'runs', file), 'utf8')))
  assert.equal(records.some(text => /fixture-sensitive-value|synthetic-auth/.test(text)), false)
})

test('clears a resolved pause before committing later actions, so a restart cannot replay them', async t => {
  let snapshot
  let f
  f = await fixture(t, { file: async input => {
    if (input.path === 'second.txt') snapshot = f.store.list('runs')[0]
    return { ok: true, output: { content: input.content } }
  } })
  const branch = { $step: 'choice', path: 'case', op: 'eq', value: 'accept' }
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'choice', kind: 'decide', label: 'Decide', cases: ['accept', 'stop'], prompt: 'Choose.' },
    { ...inputStep, when: branch },
    { ...inputStep, id: 'second', path: 'second.txt', when: branch },
  ] } })
  const run = await f.start(item)
  await f.flush()
  await f.api('resume', { sessionId: run.sessionId, runId: run.id, response: 'accept' })
  await f.flush()
  assert.equal(snapshot.state.waiting, undefined)
  assert.equal(snapshot.state.results.save.state, 'done')
  assert.equal(snapshot.inFlight, 'second')
  assert.equal((await f.status(run)).status, 'done')
})

test('chat tools run inside the real current Agent without queuing another turn', async t => {
  const f = await fixture(t)
  const item = await f.save()
  f.contexts.get('target').busy = true
  const agent = f.agents.get('target')
  const run = await f.service.modelAction('run', { id: item.id, revision: item.revision, args: { note: 'current request' } }, { agent })
  assert.equal(run.status, 'done')
  assert.equal(agent.marker, undefined)
  assert.deepEqual(f.calls, [{ sessionId: 'target', path: 'note.txt', content: 'current request' }])
  assert.equal((await f.api('runs', { sessionId: 'target' })).runs[0].id, run.id)
  assert.deepEqual((await f.api('runs', { sessionId: 'source' })).runs, [])
})

test('chat entry points derive session ownership from the executing Agent and reject stale revisions', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const exec = { agent: f.agents.get('target') }
  assert.equal((await f.service.modelAction('list', {}, exec)).items.length, 1)
  assert.equal((await f.service.modelAction('read', { id: item.id }, exec)).revision, 1)
  await assert.rejects(f.service.modelAction('run', { id: item.id, revision: 0 }, exec), /changed/)
  await assert.rejects(f.service.modelAction('run', { id: item.id, revision: 1, sessionId: 'target' }, { agent: f.agents.get('other') }), /not available/)
  await assert.rejects(f.service.modelAction('run', { id: item.id, revision: 1 }, { agent: { session: { id: 'target' } } }), /current Agent/)
  assert.deepEqual(f.calls, [])
})

test('chat judgement resumes with a single-use token bound to the same session and scope', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write a note from the request.' },
    { ...inputStep, content: { $step: 'draft' } },
  ] } })
  const exec = { agent: f.agents.get('target') }
  const first = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  assert.equal(first.status, 'waiting')
  assert.equal(first.requiresInput.type, 'ai_step')
  const token = first.requiresInput.resumeToken
  assert.equal(typeof token, 'string')
  await assert.rejects(f.service.modelAction('resume', { resume: token, response: 'wrong session' }, { agent: f.agents.get('source') }), /not available/)
  const done = await f.service.modelAction('resume', { resume: token, response: 'fresh note' }, exec)
  assert.equal(done.status, 'done')
  assert.equal(f.calls[0].content, 'fresh note')
  await assert.rejects(f.service.modelAction('resume', { resume: token, response: 'repeat' }, exec), /expired|not available/)
  assert.equal(f.calls.length, 1)
})

test('concurrent stale chat tokens cannot cross a later judgement checkpoint', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'first', kind: 'ai', deterministic: false, label: 'First', prompt: 'First judgement.' },
    { ...inputStep, content: { $step: 'first' } },
    { id: 'second', kind: 'ai', deterministic: false, label: 'Second', prompt: 'Second judgement.' },
    { id: 'finish', kind: 'file', label: 'Finish', path: 'finished.txt', content: { $step: 'second' } },
  ] } })
  let reads = 0
  let block = false
  let enter
  let release
  const entered = new Promise(resolve => { enter = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const service = createWorkflowService(f.rt, { ...f.options, resolveContext: async (...args) => {
    const context = await f.options.resolveContext(...args)
    if (block && ++reads === 2) { enter(); await gate }
    return context
  } })
  t.after(() => service.dispose())
  const exec = { agent: f.agents.get('target') }
  const first = await service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  block = true
  const stale = service.modelAction('resume', { resume: first.resumeToken, response: 'stale judgement' }, exec)
  await entered
  const second = await service.modelAction('resume', { resume: first.resumeToken, response: 'fresh first judgement' }, exec)
  assert.equal(second.requiresInput.step, 'second')
  assert.notEqual(second.resumeToken, first.resumeToken)
  assert.equal(f.calls.length, 1)
  release()
  await assert.rejects(stale, /expired|not available/)
  assert.equal(f.calls.length, 1)
  const done = await service.modelAction('resume', { resume: second.resumeToken, response: 'fresh second judgement' }, exec)
  assert.equal(done.status, 'done')
  assert.equal(f.calls[1].content, 'fresh second judgement')
})

test('chat failure never retries uncertain side effects until their outcome is verified', async t => {
  const f = await fixture(t, { file: async () => ({ ok: false, error: 'Outcome uncertain' }) })
  const item = await f.save()
  const exec = { agent: f.agents.get('target') }
  const failed = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  assert.equal(failed.status, 'needs_verification')
  await assert.rejects(f.service.modelAction('resume', { resume: failed.resumeToken, response: 'try again' }, exec), /Verify/)
  assert.equal(f.calls.length, 1)
  const skipped = await f.service.modelAction('resume', { resume: failed.resumeToken, verified: true, action: 'skip' }, exec)
  assert.equal(skipped.status, 'done')
  assert.equal(f.calls.length, 1)
})

test('chat edits require the observed revision and hash and preserve Undo', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const exec = { agent: f.agents.get('source') }
  const read = await f.service.modelAction('read', { id: item.id }, exec)
  await assert.rejects(f.service.modelAction('edit', { id: item.id, revision: read.revision, sha256: 'stale', edit: { action: 'set_when', step: 'save', when: null } }, exec), /changed/)
  const changed = await f.service.modelAction('edit', { id: item.id, revision: read.revision, sha256: read.sha256, edit: { action: 'set_when', step: 'save', when: null } }, exec)
  assert.equal(changed.revision, 2)
  assert.equal(typeof changed.undo.token, 'string')
  const restored = await f.service.modelAction('undo', { undo: changed.undo.token }, exec)
  assert.equal(restored.revision, 3)
})


test('a library pause hands judgement to the model in its actual workflow turn', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write a note.' },
    { ...inputStep, content: { $step: 'draft' } },
  ] } })
  const run = await f.start(item)
  const decision = await f.flush()
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 1)
  assert.equal(decision.messages[0].source.kind, 'momo-workflow-continuation')
  assert.match(decision.messages[0].content[0].text, /Write a note/)
  const record = f.store.read('runs', run.id)
  assert.equal(typeof record.continuation.hash, 'string')
  assert.deepEqual(f.calls, [])
})

test('a tracked teammate reply resumes fixed workflow steps in the same receiving Agent', async t => {
  const f = await delegatedFixture(t, 'Helper')
  const item = await f.save()
  const exec = { agent: f.agents.get('target') }
  const run = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  assert.equal(run.requiresInput.type, 'teammates')
  const unrelated = [{ id: 'other-reply', source: { kind: 'bot', role: 'reply', replyTo: 'other-work' } }]
  await f.flush('target', f.service, unrelated)
  assert.deepEqual(f.calls, [])
  const reply = { id: 'real-reply', role: 'user', source: { kind: 'bot', role: 'reply', replyTo: 'review' } }
  const decision = await f.flush('target', f.service, [reply])
  assert.equal((await f.api('run-status', { sessionId: 'target', runId: run.id })).status, 'done')
  assert.deepEqual(f.calls.map(call => call.content), ['## Helper\nCurrent reviewed report'])
  assert.ok(decision.messages.some(message => message.source.kind === 'momo-workflow-continuation'))
  await assert.rejects(f.service.modelAction('resume', { resume: run.resumeToken, response: 'back' }, exec), /expired|not available/)
})


test('standalone Agent chat execution retains the public DSH turn and real tool policy checkpoint', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const agent = f.agents.get('target')
  f.contexts.get('target').kind = 'agent'
  f.contexts.get('target').busy = true
  const dispatched = []
  f.rt.ctx = {
    get: name => name === 'agents' ? { turnBoundaryOf: () => ({ lastTurn: 7 }) } : undefined,
    tools: {
      get: (name, scope) => name === 'write' && scope === agent ? { name } : undefined,
      async execute({ agent: scope, calls }) {
        const checkpoint = f.store.list('runs')[0]
        assert.equal(scope, agent)
        assert.equal(checkpoint.inFlight, 'save')
        assert.equal(checkpoint.turn, 7)
        dispatched.push(JSON.parse(calls[0].arguments))
        return { results: [{ callId: calls[0].id, result: { isError: false, value: { saved: true } } }] }
      },
    },
  }
  const { executors: _fixtureExecutors, ...options } = f.options
  const service = createWorkflowService(f.rt, options)
  t.after(() => service.dispose())
  const run = await service.modelAction('run', { id: item.id, revision: item.revision, args: { note: 'policy checked' } }, { agent })
  assert.equal(run.status, 'done')
  assert.equal(run.turn, 7)
  assert.deepEqual(dispatched, [{ file_path: 'note.txt', content: 'policy checked' }])
  assert.equal(agent.marker, undefined)
})

test('chat continuations reject changed workspace scope without consuming or replaying the paused step', async t => {
  const f = await fixture(t)
  const item = await f.save({ definition: { ...workflow, steps: [
    { id: 'draft', kind: 'ai', deterministic: false, label: 'Draft', prompt: 'Write.' }, inputStep,
  ] } })
  const exec = { agent: f.agents.get('target') }
  const run = await f.service.modelAction('run', { id: item.id, revision: item.revision }, exec)
  f.contexts.get('target').scopeKey = 'another-workspace'
  await assert.rejects(f.service.modelAction('resume', { resume: run.resumeToken, response: 'new' }, exec), /not available/)
  assert.deepEqual(f.calls, [])
  assert.equal(f.store.read('runs', run.id).status, 'waiting')
  assert.deepEqual((await f.api('runs', { sessionId: 'target' })).runs, [])
})


test('the actual workflow_edit model tool can undo its edit with ordinary model arguments', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const exec = { agent: f.agents.get('source') }
  const read = await f.service.modelAction('read', { id: item.id }, exec)
  const tool = createWorkflowChatTools(f.service).find(tool => tool.name === 'workflow_edit')
  const edited = JSON.parse(await tool.execute({ id: item.id, revision: read.revision, sha256: read.sha256, action: 'set_when', step: 'save', when: null }, exec))
  const result = await tool.execute({ id: item.id, action: 'undo', undo: edited.undo.token }, exec)
  assert.equal(JSON.parse(result).revision, 3)
  assert.deepEqual(f.store.read('items', item.id).workflow, read.workflow)
})
