import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

async function script(t, source, executors) {
  const home = await mkdtemp(join(tmpdir(), 'momo-script-final-'))
  const rt = { home, ctx: {}, readOnly: () => undefined }
  const store = createWorkflowStore(home, rt.readOnly)
  const agent = { session: { id: 'review' } }
  const context = { agent, ownerKey: 'owner', scopeKey: 'scope', sessionId: 'review', kind: 'agent',
    name: 'Owner', cwd: home, captureSupported: true, busy: false }
  const service = createWorkflowService(rt, { store, resolveContext: async () => context, executors })
  t.after(async () => { service.dispose(); await rm(home, { recursive: true, force: true }) })
  const ui = (action, body) => service.endpoint(action, { sessionId: 'review', ...body }, undefined, { localUI: true })
  const model = (action, body) => service.modelAction(action, body, { agent })
  const preview = await ui('script-preview', { title: 'Review', summary: 'Fixture', args: {}, source })
  const item = await ui('script-save', { draftId: preview.draftId, digest: preview.digest })
  return {
    store, run: () => model('run', { id: item.id, revision: item.revision }),
    answer: (waiting, response) => model('resume', { resume: waiting.resumeToken, askId: waiting.requiresInput.askId, response }),
  }
}

test('large parallel prompts remain in authenticated history while every wait resumes', async t => {
  const f = await script(t, 'const pending=[]; for(let i=0;i<7;i++) pending.push(ask.ai("question"+i,{prompt:"x".repeat(160000)})); return await Promise.all(pending);')
  let run = await f.run()
  assert.equal(run.status, 'waiting')
  assert.equal(run.requiresInput.promptTruncated, true)
  const record = f.store.read('runs', run.id)
  assert.equal(Object.hasOwn(record.state.waiting.asks[0], 'request'), false)
  const journal = f.store.scripts.inspect(run.id).entries
  assert.equal(journal.filter(entry => entry.event === 'waiting' && entry.request.prompt.length === 160000).length, 7)
  for (let i = 0; i < 7; i++) run = await f.answer(run, 'answer ' + i)
  assert.equal(run.status, 'done')
  assert.equal(run.output[6], 'answer 6')
})

test('exact decision labels survive handback and an empty decision fails before waiting', async t => {
  const f = await script(t, 'return await ask.decide("pick",{cases:["true","1"]});')
  const completed = await f.answer(await f.run(), '1')
  assert.equal(completed.status, 'done')
  assert.equal(completed.output, '1')
  const other = await script(t, 'return await ask.decide("pick",{cases:[]});')
  const failed = await other.run()
  assert.equal(failed.status, 'failed')
  assert.ok(!other.store.scripts.inspect(failed.id).entries.some(entry => entry.event === 'waiting'))
})

test('completed large host inputs stay on disk when resuming a small checkpoint', async t => {
  let calls = 0
  const f = await script(t, 'const data="a".repeat(190000);for(let i=0;i<90;i++)await step.file("write",{path:"p",content:data});return await ask.ai("confirm",{});',
    () => ({ file: async () => { calls++; return { ok: true, output: 'saved' } } }))
  const wait = await f.run()
  assert.equal(wait.status, 'waiting')
  assert.equal(calls, 90)
  const done = await f.answer(wait, 'complete')
  assert.equal(done.status, 'done')
  assert.equal(calls, 90)
  assert.equal(done.output, 'complete')
})

test('completed continuations release their unused crash-time reservation', async t => {
  const f = await script(t, 'for(let i=0;i<3;i++) await ask.ai("question",{}); return 1;')
  const start = performance.now()
  let run = await f.run()
  for (let i = 0; i < 3; i++) run = await f.answer(run, 'answer')
  const wallMs = Math.ceil(performance.now() - start)
  const record = f.store.read('runs', run.id)
  assert.equal(run.status, 'done')
  assert.equal(record.calls, 3)
  assert.ok(record.activeMs <= wallMs + 8, `Charged ${record.activeMs} ms during ${wallMs} ms elapsed.`)
  assert.ok(record.replayMs <= record.activeMs)
})
