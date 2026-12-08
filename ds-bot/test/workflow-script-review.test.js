import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

async function savedScript(t, source, { executors, tools, jobs } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-review-'))
  const agent = { session: { id: 'review' }, followup(message) { this.marker = message }, whenIdle: () => new Promise(() => {}) }
  const context = { agent, sessionId: 'review', ownerKey: 'owner', scopeKey: 'scope', kind: 'agent',
    name: 'Review', cwd: home, captureSupported: true, busy: false }
  const rt = { home, ctx: { tools }, readOnly: () => undefined }
  const store = createWorkflowStore(home, rt.readOnly)
  const service = createWorkflowService(rt, { store, resolveContext: async () => context, executors, jobs })
  t.after(async () => { service.dispose(); await rm(home, { recursive: true, force: true }) })
  const ui = (action, body = {}) => service.endpoint(action, { sessionId: context.sessionId, ...body }, undefined, { localUI: true })
  const model = (action, body) => service.modelAction(action, body, { agent })
  const preview = await ui('script-preview', { title: 'Review', summary: 'Review fixture', source, args: {} })
  const item = await ui('script-save', { draftId: preview.draftId, digest: preview.digest })
  const run = () => model('run', { id: item.id, revision: item.revision })
  const preStep = () => service.preStep({ agent, messages: [agent.marker], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  function journal(id) {
    const lease = store.scripts.acquire(id)
    try { return lease.load().entries } finally { lease.release() }
  }
  return { model, ui, run, preStep, store, journal }
}

test('parallel answers bind to their displayed question and project completed rows', async t => {
  const f = await savedScript(t, 'return await Promise.all([ask.ai("a",{}),ask.ai("b",{})]);')
  const first = await f.run()
  await assert.rejects(f.model('resume', { resume: first.resumeToken, response: 'B', askId: 'b#1' }), /askId|question/i)
  await assert.rejects(f.model('resume', { resume: first.resumeToken, response: 'A' }), /askId|question/i)
  const second = await f.model('resume', { resume: first.resumeToken, response: 'A', askId: 'a#1' })
  const done = await f.model('resume', { resume: second.resumeToken, response: 'B', askId: 'b#1' })
  assert.deepEqual(done.output, ['A', 'B'])
  assert.deepEqual(done.steps.map(row => row.state), ['done', 'done'])
  assert.equal((await f.ui('list')).items[0].workflow.source, undefined)
})

test('restoring a stale wait cannot replace the journaled answer', async t => {
  const f = await savedScript(t, 'return await ask.ai("choice",{});')
  const { id } = await f.run()
  const record = f.store.read('runs', id)
  record.status = 'running'
  record.requiresInput = undefined
  record.continuation = undefined
  f.store.write('runs', record)
  const lease = f.store.scripts.acquire(id)
  try {
    // Crash boundary after committing the answer but before advancing the checkpoint.
    lease.append({ event: 'result', slot: 'choice#1', ok: true, value: 'committed answer', completion: 1, waiting: false })
  } finally { lease.release() }
  await f.ui('resume', { runId: id, response: 'continue' })
  await f.preStep()
  assert.equal((await f.ui('run-status', { runId: id })).output, 'committed answer')
  assert.equal(f.journal(id).filter(entry => entry.event === 'result').length, 1)
})

test('retrying two unknown parallel effects verifies each intent before dispatch', async t => {
  const bothStarted = Promise.withResolvers()
  const calls = []
  let unknown = true
  const f = await savedScript(t, 'return await Promise.all([step.file("one",{path:"a"}),step.file("two",{path:"b"})]);', {
    executors: () => ({ async file({ path }) {
      calls.push(path)
      if (calls.length === 2) bothStarted.resolve()
      if (unknown) { await bothStarted.promise; throw new Error('Outcome unavailable') }
      return { ok: true, output: path }
    } }),
  })
  const first = await f.run()
  assert.equal(first.status, 'needs_verification')
  unknown = false
  const retry = r => f.model('resume', { resume: r.resumeToken, verified: true, action: 'retry' })
  const second = await retry(first)
  assert.equal(second.status, 'needs_verification')
  assert.notEqual(second.requiresInput.step, first.requiresInput.step)
  assert.deepEqual(calls, ['a', 'b'])
  const done = await retry(second)
  assert.equal(done.status, 'done')
  assert.deepEqual(done.output, ['a', 'b'])
  assert.deepEqual(calls, ['a', 'b', 'a', 'b'])
})

test('batch result payloads survive in the journal without overflowing run metadata', async t => {
  const payload = 'x'.repeat(12200)
  const f = await savedScript(t, 'for(let i=0;i<90;i++) await step.file("write",{path:"out",content:"test"}); return "ok";', {
    executors: () => ({ file: async () => ({ ok: true, output: payload }) }),
  })
  const done = await f.run()
  assert.equal(done.status, 'done')
  assert.equal(done.totalSteps, 90)
  assert.equal(done.steps.every(row => row.outputTruncated && row.output.length < payload.length), true)
  const results = f.journal(done.id).filter(entry => entry.event === 'result')
  assert.equal(results.length, 90)
  assert.equal(results.every(entry => entry.value === payload), true)
})

test('cancellation protects a late tool result until the journal commits it', async t => {
  const started = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const tools = {
    get: () => ({}),
    async execute({ calls }) {
      started.resolve()
      await finished.promise
      return { results: [{ callId: calls[0].id, result: { isError: false, value: 'finished after cancellation' } }] }
    },
  }
  const f = await savedScript(t, 'return await step.file("write",{path:"out",content:"note"});', { tools })
  const pending = f.run()
  await started.promise
  const [active] = (await f.ui('runs')).runs
  try {
    const cancelled = await f.ui('cancel', { runId: active.id })
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(f.store.read('runs', active.id).cleanupPending, true)
  } finally { finished.resolve() }
  const done = await pending
  assert.equal(done.status, 'cancelled')
  assert.equal(done.cleanupPending, false)
  assert.deepEqual(f.journal(active.id).filter(entry => entry.event === 'result').map(entry => entry.value), ['finished after cancellation'])
})

test('parallel jobs with lost receipts can each be verified without losing an answered question', async t => {
  let lost = false
  const jobs = {
    async start(call, _input, { record, lease }) {
      const request = { kind: call.kind, slot: call.slot, runId: record.id, sessionId: record.sessionId,
        scopeKey: record.scopeKey, rootCallId: call.slot, callId: call.slot, jobId: call.step }
      lease.append({ event: 'tool-call', ...request })
      return { waiting: true, request }
    },
    async poll(call) {
      return lost ? { needsVerification: true, error: 'The original receipt is unavailable.' } : { waiting: true, request: call.request }
    },
  }
  const f = await savedScript(t, 'return await Promise.all([local.job("a",{}),local.job("b",{}),ask.ai("q",{})]);', { jobs })
  const first = await f.run()
  lost = true
  let run = await f.model('resume', { resume: first.resumeToken, askId: first.requiresInput.askId, response: 'answer' })
  for (let i = 0; i < 2; i++) {
    assert.equal(run.status, 'needs_verification')
    const slot = run.requiresInput.step
    run = await f.model('resume', { resume: run.resumeToken, verified: true, action: 'skip', response: slot })
    assert.ok(f.journal(run.id).some(e => e.event === 'result' && e.verified && e.slot === slot))
  }
  assert.equal(run.status, 'done')
  assert.deepEqual(run.output, ['a#1', 'b#1', 'answer'])
})

test('an oversized pure script result reports a final error without requesting side effect verification', async t => {
  const f = await savedScript(t, 'return "x".repeat(13000);')
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.match(result.error.message, /size|large|limit/i)
  assert.equal(result.requiresInput, undefined)
  assert.equal(f.journal(result.id).length, 0)
})

test('decoded answers follow the same sensitive-field policy as ordinary workflow inputs', async t => {
  const f = await savedScript(t, 'return await ask.ai("question",{});')
  const run = await f.run()
  const response = JSON.stringify({ credentials: { fixture: true }, summary: 'Synthetic fixture' })
  await assert.rejects(f.model('resume', { resume: run.resumeToken, response }), /credential|secret/i)
  assert.equal(f.store.read('runs', run.id).status, 'waiting')
  assert.equal(f.journal(run.id).filter(e => e.event === 'result').length, 0)
  const done = await f.model('resume', { resume: run.resumeToken, response: '{"summary":"reviewed"}' })
  assert.deepEqual(done.output, { summary: 'reviewed' })
})
