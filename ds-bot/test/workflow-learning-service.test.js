import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

const text = value => [{ type: 'text', text: value }]

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-learning-service-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let at = 1_000
  let fixed = false
  let logNative = false
  let seq = 0
  const events = []
  const dispatched = []
  const bot = { id: 'owner', name: 'Owner', sessionId: 'conversation' }
  const agent = { status: 'idle', session: { id: 'conversation', header: { id: 'conversation', cwd: home } }, inbox: { nextStep: [], nextTurn: [], remove() {} }, followup: marker => { agent.marker = marker }, whenIdle: () => new Promise(() => {}) }
  const rt = {
    home, state: { bots: { owner: bot }, agents: {}, rooms: {}, prefs: {} }, live: new Map(),
    chatOwners: new Map([['conversation', 'owner']]), taskOwners: new Map(), groupOwners: new Map(), pastOwners: new Map(),
    load: async () => {}, readOnly: () => undefined, botOf: id => id === bot.id ? bot : undefined,
    resolveAgent: async id => id === agent.session.id ? agent : undefined, sessionFolder: session => session.header.cwd,
    ctx: { workspaceRegistry: { archivedSessionIds: [] }, get: name => name === 'agents' ? { get: id => id === agent.session.id ? agent : undefined } : undefined },
    sessionEndpoint: async (_action, body) => {
      const eligible = events.filter(event => (body.beforeSeq === undefined || event.seq < body.beforeSeq) && (body.throughSeq === undefined || event.seq <= body.throughSeq))
      const page = eligible.slice(-4)
      return { cursor: events.at(-1).seq, records: page.map(event => ({ type: 'event', event })), hasMore: eligible.length > page.length }
    },
  }
  const append = (type, data, time) => events.push({ seq: ++seq, type, data, time })
  Object.defineProperty(agent.session, 'seq', { get: () => seq + 1 })
  const recordedTurn = (turn, start, finish, writes, kind = 'completed') => {
    append('turn/start', { turn }, start)
    append('user/message', { source: { kind: 'user' }, content: text('Prepare the report by writing setup.txt and config.txt') }, start + 1)
    for (const [path, content] of writes) {
      const callId = `call-${seq}`
      append('tool/call', { callId, name: 'write', arguments: JSON.stringify({ file_path: path, content }) }, start + seq)
      append('tool/result', { message: { toolCallId: callId, content: text(`Wrote ${path}`) } }, start + seq)
    }
    append('turn/end', { turn, reason: { kind } }, finish)
  }
  recordedTurn(1, 100, 700, [['source.txt', 'source'], ['report.txt', 'report']])
  const service = createWorkflowService(rt, { now: () => at, executors: (_runtime, deps) => ({ file: async input => {
    await deps.resolveTarget(input.signal)
    deps.beforeDispatch()
    dispatched.push(input.path)
    const callId = `native-${seq}`
    if (logNative) append('tool/call', { callId, name: 'write', arguments: JSON.stringify({ file_path: input.path, content: input.content }) }, at)
    if (input.path === 'report.txt' && !fixed) {
      if (logNative) append('tool/result', { message: { toolCallId: callId, isError: true, content: text('The report setup is missing') } }, at)
      return { ok: false, error: 'The report setup is missing' }
    }
    if (logNative) append('tool/result', { message: { toolCallId: callId, content: text(`Wrote ${input.path}`) } }, at)
    return { ok: true, output: input.path }
  } }) })
  t.after(() => service.dispose())
  const api = (action, body) => service.endpoint(action, { sessionId: agent.session.id, ...body }, undefined, { localUI: true })
  const flush = async turn => {
    rt.live.set(agent.session.id, { turn })
    try { await service.preStep({ agent, messages: [agent.marker], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] })) } finally { rt.live.clear() }
  }
  return { service, api, flush, dispatched, recordedTurn, rt, agent, append, store: createWorkflowStore(home, rt.readOnly), setNow: value => { at = value }, fix: () => { fixed = true }, logNative: () => { logNative = true } }
}

