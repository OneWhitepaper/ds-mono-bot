import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'
import { createWorkflowChatTools } from '../src/host/workflows/chat-tools.js'
import { createWorkflowImportManifest } from '../src/host/workflows/script-import.js'

const source = 'const text = await ask.ai("draft", {prompt: "Write the note"}); await step.file("save", {path: "note.txt", content: text}); return text;'
const allowed = { localUI: true }

async function fixture(t, extras = {}) {
  const home = await mkdtemp(join(tmpdir(), 'momo-script-service-'))
  const calls = []
  const contexts = new Map()
  for (const id of ['owner', 'other']) {
    const agent = { session: { id }, followup(message) { this.marker = message }, whenIdle: () => new Promise(() => {}) }
    contexts.set(id, { agent, sessionId: id, ownerKey: `agent:${id}`, scopeKey: `scope:${id}`, kind: 'agent', name: id, cwd: home, captureSupported: true, busy: false })
  }
  const rt = { home, readOnly: () => undefined, ctx: extras.ctx, onSessionReleased: extras.onSessionReleased }
  const store = createWorkflowStore(home, rt.readOnly)
  const options = {
    store, jobs: extras.jobs,
    resolveContext: async id => {
      if (!contexts.has(id)) throw new Error('Missing fixture context')
      return contexts.get(id)
    },
    executors: (_rt, deps) => ({
      async file(input) {
        await deps.resolveTarget(input.signal)
        deps.beforeDispatch()
        calls.push(input.path)
        await writeFile(join(home, input.path), input.content)
        await extras.afterFile?.(input)
        return { ok: true, output: { path: input.path } }
      },
    }),
  }
  const service = createWorkflowService(rt, options)
  const api = (action, body) => service.endpoint(action, { sessionId: 'owner', ...body }, undefined, allowed)
  const draft = changes => api('script-preview', { title: 'Save note', summary: 'Draft and save a note', source, args: {}, ...changes })
  const save = async changes => {
    const preview = await draft(changes)
    return api('script-save', { draftId: preview.draftId, digest: preview.digest, title: preview.title })
  }
  const exec = { agent: contexts.get('owner').agent }
  t.after(async () => { service.dispose(); await rm(home, { recursive: true, force: true }) })
  return { home, calls, contexts, rt, store, service, options, api, draft, save, exec }
}

test('import review creates a confirmed copy owned by the current conversation', async t => {
  const f = await fixture(t)
  f.rt.state = { agents: {} }
  const original = { version: 2, id: randomUUID(), title: 'Imported script', revision: 1, status: 'active', updatedAt: 1, createdAt: 1,
    workflow: { version: 1, kind: 'script', summary: 'Imported automation', source: 'return 7;', args: {}, runtime: { name: 'psychoscript', version: '0.12.0' } },
    source: { kind: 'agent', ownerKey: `agent:${randomUUID()}`, sessionId: 'previous', scopeKey: 'previous' } }
  f.store.write('items', original, { create: true })
  const manifest = createWorkflowImportManifest(f.home)
  await writeFile(join(f.home, 'imported.json'), JSON.stringify({ workflowImport: manifest }))
  const list = await f.api('list', {})
  assert.equal(list.items.length, 0)
  assert.equal(list.imports[0].id, original.id)
  await assert.rejects(f.api('import-preview', { manifestId: randomUUID(), id: original.id }), /available/)
  const draft = await f.api('import-preview', { manifestId: manifest.manifestId, id: original.id })
  assert.equal(draft.workflow.source, 'return 7;')
  const saved = await f.api('script-save', { draftId: draft.draftId, digest: draft.digest })
  assert.notEqual(saved.id, original.id)
  assert.equal(f.store.read('items', saved.id).source.ownerKey, 'agent:owner')
  assert.equal(f.store.read('items', saved.id).provenance.kind, 'imported-script')
  assert.equal(f.store.read('items', original.id).source.ownerKey, original.source.ownerKey)
})

