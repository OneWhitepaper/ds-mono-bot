import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { createAgentTeamService } from '../src/host/agent-team.js'
import { SOURCE_KIND } from '../src/host/constants.js'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'momo-agent-team-'))
  const services = []
  let db
  t.after(async () => {
    for (const service of services) service.dispose()
    db?.close()
    await rm(home, { recursive: true, force: true })
  })
  let clock = Date.now()
  db = openCoordinationDb({ home, now: () => ++clock })
  const state = { agents: { owner: { id: 'owner', name: 'MoMo Agent', sessions: ['agent-one', 'agent-two'] } }, bots: {
    peer: { id: 'peer', name: 'Writer', role: 'Writes reports', sessionId: 'peer-chat', workDir: home, permission: 'read-only' },
    secret: { id: 'secret', name: 'Private writer', private: true },
  }, rooms: {} }
  const delivered = [], spawned = [], kicks = [], yields = [], warnings = [], aborted = []
  const delivery = new Map(), agents = new Map(), taskOwners = new Map()
  for (const id of state.agents.owner.sessions) agents.set(id, {
    id, session: { id, header: { id, origin: 'user', cwd: home } }, status: 'idle',
    followup(message) { delivered.push({ sessionId: id, message }); delivery.set(message.source.idempotencyKey, { status: 'queued', consumed: false }) },
  })
  let sequence = 0, writes = 0
  const rt = {
    home, state, coordDb: db, existingCoordDb: () => db, live: new Map(), taskOwners, groupOwners: new Map(), pastOwners: new Map(),
    ctx: { get: name => name === 'agents' ? { get: id => agents.get(id) } : undefined, sessions: { flush: async () => {} }, workspaceRegistry: { archivedSessionIds: [] } },
    load: async () => {}, save: async () => { writes++ }, readOnly: () => undefined,
    botOf: id => state.bots[id], findBot: name => Object.values(state.bots).find(bot => bot.id === name || bot.name === name),
    selfOf: id => taskOwners.get(id)?.botId, sessionFolder: session => session.header.cwd,
    resolveAgent: async id => agents.get(id), nextWorkReference: () => 'W' + (++sequence),
    taskBySession: id => {
      const owner = taskOwners.get(id)
      const bot = state.bots[owner?.botId]
      const task = bot?.tasks?.find(item => item.id === owner.taskId)
      return task ? { bot, task } : undefined
    },
    queryDeliveryStatus: async (_sessionId, query) => delivery.get(query.idempotencyKey) ?? { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] },
    kickScheduler: async value => { kicks.push(value) },
    spawnAgentHandoffTask: async (target, info) => {
      spawned.push({ target, info })
      const id = 'worker-' + spawned.length
      const task = { id: 'task-' + spawned.length, sessionId: id, workId: info.workId, origin: 'agent-handoff' }
      taskOwners.set(id, { botId: target.id, taskId: task.id })
      agents.set(id, { id, session: { id, header: { id, origin: 'user', cwd: home } } })
      ;(target.tasks ??= []).push(task)
      return task
    },
    yieldToolTurn: (exec, reason) => yields.push({ exec, reason }),
    abortWorkExecution: async (id, options) => { aborted.push({ id, options }) },
    resumeWork: (id, options) => db.resumeWork(id, options),
    warn: (...args) => warnings.push(args), redactSecrets: text => text.replaceAll('fixture-secret', '[redacted]'),
  }
  const createService = () => {
    const service = createAgentTeamService(rt)
    services.push(service)
    return service
  }
  const service = createService()
  const exec = id => ({ agent: agents.get(id), signal: new AbortController().signal })
  const api = (action, body = {}) => service.endpoint(action, { sessionId: 'agent-one', ...body }, undefined, { localUI: true })
  return { home, db, rt, state, service, createService, exec, api, agents, delivery, delivered, spawned, kicks, yields, warnings, aborted, writes: () => writes }
}

