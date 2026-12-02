import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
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

test('passes ordinary and empty pre-step input to the existing session hooks unchanged', async t => {
  const { service, agents, calls } = await fixture(t)
  const agent = agents.get('target')
  const messages = [{ id: 'ordinary-message', source: { kind: 'user' } }]
  const next = async () => ({ kind: 'enter', messages })
  assert.deepEqual(await service.preStep({ agent }, next), { kind: 'enter', messages })
  assert.deepEqual(await service.preStep({ agent, messages }, next), { kind: 'enter', messages })
  assert.deepEqual(calls, [])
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