test('full journal history is local and owner-bound, including read-only inspection', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const first = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  const page = await f.api('run-events', { runId: first.id, limit: 1 })
  assert.equal(page.events[0].event, 'intent')
  assert.equal(page.nextCursor, 1)
  const next = await f.api('run-events', { runId: first.id, cursor: page.nextCursor })
  assert.equal(next.events[0].event, 'waiting')
  assert.equal(next.events[0].request.prompt, 'Write the note')
  await assert.rejects(f.api('run-events', { sessionId: 'other', runId: first.id }), /available/)
  await assert.rejects(f.service.endpoint('run-events', { sessionId: 'owner', runId: first.id }, undefined, { remote: true }), /locally/)
  f.rt.readOnly = () => 'Read-only test'
  assert.equal((await f.api('run-events', { runId: first.id })).events.length, 2)
})

test('using a verified unknown result requires a value before changing the run', async t => {
  const f = await fixture(t, { afterFile() { throw new Error('Unknown after dispatch') } })
  const item = await f.save({ source: 'return await step.file("write",{path:"done.txt",content:"once"});' })
  const waiting = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(waiting.status, 'needs_verification')
  await assert.rejects(f.api('resume', { runId: waiting.id, action: 'skip', verified: true }), /result/)
  assert.equal((await f.api('run-status', { runId: waiting.id })).status, 'needs_verification')
  const done = await f.service.modelAction('resume', { resume: waiting.resumeToken, action: 'skip', verified: true, response: '{"path":"done.txt"}' }, f.exec)
  assert.equal(done.status, 'done')
  assert.deepEqual(done.output, { path: 'done.txt' })
  assert.equal(f.calls.length, 1)
})

test('the current model can retrieve a full large question with its continuation token', async t => {
  const f = await fixture(t)
  const item = await f.save({ source: 'return await ask.ai("question",{prompt:"p".repeat(20000),input:"i".repeat(20000)});' })
  const run = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(run.requiresInput.promptTruncated, true)
  const question = await f.service.modelAction('read', { resume: run.resumeToken, askId: run.requiresInput.askId }, f.exec)
  assert.equal(question.request.prompt.length, 20000)
  assert.equal(question.request.input.length, 20000)
  await assert.rejects(f.service.modelAction('read', { resume: run.resumeToken, askId: 'other#1' }, f.exec), /question/)
  await assert.rejects(f.service.modelAction('read', { resume: run.resumeToken, askId: run.requiresInput.askId }, { agent: f.contexts.get('other').agent }), /available/)
})

test('decision waits preserve literal text cases and reject an empty choice list', async t => {
  const f = await fixture(t)
  let item = await f.save({ source: 'return await ask.decide("choice",{cases:["1","true"]});' })
  const run = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  const done = await f.service.modelAction('resume', { resume: run.resumeToken, askId: run.requiresInput.askId, response: '1' }, f.exec)
  assert.equal(done.status, 'done')
  assert.equal(done.output, '1')
  item = await f.save({ source: 'return await ask.decide("choice",{cases:[]});' })
  const invalid = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(invalid.status, 'failed')
  assert.match(invalid.error.message, /decision|choices/)
})

test('preview reports literal unavailable capabilities without executing them', async t => {
  const f = await fixture(t)
  const draft = await f.draft({ source: 'await local["job"]("job",{shell:"pwsh",command:"echo test"}); return await step.app("app",{app:"missing",tool:"mcp__missing__call"});' })
  assert.equal(draft.jobCapability.available, false)
  assert.ok(draft.missingCapabilities.some(reason => reason.includes('missing/mcp__missing__call')))
  assert.deepEqual(f.calls, [])
})