test('Agent discovery is public and an actual session request creates only a real Bot work', async t => {
  const f = await fixture(t)
  const before = structuredClone(f.state.bots)
  const catalog = await f.api('list')
  assert.deepEqual(catalog.peers.map(peer => peer.id), ['peer'])
  assert.equal(catalog.peers[0].workDir, undefined)
  const receipt = await f.service.modelAction('delegate', { to: 'Writer', goal: 'Write the current report', request_id: 'report' }, f.exec('agent-one'))
  assert.match(receipt, /Delegated work #W1/)
  const [view] = (await f.api('list')).items
  assert.deepEqual(view.requester, { kind: 'agent', agentId: 'owner', sessionId: 'agent-one', displayName: 'MoMo Agent', key: 'agent:owner:agent-one' })
  const work = f.db.getWork(view.id)
  assert.equal(work.botId, 'peer')
  assert.equal(work.originKind, 'agent')
  assert.equal(work.parentWorkId, null)
  assert.equal(f.db.listCalls({ limit: 10 }).length, 0)
  assert.equal(f.spawned[0].info.requester.sessionId, 'agent-one')
  assert.deepEqual({ ...f.state.bots.peer, tasks: undefined }, { ...before.peer, tasks: undefined })
  assert.deepEqual(f.state.bots.secret, before.secret)
  assert.equal(f.state.bots.owner, undefined)
  assert.equal((await f.api('list', { sessionId: 'agent-two' })).items.length, 0)
  await assert.rejects(f.api('read', { sessionId: 'agent-two', id: view.id }), /not available/)
})

test('edited Agent execution delegates independently while the old requester becomes read-only', async t => {
  const f = await fixture(t)
  const args = { to: 'Writer', goal: 'Work on this exact conversation version', request_id: 'edit-work' }
  await f.service.modelAction('delegate', args, f.exec('agent-one'))
  const [old] = (await f.api('list')).items

  f.agents.set('agent-revised', {
    id: 'agent-revised', session: { id: 'agent-revised', header: { id: 'agent-revised', origin: 'user', cwd: f.home } },
    status: 'idle',
  })
  f.rt.agentExecutionOwner = id => id === 'agent-revised' ? 'agent-one' : id
  f.rt.activeAgentExecution = id => id === 'agent-one' ? 'agent-revised' : id

  await f.service.modelAction('delegate', args, f.exec('agent-revised'))
  const [fresh] = (await f.api('list', { sessionId: 'agent-revised' })).items
  assert.equal(fresh.requester.sessionId, 'agent-revised')
  assert.notEqual(fresh.id, old.id)
  assert.equal(f.spawned.at(-1).info.requester.sessionId, 'agent-revised')
  assert.equal(f.service.views().find(item => item.id === old.id).canCancel, false)
  await assert.rejects(f.api('cancel', { id: old.id, revision: old.revision }), { code: 'bot/requester-unavailable' })
  await assert.rejects(f.service.modelAction('cancel', { id: old.id }, f.exec('agent-revised')), { code: 'bot/not-found' })
})

test('the pending edit can delegate from its live model turn before desktop writes are allowed', async t => {
  const f = await fixture(t)
  const revised = {
    id: 'agent-revised', session: { id: 'agent-revised', header: { id: 'agent-revised', origin: 'user', cwd: f.home } },
    status: 'running',
  }
  f.agents.set(revised.id, revised)
  f.rt.agentExecutionOwner = id => id === revised.id ? 'agent-one' : id
  f.rt.activeAgentExecution = id => id
  f.rt.isPendingAgentEditExecution = id => id === revised.id

  await assert.rejects(f.api('list', { sessionId: revised.id }), { code: 'bot/requester-unavailable' })
  await assert.rejects(f.service.modelAction('list', {}, { ...f.exec(revised.id), agent: { ...revised } }), { code: 'bot/requester-unavailable' })
  const result = await f.service.modelAction('delegate', { to: 'Writer', goal: 'Run this edit exactly once' }, f.exec(revised.id))
  assert.match(result, /Delegated work #W1/)
  const [work] = f.service.views()
  assert.equal(work.requester.sessionId, revised.id)
  assert.equal(work.canCancel, false)
  await f.service.reconcile()
  assert.equal(f.db.getWork(work.id).sessionId, work.workerSessionId)
  await assert.rejects(f.api('cancel', { sessionId: revised.id, id: work.id, revision: work.revision }), { code: 'bot/requester-unavailable' })
  f.rt.activeAgentExecution = id => id === 'agent-one' ? revised.id : id
  f.rt.isPendingAgentEditExecution = () => false
  assert.equal((await f.api('list', { sessionId: revised.id })).items[0].canCancel, true)
})

test('ordinary chat guards and passive inbox classification do not create a missing ledger', async t => {
  const f = await fixture(t)
  let opened = 0
  f.rt.existingCoordDb = () => null
  Object.defineProperty(f.rt, 'coordDb', { get() { opened++; throw new Error('A passive read must not open the ledger') } })
  assert.equal(f.service.isAgentWork('legacy-paused-work'), false)
  await f.service.guardWorker(f.agents.get('agent-one'))
  assert.deepEqual(f.service.views(), [])
  assert.equal((await f.service.modelAction('list', {}, f.exec('agent-one'))).peers.length, 1)
  assert.equal(opened, 0)
})

test('named Agent delegation deduplicates concurrency and refuses changed content without another worker', async t => {
  const f = await fixture(t)
  const args = { to: 'Writer', goal: 'Produce one report', request_id: 'one' }
  const receipts = await Promise.all([f.service.modelAction('delegate', args, f.exec('agent-one')), f.service.modelAction('delegate', args, f.exec('agent-one'))])
  assert.equal(receipts[0], receipts[1])
  assert.equal(f.spawned.length, 1)
  await assert.rejects(f.service.modelAction('delegate', { ...args, goal: 'Another report' }, f.exec('agent-one')), /different request/)
  await assert.rejects(f.service.modelAction('delegate', { ...args, to: 'Private writer' }, f.exec('agent-one')), /available teammate/)
  assert.equal(f.spawned.length, 1)
})

test('public callId makes unnamed retries idempotent across concurrency and service restart', async t => {
  const f = await fixture(t)
  const args = { to: 'Writer', goal: 'One tool call, one worker' }
  const exec = { ...f.exec('agent-one'), callId: 'actual-public-call-1' }
  const first = await Promise.all([f.service.modelAction('delegate', args, exec), f.service.modelAction('delegate', args, exec)])
  assert.equal(first[0], first[1])
  assert.equal(f.spawned.length, 1)
  const restarted = f.createService()
  assert.equal(await restarted.modelAction('delegate', args, exec), first[0])
  await assert.rejects(restarted.modelAction('delegate', { ...args, goal: 'Changed tool arguments' }, exec), /different request/)
  assert.equal(f.spawned.length, 1)
  await restarted.modelAction('delegate', args, { ...exec, callId: 'actual-public-call-2' })
  assert.equal(f.spawned.length, 2)
  const [original] = (await f.api('list')).items.filter(item => f.db.getWork(item.id).meta.requestCallId === exec.callId)
  assert.ok(original)
})

test('explicit request_id wins over callId and remains stable under a different tool call', async t => {
  const f = await fixture(t)
  const args = { to: 'Writer', goal: 'Named stable report', request_id: 'named-report' }
  const first = await f.service.modelAction('delegate', args, { ...f.exec('agent-one'), callId: 'first-call' })
  assert.equal(await f.service.modelAction('delegate', args, { ...f.exec('agent-one'), callId: 'another-call' }), first)
  assert.equal(f.spawned.length, 1)
  await f.service.modelAction('delegate', { ...args, request_id: 'second-name' }, { ...f.exec('agent-one'), callId: 'first-call' })
  assert.equal(f.spawned.length, 2)
})

test('Agent delegation keeps its original requester turn across retries, resume and service restart', async t => {
  const f = await fixture(t)
  const get = f.rt.ctx.get
  f.rt.ctx.get = name => name === 'agents' ? { ...get(name), turnBoundaryOf: () => ({ lastTurn: 99 }) } : get(name)
  f.rt.live.set('agent-one', { turn: 7 })
  f.rt.live.set('agent-two', { turn: 41 })
  const args = { to: 'Writer', goal: 'Keep the original conversation position', request_id: 'anchored-request' }
  await f.service.modelAction('delegate', args, { ...f.exec('agent-one'), callId: 'original-call' })
  const [initial] = (await f.api('list')).items
  assert.equal(initial.anchorTurn, 7)
  assert.equal(initial.requestCallId, 'original-call')
  assert.equal(f.db.getWork(initial.id).meta.requestTurn, 7)
  assert.equal(f.service.views().find(item => item.id === initial.id).anchorTurn, 7)
  assert.equal((await f.api('list', { sessionId: 'agent-two' })).items.length, 0)

  f.rt.live.set('agent-one', { turn: 8 })
  await f.service.modelAction('delegate', args, { ...f.exec('agent-one'), callId: 'later-retry' })
  const restarted = f.createService()
  const read = body => restarted.endpoint('read', { sessionId: 'agent-one', id: initial.id, ...body }, undefined, { localUI: true })
  assert.equal((await read()).anchorTurn, 7)
  assert.equal((await read()).requestCallId, 'original-call')
  f.db.pauseWork(initial.id, { status: 'needs_verification', reason: 'interrupted_tools' })
  const paused = await read()
  const resumed = await restarted.endpoint('resume', { sessionId: 'agent-one', id: initial.id, revision: paused.revision, verified: true }, undefined, { localUI: true })
  assert.equal(resumed.anchorTurn, 7)
  assert.equal(resumed.requestCallId, 'original-call')
  assert.equal(f.db.getWork(initial.id).meta.requestTurn, 7)

  await restarted.modelAction('delegate', { ...args, request_id: 'next-request' }, { ...f.exec('agent-one'), callId: 'next-call' })
  const next = restarted.views().find(item => item.id !== initial.id)
  assert.equal(next.anchorTurn, 8)
  assert.equal(next.requestCallId, 'next-call')
  assert.equal(f.spawned.length, 2)
})

test('Agent delegation reads its own public turn boundary when no live turn exists', async t => {
  const f = await fixture(t)
  const get = f.rt.ctx.get
  f.rt.ctx.get = name => name === 'agents' ? { ...get(name), turnBoundaryOf: session => ({ lastTurn: session.id === 'agent-one' ? 5 : 21 }) } : get(name)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Use the requester boundary' }, { ...f.exec('agent-one'), callId: 'boundary-call' })
  const [view] = (await f.api('list')).items
  assert.equal(view.anchorTurn, 5)
  assert.equal(f.db.getWork(view.id).meta.requestTurn, 5)
})

test('Agent delegation leaves absent or invalid requester turns explicitly unanchored', async t => {
  for (const turn of [undefined, null, 0, -1, 1.5, '7', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await t.test(String(turn), async t => {
      const f = await fixture(t)
      const get = f.rt.ctx.get
      f.rt.ctx.get = name => name === 'agents' ? { ...get(name), turnBoundaryOf: () => ({ lastTurn: turn }) } : get(name)
      const args = { to: 'Writer', goal: 'Do not guess a requester turn', request_id: 'unanchored' }
      await f.service.modelAction('delegate', args, f.exec('agent-one'))
      const [view] = (await f.api('list')).items
      assert.equal(view.anchorTurn, null)
      assert.equal(view.requestCallId, null)
      assert.equal(f.db.getWork(view.id).meta.requestTurn, undefined)
      f.rt.live.set('agent-one', { turn: 100 })
      await f.service.modelAction('delegate', args, f.exec('agent-one'))
      assert.equal((await f.api('read', { id: view.id })).anchorTurn, null)
      assert.equal(f.spawned.length, 1)
    })
  }
})

test('legacy Agent work exposes its saved tool call without borrowing a newer chat turn', async t => {
  const f = await fixture(t)
  const requester = { kind: 'agent', agentId: 'owner', sessionId: 'agent-one', displayName: 'MoMo Agent', key: 'agent:owner:agent-one' }
  for (const [index, callId, turn] of [[1, 'legacy-call', undefined], [2, '', 0], [3, 123, '9'], [4, '  ', -1]]) {
    f.db.createWork({ workId: 'legacy-' + index, workRef: 'W' + index, botId: 'peer', kind: 'task', originKind: 'agent', status: 'done',
      meta: { agentRequester: requester, targetName: 'Writer', requestCallId: callId, ...(turn !== undefined ? { requestTurn: turn } : {}) } })
  }
  f.rt.live.set('agent-one', { turn: 50 })
  const rows = (await f.api('list')).items
  assert.equal(rows.find(item => item.id === 'legacy-1').requestCallId, 'legacy-call')
  for (const row of rows) {
    assert.equal(row.anchorTurn, null)
    if (row.id !== 'legacy-1') assert.equal(row.requestCallId, null)
  }
})

test('worker ask_back returns to the origin Agent and only that session can answer or cancel', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Ask which format' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  const message = await f.service.askBack({ work_id: initial.id, question: 'Which format?' }, f.exec(initial.workerSessionId))
  assert.match(message, /paused/)
  let view = await f.api('read', { id: initial.id })
  assert.equal(view.pendingQuestion, 'Which format?')
  assert.equal(view.canAnswer, true)
  assert.equal(f.delivered.at(-1).sessionId, 'agent-one')
  assert.equal(f.delivered.at(-1).message.source.role, 'ask_back')
  await assert.rejects(f.api('answer', { sessionId: 'agent-two', id: view.id, revision: view.revision, answer: 'MD' }), /not available/)
  await assert.rejects(f.api('answer', { id: view.id, revision: view.revision - 1, answer: 'MD' }), /changed/)
  view = await f.api('answer', { id: view.id, revision: view.revision, answer: 'Markdown' })
  assert.equal(view.pendingQuestion, null)
  assert.equal(f.db.listWaits({ workId: view.id, kind: 'ask', status: 'open' }).length, 0)
  assert.equal(f.db.listInbox(view.id, { limit: 100 }).at(-1).payload.text, 'Markdown')
  view = await f.api('cancel', { id: view.id, revision: view.revision, reason: 'No longer needed' })
  assert.equal(view.status, 'stopped')
  assert.equal(view.canCancel, false)
})

test('completed work uses a durable idempotent receipt and never redirects a removed requester', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Return a report' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'Actual worker report fixture-secret' })
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.delivered[0].sessionId, 'agent-one')
  assert.equal(f.delivered[0].message.source.replyTo, initial.id)
  assert.match(f.delivered[0].message.content[0].text, /Actual worker report \[redacted\]/)
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  f.state.agents.owner.sessions = ['agent-two']
  await f.service.reconcile()
  const view = f.service.views().find(item => item.id === initial.id)
  assert.equal(view.receiptDelivery.status, 'undeliverable')
  assert.equal(f.delivered.length, 1)
})