test('public DSH correction capture closes the failed-run, resume, learned-fix, replay and undo loop', async t => {
  const f = await fixture(t)
  const workflow = { version: 1, summary: 'Prepare a report', args: {}, steps: [
    { id: 'fetch', kind: 'file', label: 'Fetch', path: 'source.txt', content: 'source' },
    { id: 'convert', kind: 'file', label: 'Convert', path: 'report.txt', content: 'report' },
    { id: 'archive', kind: 'file', label: 'Archive', path: 'archive.txt', content: { $step: 'convert' } },
  ] }
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId, workflow })
  assert.deepEqual((await f.api('runs', {})).changes.map(change => change.undo), [saved.undo])
  f.setNow(2_000)
  const run = await f.api('run', { id: saved.id, revision: saved.revision })
  await f.flush(2)
  const failed = await f.api('run-status', { runId: run.id })
  assert.equal(failed.status, 'needs_verification')
  assert.deepEqual(failed.learning, { fix: { step: 'convert' } })
  f.recordedTurn(2, 1_000, 2_100, [], 'error')
  f.recordedTurn(3, 3_000, 3_500, [['setup.txt', 'setup'], ['config.txt', 'configuration']])
  f.fix()
  f.setNow(4_000)
  await f.api('resume', { runId: run.id, verified: true, action: 'retry' })
  await f.flush(4)
  f.recordedTurn(4, 4_000, 4_500, [['report.txt', 'report'], ['archive.txt', 'archive']])
  const completed = await f.api('run-status', { runId: run.id })
  assert.equal(completed.status, 'done')
  assert.deepEqual(f.dispatched, ['source.txt', 'report.txt', 'report.txt', 'archive.txt'])
  f.setNow(5_000)
  const correction = await f.api('fix-preview', { id: saved.id, revision: saved.revision, runId: run.id })
  assert.equal(correction.source.turn, 3)
  assert.deepEqual(correction.workflow.steps.map(step => step.path), ['setup.txt', 'config.txt'])
  const learned = await f.api('keep-fix', { id: saved.id, revision: saved.revision, runId: run.id, draftId: correction.draftId })
  const changes = (await f.api('runs', {})).changes
  assert.equal(changes.length, 2)
  assert.deepEqual(changes[0], { id: learned.id, title: learned.title, revision: learned.revision, undo: learned.undo, at: 5_000, turn: undefined })
  assert.deepEqual(changes[1].undo, saved.undo)
  const rerun = await f.api('run', { id: learned.id, revision: learned.revision })
  await f.flush(5)
  assert.equal((await f.api('run-status', { runId: rerun.id })).status, 'done')
  assert.deepEqual(f.dispatched.slice(4), ['source.txt', 'setup.txt', 'config.txt', 'report.txt', 'archive.txt'])
  const restored = await f.api('undo', { token: learned.undo.token })
  assert.deepEqual(restored.workflow, workflow)
})