test('script preview is bound to exact content and owner, and confirmed scripts join the existing library', async t => {
  const f = await fixture(t)
  const preview = await f.draft()
  assert.equal(preview.workflow.kind, 'script')
  assert.deepEqual(f.store.list('items'), [])
  await assert.rejects(f.api('script-save', { draftId: preview.draftId, digest: 'changed' }), /changed|preview|content/i)
  await assert.rejects(f.api('script-save', { sessionId: 'other', draftId: preview.draftId, digest: preview.digest }), /source|preview|conversation/i)
  const item = await f.api('script-save', { draftId: preview.draftId, digest: preview.digest, title: preview.title })
  assert.equal(item.workflow.source, source)
  assert.equal(f.store.read('items', item.id).version, 2)
  assert.equal((await f.api('list', {})).items[0].id, item.id)
  assert.equal((await f.api('list', { sessionId: 'other' })).items.length, 0)
  await assert.rejects(f.api('script-save', { draftId: preview.draftId, digest: preview.digest }), /expired|preview/i)
})

test('empty library accepts model proposal but only local confirmation saves it', async t => {
  const f = await fixture(t)
  const proposal = await f.service.modelAction('propose', { title: 'Save note', summary: 'Draft and save', source, args: {} }, f.exec)
  assert.equal(proposal.workflow.kind, 'script')
  assert.equal(f.store.list('items').length, 0)
  assert.equal((await f.api('runs', {})).drafts[0].draftId, proposal.draftId)
  await assert.rejects(f.service.modelAction('script-save', { draftId: proposal.draftId, digest: proposal.digest }, f.exec), /available|confirmation|local/i)
})

test('the actual proposal model tool creates a reviewable draft in an empty library', async t => {
  const f = await fixture(t)
  const tool = createWorkflowChatTools(f.service).find(item => item.name === 'propose_workflow')
  assert.ok(tool, 'the proposal tool must be discoverable before the first workflow exists')
  const result = JSON.parse(await tool.execute({ title: 'Save note', summary: 'Draft and save', source, args: {} }, f.exec))
  assert.equal(result.workflow.source, source)
  assert.equal((await f.api('runs', {})).drafts[0].draftId, result.draftId)
  assert.equal(f.store.list('items').length, 0)
})

test('script model handback resumes after a service restart and writes its actual result once', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const first = await f.service.modelAction('run', { id: item.id, revision: item.revision }, f.exec)
  assert.equal(first.status, 'waiting')
  assert.equal(first.requiresInput.type, 'ai_step')
  assert.deepEqual(f.calls, [])
  f.service.dispose()
  const restarted = createWorkflowService(f.rt, f.options)
  t.after(() => restarted.dispose())
  const done = await restarted.modelAction('resume', { resume: first.resumeToken, response: 'A real saved note' }, f.exec)
  assert.equal(done.status, 'done')
  assert.equal(await readFile(join(f.home, 'note.txt'), 'utf8'), 'A real saved note')
  assert.deepEqual(f.calls, ['note.txt'])
  await assert.rejects(restarted.modelAction('resume', { resume: first.resumeToken, response: 'Duplicate' }, f.exec), /expired|available|waiting/i)
  assert.deepEqual(f.calls, ['note.txt'])
})