test('question CAS changes between different asks even when execution revision is unchanged', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Ask twice' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  await f.service.askBack({ work_id: initial.id, question: 'First question?' }, f.exec(initial.workerSessionId))
  const first = await f.api('read', { id: initial.id })
  await f.api('answer', { id: first.id, revision: first.revision, answer: 'First answer' })
  await f.service.askBack({ work_id: initial.id, question: 'Second question?' }, f.exec(initial.workerSessionId))
  const second = await f.api('read', { id: initial.id })
  assert.notEqual(second.revision, first.revision)
  await assert.rejects(f.api('answer', { id: second.id, revision: first.revision, answer: 'Stale answer' }), /changed/)
  await assert.rejects(f.service.askBack({ work_id: initial.id, question: 'Replacement question?' }, f.exec(initial.workerSessionId)), /already waiting/)
  assert.equal((await f.api('read', { id: initial.id })).pendingQuestion, 'Second question?')
})

test('verified interrupted admission binds once and actually resumes the paused work', async t => {
  const f = await fixture(t)
  const spawn = f.rt.spawnAgentHandoffTask
  f.rt.spawnAgentHandoffTask = async () => { throw new Error('Fixture admission interruption') }
  await assert.rejects(f.service.modelAction('delegate', { to: 'Writer', goal: 'Recover once', request_id: 'recover' }, f.exec('agent-one')), /interruption/)
  const [paused] = (await f.api('list')).items
  assert.equal(paused.status, 'needs_verification')
  await assert.rejects(f.api('resume', { id: paused.id, revision: paused.revision }), /Verify/)
  f.rt.spawnAgentHandoffTask = spawn
  const resumed = await f.api('resume', { id: paused.id, revision: paused.revision, verified: true })
  assert.equal(resumed.status, 'queued')
  assert.ok(resumed.workerSessionId)
  assert.equal(f.spawned.length, 1)
  assert.equal(f.db.listInbox(paused.id).length, 1)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Recover once', request_id: 'recover' }, f.exec('agent-one'))
  assert.equal(f.spawned.length, 1)
})