test('public DSH correction capture closes missing-case learning and replays the saved path', async t => {
  const f = await fixture(t)
  f.fix()
  const workflow = { version: 1, summary: 'Select a report path', args: {}, steps: [
    { id: 'choose', kind: 'decide', label: 'Choose path', prompt: 'Which report?', cases: ['known', 'new'] },
    { id: 'known', kind: 'file', label: 'Known', path: 'known.txt', content: 'known', when: { $step: 'choose', path: 'case', op: 'eq', value: 'known' } },
    { id: 'end', kind: 'file', label: 'Finish', path: 'end.txt', content: 'done' },
  ] }
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId, workflow })
  f.setNow(2_000)
  const run = await f.api('run', { id: saved.id, revision: saved.revision })
  await f.flush(2)
  assert.equal((await f.api('run-status', { runId: run.id })).requiresInput.type, 'decide')
  f.setNow(3_000)
  await f.api('resume', { runId: run.id, response: 'new' })
  await f.flush(3)
  const missing = await f.api('run-status', { runId: run.id })
  assert.equal(missing.requiresInput.type, 'missing_case')
  assert.deepEqual(missing.learning, { path: { decide: 'choose', case: 'new' } })
  f.recordedTurn(2, 1_000, 2_100, [])
  f.recordedTurn(3, 2_500, 3_100, [])
  f.recordedTurn(4, 4_000, 4_500, [['setup.txt', 'setup'], ['config.txt', 'configuration']])
  f.setNow(5_000)
  await f.api('resume', { runId: run.id, response: 'Created the setup and configuration.' })
  await f.flush(5)
  f.recordedTurn(5, 5_000, 5_500, [['end.txt', 'done']])
  assert.equal((await f.api('run-status', { runId: run.id })).status, 'done')
  f.setNow(6_000)
  const correction = await f.api('path-preview', { id: saved.id, revision: saved.revision, runId: run.id })
  assert.equal(correction.source.turn, 4)
  assert.equal(correction.case, 'new')
  const learned = await f.api('add-path', { id: saved.id, revision: saved.revision, runId: run.id, draftId: correction.draftId })
  const changes = (await f.api('runs', {})).changes
  assert.equal(changes.length, 2)
  assert.deepEqual(changes[0], { id: learned.id, title: learned.title, revision: learned.revision, undo: learned.undo, at: 6_000, turn: undefined })
  assert.deepEqual(changes[1].undo, saved.undo)
  const rerun = await f.api('run', { id: learned.id, revision: learned.revision })
  await f.flush(6)
  f.setNow(7_000)
  await f.api('resume', { runId: rerun.id, response: 'new' })
  await f.flush(7)
  assert.equal((await f.api('run-status', { runId: rerun.id })).status, 'done')
  assert.deepEqual(f.dispatched, ['end.txt', 'setup.txt', 'config.txt', 'end.txt'])
  const restored = await f.api('undo', { undo: learned.undo })
  assert.deepEqual(restored.workflow, workflow)
})

test('same-turn model correction learns only completed actions between authoritative stop and resume offsets', async t => {
  const f = await fixture(t)
  const workflow = { version: 1, summary: 'Prepare a report', args: {}, steps: [
    { id: 'fetch', kind: 'file', label: 'Fetch', path: 'source.txt', content: 'source' },
    { id: 'convert', kind: 'file', label: 'Convert', path: 'report.txt', content: 'report' },
  ] }
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId, workflow })
  f.setNow(2_000)
  f.logNative()
  f.rt.live.set('conversation', { turn: 2 })
  f.append('turn/start', { turn: 2 }, 2_000)
  f.append('user/message', { source: { kind: 'user' }, content: text('Run the report and repair its setup if necessary') }, 2_001)
  f.append('tool/call', { callId: 'workflow-run', name: 'run_workflow', arguments: JSON.stringify({ id: saved.id, revision: saved.revision }) }, 2_002)
  const exec = { agent: f.agent, signal: new AbortController().signal }
  const run = await f.service.modelAction('run', { id: saved.id, revision: saved.revision }, exec)
  assert.equal(run.status, 'needs_verification')
  f.append('tool/result', { message: { toolCallId: 'workflow-run', content: text('The workflow stopped') } }, 2_100)
  f.setNow(3_000)
  for (const [callId, path] of [['setup', 'setup.txt'], ['config', 'config.txt']]) {
    f.append('tool/call', { callId, name: 'write', arguments: JSON.stringify({ file_path: path, content: 'correction' }) }, 3_000)
    f.append('tool/result', { message: { toolCallId: callId, content: text(`Wrote ${path}`) } }, 3_100)
  }
  await assert.rejects(f.api('fix-preview', { id: saved.id, revision: saved.revision, runId: run.id, turn: 2 }), /completed|turn|correction/i)
  f.fix()
  f.setNow(4_000)
  f.append('tool/call', { callId: 'workflow-resume', name: 'run_workflow', arguments: JSON.stringify({ resume: run.resumeToken }) }, 4_000)
  const completed = await f.service.modelAction('resume', { resume: run.resumeToken, verified: true, action: 'retry' }, exec)
  assert.equal(completed.status, 'done')
  f.append('tool/result', { message: { toolCallId: 'workflow-resume', content: text('The workflow ran') } }, 4_100)
  f.append('turn/end', { turn: 2, reason: { kind: 'completed' } }, 4_500)
  f.rt.live.clear()
  f.setNow(5_000)
  const correction = await f.api('fix-preview', { id: saved.id, revision: saved.revision, runId: run.id })
  assert.equal(correction.source.turn, 2)
  assert.deepEqual(correction.workflow.steps.map(step => step.path), ['setup.txt', 'config.txt'])
  const learned = await f.api('keep-fix', { id: saved.id, revision: saved.revision, runId: run.id, draftId: correction.draftId })
  assert.deepEqual(learned.workflow.steps.map(step => step.path), ['source.txt', 'setup.txt', 'config.txt', 'report.txt'])
  const provenance = f.store.read('items', learned.id).learningHistory.at(-1)
  assert.equal(provenance.runId, run.id)
  assert.equal(provenance.source.turn, 2)
  assert.equal(typeof provenance.source.fragment.fromSeq, 'number')
  assert.equal(typeof provenance.source.fragment.toSeq, 'number')
})