test('library script uses the existing queued Agent turn and source revision remains fixed', async t => {
  const f = await fixture(t)
  const item = await f.save({ source: 'await step.file("save", {path:"note.txt", content:"first"}); return "first";' })
  const run = await f.api('run', { id: item.id, revision: item.revision })
  const preview = await f.api('script-edit-preview', { id: item.id, revision: item.revision, summary: item.workflow.summary, args: {}, source: 'return "second";' })
  const edited = await f.api('script-save', { draftId: preview.draftId, digest: preview.digest, title: item.title })
  assert.equal(edited.revision, 2)
  const agent = f.exec.agent
  await f.service.preStep({ agent, messages: [agent.marker], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const done = await f.api('run-status', { runId: run.id })
  assert.equal(done.status, 'done')
  assert.equal(done.revision, 1)
  assert.equal(await readFile(join(f.home, 'note.txt'), 'utf8'), 'first')
})

test('script edits cannot bypass draft confirmation through the legacy edit route', async t => {
  const f = await fixture(t)
  const item = await f.save()
  await assert.rejects(f.api('edit', { id: item.id, revision: 1, workflow: { ...item.workflow, source: 'return "unapproved";' } }), /preview|confirm/i)
  assert.equal(f.store.read('items', item.id).workflow.source, source)
})

test('script preview compiles in isolation and rejects invalid or unavailable execution APIs', async t => {
  const f = await fixture(t)
  await assert.rejects(f.draft({ source: 'await step.file(' }), /syntax|compile|parse|unexpected|invalid/i)
  await assert.rejects(f.draft({ source: 'return process.env;' }), /process|global|unsupported|available/i)
  await assert.rejects(f.draft({ source: 'return await vm.job("remote", {});' }), /vm|global|unsupported|available/i)
  assert.deepEqual(f.store.list('items'), [])
})

test('script waits reject changed workspace scope and preserve the original wait', async t => {
  const f = await fixture(t)
  const item = await f.save()
  const first = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  f.contexts.get('owner').scopeKey = 'changed'
  await assert.rejects(f.service.modelAction('resume', { resume: first.resumeToken, response: 'wrong folder' }, f.exec), /available|workspace/i)
  assert.equal(f.store.read('runs', first.id).status, 'waiting')
  assert.deepEqual(f.calls, [])
})

test('unknown file outcomes require verification and a verified retry can reach a later wait and resume', async t => {
  let fail = true
  const f = await fixture(t, { afterFile: () => {
    if (fail) { fail = false; throw new Error('The writer lost its completion receipt') }
  } })
  const item = await f.save({ source: 'await step.file("write", {path:"note.txt", content:"one"}); return await ask.ai("review", {prompt:"Review the note"});' })
  const first = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(first.status, 'needs_verification')
  assert.equal(first.requiresInput.type, 'verification')
  await assert.rejects(f.service.modelAction('resume', { resume: first.resumeToken, response: 'again' }, f.exec), /Verify/)
  const retried = await f.service.modelAction('resume', { resume: first.resumeToken, verified: true, action: 'retry' }, f.exec)
  assert.equal(retried.status, 'waiting')
  assert.equal(retried.requiresInput.type, 'ai_step')
  const done = await f.service.modelAction('resume', { resume: retried.resumeToken, response: 'Reviewed' }, f.exec)
  assert.equal(done.status, 'done')
  assert.deepEqual(f.calls, ['note.txt', 'note.txt'])
})

test('cancelling an active script preserves its late result until the tool settles', async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = await fixture(t, { afterFile: async () => { entered.resolve(); await release.promise } })
  const item = await f.save({ source: 'await step.file("write", {path:"note.txt", content:"one"}); return "done";' })
  const running = f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  await entered.promise
  const record = f.store.list('runs')[0]
  const cancelled = await f.api('cancel', { runId: record.id })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.cleanupPending, true)
  release.resolve()
  const settled = await running
  assert.equal(settled.status, 'cancelled')
  assert.equal(settled.cleanupPending, false)
  assert.equal(settled.steps[0].state, 'done')
  assert.equal(await readFile(join(f.home, 'note.txt'), 'utf8'), 'one')
})