test('a teammate becoming private stops its remaining work before another worker action', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Public work' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.state.bots.peer.private = true
  await f.service.reconcile()
  const view = f.service.views()[0]
  assert.equal(view.status, 'stopped')
  assert.equal(view.receiptDelivery.status, 'undeliverable')
  assert.equal(f.aborted[0].id, initial.id)
  assert.equal(f.delivered.length, 0)
})

test('list and read do not reveal new results after a public teammate becomes private', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Public request' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'PRIVATE-FIXTURE-RESULT' })
  f.state.bots.peer.private = true
  await f.service.reconcile()
  const listed = await f.service.modelAction('list', {}, f.exec('agent-one'))
  const read = await f.service.modelAction('read', { id: initial.id }, f.exec('agent-one'))
  assert.equal(listed.items[0].result, '')
  assert.equal(read.result, '')
  assert.equal(listed.peers.length, 0)
  assert.equal(read.canResume, false)
  delete f.state.bots.peer
  assert.equal((await f.service.modelAction('read', { id: initial.id }, f.exec('agent-one'))).result, '')
  assert.equal(f.service.receiptFor({ kind: 'agent', agentId: 'owner', sessionId: 'agent-one' }, initial.id), undefined)
})

test('receipt reconciliation does not treat unknown or unconsumed aborted delivery as success', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Return receipt' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'Actual result' })
  const key = 'agent-result:' + initial.id + ':done'
  for (const status of ['corrupt', 'unknown', 'aborted']) {
    f.delivery.set(key, { status, consumed: false })
    await f.service.reconcile()
    assert.equal(f.service.views()[0].receiptDelivery.status, 'needs_verification')
    assert.equal(f.delivered.length, 0)
  }
})