test('same-turn missing-case correction writes back its actual path after model continuation', async t => {
  const f = await fixture(t)
  f.fix()
  const workflow = { version: 1, summary: 'Select a path', args: {}, steps: [
    { id: 'choose', kind: 'decide', label: 'Choose', prompt: 'Which path?', cases: ['known', 'new'] },
    { id: 'end', kind: 'file', label: 'Finish', path: 'end.txt', content: 'done' },
  ] }
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId, workflow })
  f.setNow(2_000)
  f.logNative()
  f.rt.live.set('conversation', { turn: 2 })
  f.append('turn/start', { turn: 2 }, 2_000)
  f.append('user/message', { source: { kind: 'user' }, content: text('Run the workflow with the new path') }, 2_001)
  const exec = { agent: f.agent, signal: new AbortController().signal }
  const first = await f.service.modelAction('run', { id: saved.id, revision: saved.revision }, exec)
  const missing = await f.service.modelAction('resume', { resume: first.resumeToken, response: 'new' }, exec)
  assert.equal(missing.requiresInput.type, 'missing_case')
  f.setNow(3_000)
  f.append('tool/call', { callId: 'new-path', name: 'write', arguments: JSON.stringify({ file_path: 'new.txt', content: 'new branch' }) }, 3_000)
  f.append('tool/result', { message: { toolCallId: 'new-path', content: text('Wrote new.txt') } }, 3_100)
  f.setNow(4_000)
  const completed = await f.service.modelAction('resume', { resume: missing.resumeToken, response: 'Wrote the new branch' }, exec)
  assert.equal(completed.status, 'done')
  f.append('turn/end', { turn: 2, reason: { kind: 'completed' } }, 4_500)
  f.rt.live.clear()
  f.setNow(5_000)
  const correction = await f.api('path-preview', { id: saved.id, revision: saved.revision, runId: missing.id })
  assert.equal(correction.source.turn, 2)
  const learned = await f.api('add-path', { id: saved.id, revision: saved.revision, runId: missing.id, draftId: correction.draftId })
  assert.deepEqual(learned.workflow.steps[1].when, { $step: 'choose', path: 'case', op: 'eq', value: 'new' })
  assert.equal(learned.workflow.steps[1].path, 'new.txt')
  assert.equal(learned.workflow.steps[2].path, 'end.txt')
})