function jobHarness() {
  const events = new Set()
  const info = { starts: 0, kills: 0, state: 'running' }
  const jobs = {
    async start(call, input, { record, lease }) {
      info.starts++
      const request = { kind: call.kind, slot: call.slot, runId: record.id, sessionId: record.sessionId, jobId: 'job-1', rootCallId: 'r1', callId: 'c1' }
      lease.append({ event: 'tool-call', ...request })
      return { waiting: true, request }
    },
    async poll(wait) {
      if (info.state === 'running') return { waiting: true, request: wait.request ?? wait }
      if (info.state === 'killed') return { ok: false, control: true, status: 'killed', error: 'stopped' }
      return { ok: true, output: { stdout: 'finished', exitCode: 0 } }
    },
    async cancel(wait) { info.kills++; return this.poll(wait) },
  }
  const ctx = { get: name => name === 'jobs' ? { events: { subscribe: (_, cb) => { events.add(cb); return () => events.delete(cb) } } } : undefined }
  return { ctx, jobs, info, settle(state) { info.state = state; for (const fn of events) fn({ type: 'settled', job: { id: 'job-1', owner: 'owner' } }) }, events }
}

const waitFor = async test => {
  for (let i = 0; i < 150; i++) { if (test()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.fail('The job continuation did not arrive')
}

test('a tracked local job resumes in its original Agent turn once, without a model-provided job answer', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  const item = await f.save({ source: 'const result = await local.job("work", {command:"command"}); await step.file("save",{path:"result",content:result.stdout}); return result.stdout' })
  const run = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(run.status, 'waiting')
  assert.equal(run.requiresInput.type, 'job')
  await assert.rejects(f.api('resume', { runId: run.id, response: 'forged result' }))
  h.settle('done'); h.settle('done')
  await waitFor(() => f.exec.agent.marker)
  const result = await f.service.preStep({ agent: f.exec.agent, messages: [f.exec.agent.marker] }, async () => ({ kind: 'enter', messages: [] }))
  assert.match(result.messages.at(-1).content[0].text, /finished/)
  assert.equal((await f.api('run-status', { runId: run.id })).status, 'done')
  assert.deepEqual(f.calls, ['result'])
  assert.equal(h.info.starts, 1)
  f.service.dispose()
  assert.equal(h.events.size, 0)
})

test('cancelling a waiting job retains cleanup until the public settlement arrives', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  const item = await f.save({ source: 'return await local.job("work",{command:"command"})' })
  const run = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal((await f.api('cancel', { runId: run.id })).cleanupPending, true)
  assert.ok(h.info.kills)
  h.settle('killed')
  await waitFor(() => f.store.read('runs', run.id).cleanupPending === false)
  assert.equal(f.store.read('runs', run.id).status, 'cancelled')
})

test('a control denial cannot be caught by the workflow program', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  h.jobs.start = async () => ({ ok:false, control:true, error:'Policy refused' })
  const item = await f.save({ source: 'try {await local.job("work",{command:"command"})}catch(e){} await step.file("save",{path:"bad",content:"bad"})' })
  const run = await f.service.modelAction('run', { id:item.id, revision:1 }, f.exec)
  assert.equal(run.status, 'failed')
  assert.deepEqual(f.calls, [])
})

test('Promise.race keeps its completed output while the remaining job settles', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  const item = await f.save({ source: 'return await Promise.race([local.job("slow",{command:"command"}),step.file("first",{path:"won",content:"won"})])' })
  const run = await f.service.modelAction('run', { id: item.id, revision: 1 }, f.exec)
  assert.equal(run.status,'done')
  assert.deepEqual(run.output,{path:'won'})
  assert.equal(run.cleanupPending,true)
  h.settle('done')
  await waitFor(() => !f.store.read('runs', run.id).cleanupPending)
  const complete = await f.api('run-status',{runId:run.id})
  assert.equal(complete.status,'done')
  assert.deepEqual(complete.output,{path:'won'})
  assert.equal(complete.steps.find(row => row.kind === 'local.job').state,'done')
  assert.equal(h.info.kills,0)
})