test('late delivery lookup cannot send an answered question or a cancelled task question', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Question race' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  const query = f.rt.queryDeliveryStatus
  let entered, release
  const gate = new Promise(resolve => { release = resolve })
  const queried = new Promise(resolve => { entered = resolve })
  f.rt.queryDeliveryStatus = async (...args) => { entered(); await gate; return query(...args) }
  const pending = f.service.askBack({ work_id: initial.id, question: 'Too late?' }, f.exec(initial.workerSessionId))
  await queried
  const waiting = await f.api('read', { id: initial.id })
  await f.api('cancel', { id: waiting.id, revision: waiting.revision })
  release()
  await pending
  assert.ok(f.delivered.every(item => item.message.source.role !== 'ask_back'))
})

test('recovery sees older Agent work beyond the newest thousand unrelated rows', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Older receipt' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'Older real result' })
  f.db.transaction(() => {
    for (let i = 0; i < 1001; i++) f.db.createWork({ workId: 'unrelated-' + i, botId: 'peer', kind: 'task', status: 'idle' })
  })
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.delivered[0].message.source.replyTo, initial.id)
})

test('queued delivery is hydrated without duplicate input and a post-enqueue flush failure is reconciled', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Report after restart' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'Durable result' })
  let flushes = 0
  f.rt.ctx.sessions.flush = async () => { if (++flushes === 1) throw new Error('Fixture flush failed after enqueue') }
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.service.views()[0].receiptDelivery.status, 'needs_verification')
  const resolve = f.rt.resolveAgent
  let hydrations = 0
  f.rt.resolveAgent = async id => { hydrations++; return resolve(id) }
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  assert.equal(hydrations, 1)
  assert.equal(f.service.views()[0].receiptDelivery.status, 'delivered')
  const key = 'agent-result:' + initial.id + ':done'
  f.delivery.set(key, { status: 'not_found', consumed: false })
  await f.service.reconcile()
  assert.equal(f.delivered.length, 1)
  assert.equal(f.service.views()[0].receiptDelivery.status, 'needs_verification')
})

