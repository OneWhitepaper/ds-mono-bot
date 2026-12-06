import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'
import { createWorkflowService } from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'

const text = value => [{ type: 'text', text: value }]
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

class PublicSessionQuery extends SessionQueryEngine {
  async searchSessions() { return { items: [], hasMore: false } }
  async searchEvents() { throw new Error('Search is unused in the cold-Agent change regression') }
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-workflow-cold-agent-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(home, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(PublicSessionQuery)
  const session = await createLiveSession(ctx, { id: SessionId('cold-agent'), meta: { cwd: home } })
  const appendTurn = (turn, writes) => {
    const fromSeq = session.seq + 2
    session.append([
      ['turn/start', { turn }],
      ['user/message', { source: { kind: 'user' }, content: text('Write the report and its setup') }, { surfaceOp: 'append' }],
      ...writes.flatMap(([path, content], index) => [
        ['tool/call', { turn, step: index + 1, callId: `write-${turn}-${index}`, name: 'write', arguments: JSON.stringify({ file_path: path, content }) }],
        ['tool/result', { turn, step: index + 1, message: { role: 'tool', toolCallId: `write-${turn}-${index}`, content: text('Written'), isError: false } }, { surfaceOp: 'append' }],
      ]),
      ['turn/end', { turn, reason: { kind: 'completed' } }],
    ])
    return { fromSeq, toSeq: session.seq - 1 }
  }
  appendTurn(1, [['source.txt', 'Source'], ['report.txt', 'Report']])
  let queryCount = 0
  const warnings = []
  const rt = {
    home, state: { bots: {}, agents: { owner: { id: 'owner', name: 'Agent', sessions: [session.id] } }, rooms: {} },
    live: new Map(), load: async () => {}, readOnly: () => undefined, warn: message => warnings.push(message),
    // The public query still observes the Session when the Agent is absent.
    // Hide the hot Session shortcut so the production resolver exercises that path.
    ctx: { get: name => name === 'sessionQuery' ? {
      observeSession: async (...args) => { queryCount++; return ctx.sessionQuery.observeSession(...args) },
    } : ctx.get(name) },
    sessionEndpoint: async (_action, body, signal) => {
      const observed = await ctx.sessionQuery.observeSession(body.sessionId, { signal, projectionMode: 'none' })
      try {
        const cursor = body.throughSeq ?? observed.cursor
        const events = observed.events.filter(event => event.seq <= cursor && (body.beforeSeq === undefined || event.seq < body.beforeSeq))
        return { cursor, records: events.map(event => ({ event })), hasMore: false }
      } finally { observed[Symbol.dispose]() }
    },
  }
  assert.equal(ctx.agents.get(session.id), undefined)
  const context = await resolveWorkflowContext(rt, session.id)
  assert.equal(context.agent, undefined)
  assert.ok(queryCount > 0)
  const store = createWorkflowStore(home, rt.readOnly)
  const service = createWorkflowService(rt, { store })
  t.after(() => service.dispose())
  const api = (action, body = {}) => service.endpoint(action, { sessionId: session.id, ...body }, undefined, { localUI: true })
  return { rt, ctx, session, context, store, service, warnings, api, appendTurn }
}

test('a query-observable Agent without a live handle saves once and returns its working Undo', async t => {
  const f = await fixture(t)
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId, title: 'Cold Agent report' })
  assert.equal(saved.revision, 1)
  assert.equal(f.store.list('items').length, 1)
  const changes = (await f.api('runs')).changes
  assert.equal(changes.length, 1)
  assert.equal(changes[0].turn, undefined)
  assert.equal(changes[0].undo.token, saved.undo.token)
  await f.api('undo', { token: saved.undo.token })
  assert.equal(f.store.list('items')[0].status, 'deleted')
})

test('cold Agent Keep fix returns the committed revision and Undo instead of failing after saving', async t => {
  const f = await fixture(t)
  const draft = await f.api('preview', { turn: 1 })
  f.rt.live.set(f.session.id, { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId })
  f.rt.live.clear()
  const bounds = f.appendTurn(2, [['setup.txt', 'Required setup']])
  const runId = randomUUID()
  const workflow = f.store.read('items', saved.id).workflow
  const failedStep = workflow.steps.at(-1).id
  f.store.write('runs', {
    version: 1, id: runId, workflowId: saved.id, revision: saved.revision, title: saved.title, workflow,
    sha256: digest(workflow), sessionId: f.session.id, ownerKey: f.context.ownerKey, scopeKey: f.context.scopeKey,
    status: 'done', startedAt: Date.now(), updatedAt: Date.now(), state: { args: {}, results: {}, from: workflow.steps.length },
    learningStops: [{ kind: 'fix', step: failedStep, at: 1, endAt: Date.now(), ...bounds }],
  })
  const correction = await f.api('fix-preview', { id: saved.id, revision: saved.revision, runId })
  assert.equal(correction.source.turn, 2)
  const learned = await f.api('keep-fix', { id: saved.id, revision: saved.revision, runId, draftId: correction.draftId })
  assert.equal(learned.revision, 2)
  assert.deepEqual(learned.workflow.steps.map(step => step.path), ['source.txt', 'setup.txt', 'report.txt'])
  assert.equal(f.store.read('items', saved.id).revision, learned.revision)
  assert.equal((await f.api('runs')).changes[0].undo.token, learned.undo.token)
  const restored = await f.api('undo', { token: learned.undo.token })
  assert.equal(restored.revision, 3)
  assert.deepEqual(restored.workflow, workflow)
})

test('library notification failure cannot turn a committed save into a failed response', async t => {
  const f = await fixture(t)
  const draft = await f.api('preview', { turn: 1 })
  f.rt.live.set(f.session.id, { turn: 1 })
  let notified = 0
  f.service.onChanged(() => { throw new Error('Fixture notification failed') })
  f.service.onChanged(async () => { throw new Error('Fixture async notification failed') })
  f.service.onChanged(() => { notified++ })
  const saved = await f.api('save', { draftId: draft.draftId })
  assert.equal(saved.revision, 1)
  assert.equal(notified, 1)
  assert.equal(f.store.list('items').length, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.warnings.length, 2)
  await f.api('undo', { token: saved.undo.token })
  assert.equal(f.store.read('items', saved.id).status, 'deleted')
})

test('a cold Agent uses the public Session store turn boundary when its Session remains live', async t => {
  const f = await fixture(t)
  f.rt.ctx.sessions = f.ctx.sessions
  const draft = await f.api('preview', { turn: 1 })
  const saved = await f.api('save', { draftId: draft.draftId })
  const change = (await f.api('runs')).changes[0]
  assert.equal(change.turn, 1)
  assert.equal(change.undo.token, saved.undo.token)
  assert.equal(f.ctx.agents.get(f.session.id), undefined)
})