test('after a restart a committed tool identity recovers an existing job before replay', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  const item = await f.save({ source: 'const j=await local.job("work",{command:"command"}); return j.stdout' })
  const started = await f.service.modelAction('run', { id:item.id, revision:1 }, f.exec)
  assert.equal(started.status,'waiting')
  f.service.dispose()
  const old = f.store.read('runs', started.id)
  const crashed = { ...old, id: crypto.randomUUID(), writeSequence:undefined, generation:0, checkpointRef:undefined, status:'running',
    state:{ ...old.state, waiting:undefined, results:{'work#1':{kind:'local.job',state:'running'} } },
    cleanupPending:true, jobSlots:{}, inFlight:'work#1', inFlightCalls:{'work#1':true}, requiresInput:undefined }
  const entries = f.store.scripts.inspect(old.id).entries
  f.store.write('runs', crashed, {create:true})
  const lease = f.store.scripts.acquire(crashed.id)
  try {
    for (const entry of entries.filter(e=>e.event==='intent'||e.event==='tool-call')) lease.append({...entry,...(entry.runId?{runId:crashed.id}:{})})
  } finally { lease.release() }
  old.status = 'cancelled'
  old.cleanupPending = false
  f.store.write('runs',old)
  h.info.state='done'
  const resumed = createWorkflowService(f.rt, f.options)
  t.after(()=>resumed.dispose())
  await waitFor(()=>f.exec.agent.marker)
  await resumed.preStep({agent:f.exec.agent,messages:[f.exec.agent.marker]},async()=>({kind:'enter',messages:[]}))
  assert.equal(f.store.read('runs',crashed.id).output,'finished')
  assert.equal(h.info.starts,1)
})

test('archiving the owning Agent stops its recorded job and settles cleanup without a new turn', async t => {
  const h = jobHarness()
  let release
  h.onSessionReleased = listener => { release = listener; return () => { release = undefined } }
  const f = await fixture(t, h)
  const item = await f.save({ source: 'await local.job("work",{command:"command"}); return await step.file("bad",{path:"bad",content:"bad"})' })
  const run = await f.service.modelAction('run', {id:item.id,revision:1}, f.exec)
  f.contexts.delete('owner')
  release('owner',{agent:f.exec.agent, reason:'archived'})
  await waitFor(()=>h.info.kills>0)
  assert.equal(f.store.read('runs',run.id).status,'cancelled')
  h.settle('killed')
  await waitFor(()=>!f.store.read('runs',run.id).cleanupPending)
  assert.deepEqual(f.calls,[])
  assert.equal(f.exec.agent.marker,undefined)
})

test('parallel unknown jobs commit the displayed answer and each verified slot before the next verification', async t => {
  const h = jobHarness(), f = await fixture(t, h)
  const item = await f.save({ source: 'return await Promise.all([local.job("one",{command:"a"}),local.job("two",{command:"b"}),ask.ai("answer",{prompt:"Which?"})])' })
  const run = await f.service.modelAction('run',{id:item.id,revision:1},f.exec)
  assert.equal(run.requiresInput.type,'ai_step')
  h.jobs.poll=async()=>({ok:false,control:true,needsVerification:true,error:'The original job is missing'})
  const one=await f.service.modelAction('resume',{resume:run.resumeToken,askId:run.requiresInput.askId,response:'saved answer'},f.exec)
  assert.equal(one.requiresInput.step,'one#1')
  const two=await f.service.modelAction('resume',{resume:one.resumeToken,verified:true,action:'skip',response:'result one'},f.exec)
  assert.equal(two.requiresInput.step,'two#1')
  const final=await f.service.modelAction('resume',{resume:two.resumeToken,verified:true,action:'skip',response:'result two'},f.exec)
  assert.equal(final.status,'done')
  assert.deepEqual(final.output,['result one','result two','saved answer'])
  assert.equal(h.info.starts,2)
})

test('an oversized final value fails deterministically without a verification prompt', async t => {
  const f=await fixture(t)
  const item=await f.save({source:'return "x".repeat(13000)'})
  const run=await f.service.modelAction('run',{id:item.id,revision:1},f.exec)
  assert.equal(run.status,'failed')
  assert.equal(run.requiresInput,undefined)
  assert.equal(run.cleanupPending,false)
})