test('physical source deletion and a changed local requester route never redirect worker results', async t => {
  for (const unavailable of ['deleted', 'local']) {
    const f = await fixture(t)
    await f.service.modelAction('delegate', { to: 'Writer', goal: 'Protect source' }, f.exec('agent-one'))
    const [initial] = (await f.api('list')).items
    if (unavailable === 'deleted') {
      f.agents.delete('agent-one')
      f.rt.ctx.get = name => name === 'sessionQuery' ? { observeSession: async () => { throw Object.assign(new Error('Session not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) } } : undefined
    } else f.rt.isLocalAgentSession = sid => sid === 'agent-one'
    await f.service.reconcile()
    const view = f.service.views()[0]
    assert.equal(view.status, 'stopped')
    assert.equal(view.receiptDelivery.status, 'undeliverable')
    assert.equal(f.delivered.length, 0)
    await assert.rejects(f.service.guardWorker(f.agents.get(initial.workerSessionId)), /no longer active/)
  }
})

test('completed Agent descendants in a Bot chat never gate its ordinary turns or change receipts', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Delegate through the team' }, f.exec('agent-one'))
  const [root] = (await f.api('list')).items
  const chat = { session: { id: 'peer-chat' } }
  for (const workId of ['earlier-child', 'latest-child']) {
    f.db.createWork({ workId, botId: 'peer', kind: 'task', sessionId: chat.session.id, parentWorkId: root.id, status: 'done' })
  }

  await f.service.guardWorker(chat)
  assert.equal(f.db.getWork(root.id).status, 'queued')
  assert.deepEqual(f.db.getWork(root.id).apiMeta.agentReceipt, { status: 'pending' })

  f.db.settleWork({ workId: root.id, outcome: 'done', force: true })
  await f.service.reconcile()
  const receipt = f.db.getWork(root.id).apiMeta.agentReceipt
  assert.equal(receipt.status, 'delivered')
  await f.service.guardWorker(chat)
  assert.deepEqual(f.db.getWork(root.id).apiMeta.agentReceipt, receipt)
})

test('the current Agent delegation is guarded across steps, without borrowing a historical assignment', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Delegate through the team' }, f.exec('agent-one'))
  const [root] = (await f.api('list')).items
  const chat = { session: { id: 'peer-chat' } }
  const workId = 'current-child'
  f.db.createWork({ workId, botId: 'peer', kind: 'task', sessionId: chat.session.id, parentWorkId: root.id, status: 'queued' })
  const source = { kind: SOURCE_KIND, coordWorkId: workId }
  const current = { source }
  f.db.createWork({ workId: 'historical-child', botId: 'peer', kind: 'task', sessionId: chat.session.id, parentWorkId: root.id, status: 'done' })

  const messages = [current]
  assert.equal(await f.service.guardWorkerStep({ agent: chat, turn: 5, step: 1, messages }), undefined)
  assert.deepEqual(messages, [current])
  const successor = { session: { id: 'peer-chat-next-part' } }
  const moved = [current]
  f.rt.resolveLogicalSession = address => address === f.db.getWork(workId).logicalAddress ? successor.session.id : undefined
  assert.equal(await f.service.guardWorkerStep({ agent: successor, turn: 1, step: 1, messages: moved }), undefined)
  assert.deepEqual(moved, [current])
  f.rt.live.set(chat.session.id, { turn: 5, info: source })
  await f.service.guardWorker(chat)

  f.db.stopWork(workId)
  await assert.rejects(f.service.guardWorker(chat), /no longer active/)
  await assert.rejects(f.service.guardWorkerStep({ agent: chat, turn: 5, step: 2, messages: [] }), /no longer active/)
  assert.equal(f.db.getWork(root.id).status, 'queued')
  f.rt.live.set(chat.session.id, { turn: 6, joined: [{ info: source }], later: [{ info: source }] })
  await f.service.guardWorker(chat)
  assert.equal(await f.service.guardWorkerStep({ agent: chat, turn: 6, step: 2, messages: [] }), undefined)

  assert.deepEqual(await f.service.guardWorkerStep({ agent: chat, turn: 7, step: 1, messages }), { kind: 'reject' })
  assert.deepEqual(messages, [])
  assert.equal(f.service.consumeStaleWake(chat, 6), false)
  assert.equal(f.service.consumeStaleWake(chat, 7), true)
  assert.equal(f.service.consumeStaleWake(chat, 7), false)
})

test('source retirement stops only the matching delegation tree and rejects forged callers', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Original source' }, f.exec('agent-one'))
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Other source' }, f.exec('agent-two'))
  const [original] = (await f.api('list')).items
  const child = f.db.createWork({ workId: 'genuine-child', botId: 'peer', kind: 'task', parentWorkId: original.id, status: 'queued' }).work
  f.db.createCall({ parentWorkId: original.id, childWorkId: child.workId, callerBotId: 'peer', calleeBotId: 'peer' })
  const [other] = (await f.api('list', { sessionId: 'agent-two' })).items
  await assert.rejects(f.service.endpoint('cancel', { sessionId: 'agent-one', id: original.id, revision: original.revision }, undefined, { localUI: true, remote: true }), /authenticated local/)
  await assert.rejects(f.service.modelAction('delegate', { to: 'Writer', goal: 'Forged source' }, { ...f.exec('agent-one'), agent: { ...f.agents.get('agent-one') } }), /active top-level/)
  f.state.agents.owner.retiredSessions = ['agent-one']
  await f.service.reconcile()
  assert.equal(f.db.getWork(original.id).status, 'stopped')
  assert.equal(f.db.getWork(child.workId).status, 'stopped')
  assert.ok(f.aborted.some(item => item.id === child.workId))
  assert.equal(f.db.getWork(other.id).status, 'queued')
})

test('ordinary receipt acknowledgements cannot delegate another task without a distinct follow-up', async t => {
  const f = await fixture(t)
  const agent = f.agents.get('agent-one')
  f.service.noteMessages(agent, [{ source: { kind: SOURCE_KIND, agentRequester: { sessionId: 'agent-one' }, role: 'reply', workRef: 'W3' } }])
  await assert.rejects(f.service.modelAction('delegate', { to: 'Writer', goal: 'Thanks', request_id: 'workflow:forged' }, f.exec('agent-one')), /completed result/)
  assert.equal(f.spawned.length, 0)
  f.service.noteMessages(agent, [{ source: { kind: 'user' } }])
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Actual next task' }, f.exec('agent-one'))
  assert.equal(f.spawned.length, 1)
})

test('durable UI revisions reject stale verification after identical pause cycles and service restart', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Verify each interruption' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  const pause = () => f.db.pauseWork(initial.id, { status: 'needs_verification', reason: 'interrupted_tools', detail: { tool: 'write', outcome: 'unknown' } })
  pause()
  const first = await f.api('read', { id: initial.id })
  await f.api('resume', { id: initial.id, revision: first.revision, verified: true })
  pause()
  const restarted = f.createService()
  const second = await restarted.endpoint('read', { sessionId: 'agent-one', id: initial.id }, undefined, { localUI: true })
  assert.ok(second.revision > first.revision)
  await assert.rejects(restarted.endpoint('resume', { sessionId: 'agent-one', id: initial.id, revision: first.revision, verified: true }, undefined, { localUI: true }), /changed/)
  assert.equal(f.db.getWork(initial.id).status, 'needs_verification')
})

test('concurrent verified resumes never create or rebind a second worker', async t => {
  const f = await fixture(t)
  const spawn = f.rt.spawnAgentHandoffTask
  f.rt.spawnAgentHandoffTask = async () => { throw new Error('Fixture admission interruption') }
  await assert.rejects(f.service.modelAction('delegate', { to: 'Writer', goal: 'Recover one worker' }, f.exec('agent-one')), /interruption/)
  const [paused] = (await f.api('list')).items
  let entered, release
  const bound = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.rt.spawnAgentHandoffTask = async (...args) => { entered(); await gate; return spawn(...args) }
  const body = { id: paused.id, revision: paused.revision, verified: true }
  const first = f.api('resume', body)
  await bound
  const second = f.api('resume', body)
  release()
  const results = await Promise.allSettled([first, second])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].status, 'rejected')
  assert.match(results[1].reason.message, /changed/)
  assert.equal(f.spawned.length, 1)
  assert.equal(f.db.getWork(paused.id).sessionId, 'worker-1')
})

test('a second uncertain receipt attempt invalidates the first verified UI revision', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Verify each receipt attempt' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, summary: 'Return report' })
  f.rt.ctx.sessions.flush = async () => { throw new Error('Fixture receipt flush uncertainty') }
  await f.service.reconcile()
  const first = await f.api('read', { id: initial.id })
  const key = 'agent-result:' + initial.id + ':done'
  f.delivery.set(key, { status: 'aborted', consumed: false })
  await f.api('resume', { id: first.id, revision: first.revision, verified: true })
  const second = await f.api('read', { id: first.id })
  assert.ok(second.revision > first.revision)
  await assert.rejects(f.api('resume', { id: first.id, revision: first.revision, verified: true }), /changed/)
  assert.equal(f.delivered.length, 2)
})

test('long results mark truncation and authorized pagination reaches the saved tail', async t => {
  const f = await fixture(t)
  await f.service.modelAction('delegate', { to: 'Writer', goal: 'Return a long report' }, f.exec('agent-one'))
  const [initial] = (await f.api('list')).items
  const full = 'Report fixture-secret\n' + 'x'.repeat(18000) + '\nACTUAL-SAVED-TAIL'
  f.rt.readResultFile = ref => ref === 'trusted-saved-report' ? full : undefined
  f.db.updateApiMeta(initial.id, { resultLength: full.length })
  f.db.settleWork({ workId: initial.id, outcome: 'done', force: true, resultRef: 'trusted-saved-report', summary: full.slice(0, 400) })
  await f.service.reconcile()
  const first = await f.service.modelAction('read', { work_id: initial.id }, f.exec('agent-one'))
  assert.equal(first.result.length, 8000)
  assert.equal(first.resultTruncated, true)
  assert.equal(first.resultComplete, true)
  assert.equal(first.resultNextOffset, 8000)
  assert.match(f.delivered[0].message.content[0].text, /Result truncated.*read_team_work/s)
  const tail = await f.service.modelAction('read', { work_id: initial.id, offset: 16000 }, f.exec('agent-one'))
  assert.match(tail.result, /ACTUAL-SAVED-TAIL$/)
  assert.equal(tail.resultNextOffset, null)
  assert.doesNotMatch(JSON.stringify(first), /fixture-secret/)
  await assert.rejects(f.service.modelAction('read', { work_id: initial.id, offset: 16000 }, f.exec('agent-two')), /not available/)
  f.state.bots.peer.private = true
  assert.equal((await f.service.modelAction('read', { work_id: initial.id, offset: 16000 }, f.exec('agent-one'))).result, '')
})
