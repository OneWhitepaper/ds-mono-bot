// Public Harness integration with a scripted mock model and isolated state.
// Run: node --import ./test/harness-resolve.mjs dev/agent-team-check.mjs [report.json]
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as testkit from '@deepseek-ai/dsh-agent-loop-testkit'
import Approval from '@deepseek-ai/dsh-user-approval'
import Commands from '@deepseek-ai/dsh-commands'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import * as coordination from '../src/host/coordination-db.js'
import * as adapter from '../src/host/dsh-adapter.js'
import * as handoffs from '../src/host/handoffs.js'
import * as requests from '../src/host/requests.js'
import * as tools from '../src/host/tools.js'
import * as botTasks from '../src/host/bot-tasks.js'
import * as agentTeam from '../src/host/agent-team.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import * as workflows from '../src/host/workflows/service.js'
import { createWorkflowStore } from '../src/host/workflows/store.js'
import { captureDelegation } from '../src/host/workflows/replay.js'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'

const home = await mkdtemp(join(tmpdir(), 'momo-agent-public-harness-'))
const sourceDir = join(home, 'agent'), workerDir = join(home, 'worker')
await Promise.all([mkdir(sourceDir), mkdir(workerDir)])
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = join(home, '.dsh-test-agent-team')
const ctx = new Context(), plans = new Map(), modelRequests = [], history = [], warnings = [], results = []
const sourceMessage = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('')
const lastTool = options => textOf([...options.messages].reverse().find(message => message.role === 'tool'))
const textOutput = async function* (text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const toolOutput = async function* (name, args) {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args ?? {}) } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}
class MockModel extends LlmAdapter {
  async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
  async *stream(options) {
    modelRequests.push({ sessionId: options.sessionId, tools: (options.tools ?? []).map(tool => tool.name), lastTool: lastTool(options).slice(0, 2000) })
    const action = (plans.get(options.sessionId) ?? []).shift()
    const next = typeof action === 'function' ? await action(options) : action ?? { text: 'Fixture turn finished.' }
    if (next.tool) yield* toolOutput(next.tool, next.args)
    else yield* textOutput(next.text)
  }
}
class PublicQuery extends SessionQuery {
  async searchSessions() { return { items: [], hasMore: false } }
  async searchEvents() { throw new Error('Full-text search is unused in this isolated integration check') }
}
const state = { prefs: {}, bots: {
  peer: { id: 'peer', name: 'Writer', role: 'Reports', model: 'agent-team-mock/worker', sessionId: 'peer-main', workDir: workerDir },
  private: { id: 'private', name: 'Private Bot', private: true },
}, agents: { source: { id: 'source', name: 'MoMo Agent', sessions: ['agent-one', 'agent-two'] } }, rooms: {}, exchanges: [], questions: {}, views: {} }
const rt = {
  ctx, home, state, config: {}, teamTools: [], live: new Map(), taskOwners: new Map(), chatOwners: new Map([['peer-main', 'peer']]), groupOwners: new Map(), pastOwners: new Map(),
  load: async () => {}, save: async () => {}, readOnly: () => undefined, own: (object, key) => object?.[key],
  botOf: id => state.bots[id], selfOf: sid => rt.taskOwners.get(sid)?.botId ?? rt.chatOwners.get(sid),
  isBotSession: sid => rt.selfOf(sid) !== undefined, chatOf: id => state.bots[id]?.sessionId,
  isMain: () => false, isLocalAgentRef: () => false, roomOf: () => undefined, roomsOf: () => [], groupSessionsOf: () => [],
  findBot: name => Object.values(state.bots).find(bot => bot.id === name || bot.name === name),
  teamFolder: () => home, sessionFolder: session => session.header.cwd,
  resolveAgent: async sid => ctx.get('agents').get(sid), redactSecrets: text => text,
  onSaved: () => () => {}, onAdopted: () => () => {}, onSessionReleased: () => () => {},
  attachLong: async text => ({ text, files: [] }), warn: (...args) => warnings.push(args.map(String).join(' ')),
}
const until = async predicate => {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  throw new Error('Timed out waiting for a public Harness Agent delegation')
}
let harness, approvalCount = 0, nextWorkerPlan = [], failed = false, store
try {
  await testkit.mountAgentLoopTestDependencies(ctx, { workingDirectory: true, tools: { mode: 'native' } })
  await ctx.plugin(PublicQuery)
  await ctx.plugin(Approval)
  await ctx.plugin(Commands)
  await ctx.plugin(FsTools, { readImage: false })
  ctx.llm.registerAdapter(['agent-team-mock'], new MockModel())
  rt.sessionEndpoint = async (action, body, signal) => {
    assert.equal(action, 'page')
    const observed = await ctx.sessionQuery.observeSession(body.sessionId, { signal, projectionMode: 'none' })
    try { return { cursor: observed.cursor, records: observed.events.map(event => ({ type: 'event', event })), hasMore: false } } finally { observed[Symbol.dispose]() }
  }
  coordination.install(rt); adapter.install(rt); handoffs.install(rt); requests.install(rt); tools.install(rt)
  const turns = new Map(), replies = new Map()
  ctx.on('session/event', (session, event) => {
    history.push({ sessionId: session.id, type: event.type, seq: event.seq,
      ...(event.type === 'user/message' ? { messageId: event.data.id, source: event.data.source } : {}),
      ...(event.type === 'turn/end' ? { reason: event.data.reason } : {}),
    })
    if (event.type === 'turn/start') { turns.set(session.id, event.data.turn); replies.delete(session.id); rt.live.set(session.id, { turn: event.data.turn, userInput: !rt.taskOwners.has(session.id) }); rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: session.id, turn: event.data.turn }) }
    if (event.type === 'user/message') { if (rt.live.has(session.id)) rt.live.get(session.id).info = event.data.source; rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: session.id, turn: turns.get(session.id), source: event.data.source }) }
    if (event.type === 'assistant/message') replies.set(session.id, textOf(event.data.message))
    if (event.type === 'turn/end') { rt.notifyTurnLifecycle({ type: event.data.reason.kind === 'yielded' ? 'turn/yielded' : event.data.reason.kind === 'completed' ? 'turn/ended' : 'turn/failed', sessionId: session.id, turn: event.data.turn, reasonKind: event.data.reason.kind, text: replies.get(session.id) ?? '' }); rt.live.delete(session.id) }
  })
  // The production Bot task constructor is used. Only the public Session creation
  // adapter is fixture-owned; production openTaskPart permissions/history have a
  // separate regression in bot-tasks.test.js.
  rt.openTaskPart = async (target, from, base, options) => {
    assert.equal(options.fork, false)
    const sid = 'worker-' + randomUUID()
    const task = { ...base, sessionId: sid, segments: [] }
    ;(target.tasks ??= []).push(task)
    rt.taskOwners.set(sid, { botId: target.id, taskId: task.id }); rt.chatOwners.set(sid, target.id)
    plans.set(sid, typeof nextWorkerPlan === 'function' ? nextWorkerPlan(base) : [...nextWorkerPlan])
    const agent = await harness.create(SessionId(sid), { provider: 'agent-team-mock', model: 'worker' }, { cwd: target.workDir })
    assert.equal(agent.session.header.cwd, workerDir)
    return { task, sessionId: sid, forked: false }
  }
  botTasks.install(rt); agentTeam.install(rt); workflows.install(rt)
  ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask', reason: 'Isolated fixture filesystem write' } : next())
  ctx.on('approval/request', () => { approvalCount++; return 'allowed-once' })
  harness = await testkit.mountAgentLoopTestHarness(ctx)
  const one = await harness.create(SessionId('agent-one'), { provider: 'agent-team-mock', model: 'source' }, { cwd: sourceDir })
  const two = await harness.create(SessionId('agent-two'), { provider: 'agent-team-mock', model: 'source' }, { cwd: sourceDir })
  plans.set(one.session.id, [options => { for (const name of ['list_bots', 'delegate_work', 'answer_work', 'cancel_work', 'resume_work']) assert.ok(options.tools.some(tool => tool.name === name)); assert.ok(!options.tools.some(tool => ['create_bot', 'delete_bot', 'update_bot'].includes(tool.name))); return { text: 'An ordinary chat response.' } }])
  one.followup(sourceMessage('Hello, just chat. Do not start any work.'))
  await one.whenIdle()
  assert.equal(rt.coordDb.listWorks({ limit: null }).length, 0)
  results.push('Ordinary Agent chat receives discovery/delegation tools without management rights and creates no work')
  nextWorkerPlan = [{ tool: 'write', args: { file_path: 'report.txt', content: 'Actual public Harness worker report' } }, { text: 'Actual public Harness worker report' }]
  plans.set(one.session.id, [
    { tool: 'list_bots' }, options => { assert.deepEqual(JSON.parse(lastTool(options)).peers.map(bot => bot.id), ['peer']); return { tool: 'delegate_work', args: { to: 'Writer', goal: 'Write report.txt in your own workspace and return its report', request_id: 'report-one' } } },
    options => { assert.match(lastTool(options), /Delegated work #W/); return { text: 'Waiting for the report.' } },
    { tool: 'delegate_work', args: { to: 'Writer', goal: 'Thanks for the report' } },
    options => { assert.match(lastTool(options), /completed result/); return { text: 'Reported the completed result without another delegation.' } },
  ])
  one.followup(sourceMessage('Ask Writer to write the current report.'))
  await until(() => rt.agentTeam.views().some(view => view.status === 'done' && view.receiptDelivery.status === 'delivered'))
  await one.whenIdle()
  assert.equal(await readFile(join(workerDir, 'report.txt'), 'utf8'), 'Actual public Harness worker report')
  assert.equal(rt.coordDb.listWorks({ originKind: 'agent', limit: null }).filter(work => work.originKind === 'agent').length, 1)
  const work = rt.coordDb.listWorks({ limit: null }).find(work => work.originKind === 'agent')
  assert.equal(work.botId, 'peer'); assert.equal(work.parentWorkId, null)
  assert.equal(history.filter(item => item.sessionId === 'agent-two' && item.source?.replyTo === work.workId).length, 0)
  assert.equal(history.filter(item => item.sessionId === 'agent-one' && item.source?.replyTo === work.workId && item.source.role === 'reply').length, 1)
  results.push('Production delegate → fresh real Bot task → actual approved write in Bot directory → exact Agent receipt; no fake Bot/call or acknowledgement loop')
  nextWorkerPlan = base => [{ tool: 'ask_back', args: { work_id: base.workId, question: 'Which report format?' } }, { text: 'Actual Markdown report after the Agent answer' }]
  plans.set(one.session.id, [
    { tool: 'delegate_work', args: { to: 'Writer', goal: 'Ask which report format, then return it', request_id: 'report-question' } }, { text: 'Waiting for Writer.' },
    () => ({ tool: 'answer_work', args: { work_id: rt.agentTeam.views().find(view => view.pendingQuestion)?.id, answer: 'Markdown' } }), { text: 'Answered Writer.' }, { text: 'Reported the finished Markdown result.' },
  ])
  one.followup(sourceMessage('Ask Writer to check the format with me before writing.'))
  await until(() => rt.agentTeam.views().some(view => view.goal.startsWith('Ask which') && view.status === 'done' && view.receiptDelivery.status === 'delivered'))
  await one.whenIdle()
  const asked = rt.coordDb.listWorks({ limit: null }).find(work => work.meta?.goal?.startsWith('Ask which'))
  assert.equal(rt.coordDb.listWaits({ workId: asked.workId, kind: 'ask', status: 'resolved' }).length, 1)
  assert.ok(history.some(item => item.sessionId === asked.sessionId && item.source?.role === 'answer'))
  results.push('Actual worker ask_back yields; original Agent answer_work resumes the same task and receives its final result')
  const source = await resolveWorkflowContext(rt, one.session.id)
  const receipt = captureDelegation(rt, source, { to: 'Writer', goal: work.meta.goal }, 'Delegated work #' + work.workRef + ' to Writer.')
  assert.ok(receipt)
  assert.equal(captureDelegation(rt, await resolveWorkflowContext(rt, two.session.id), { to: 'Writer', goal: work.meta.goal }, 'Delegated work #' + work.workRef + ' to Writer.'), undefined)
  store = createWorkflowStore(home, rt.readOnly)
  const workflowId = randomUUID()
  store.write('items', { version: 1, id: workflowId, revision: 1, title: 'Agent delegated report', workflow: { version: 1, summary: 'Request and save the actual Writer report', args: {}, steps: [{ id: 'peer', kind: 'delegate', label: 'Writer report', tasks: [receipt] }, { id: 'save', kind: 'file', label: 'Save result', path: 'saved-peer-report.txt', content: { $step: 'peer', path: 'text' } }] }, source: { sessionId: one.session.id, kind: 'agent', ownerKey: 'agent:source', private: false }, status: 'active', shared: false, createdAt: Date.now(), updatedAt: Date.now() }, { create: true })
  nextWorkerPlan = [{ text: 'Actual saved Agent workflow teammate result' }]
  plans.set(one.session.id, [{ tool: 'read_workflow', args: { id: workflowId } }, { tool: 'run_workflow', args: { id: workflowId, revision: 1 } }, { text: 'Waiting for the saved workflow teammate result.' }, { text: 'Saved the teammate result.' }])
  one.followup(sourceMessage('Run the saved Agent delegated report workflow.'))
  await until(() => store.list('runs').some(run => run.workflowId === workflowId && run.status === 'done'))
  await one.whenIdle()
  assert.match(await readFile(join(sourceDir, 'saved-peer-report.txt'), 'utf8'), /Actual saved Agent workflow teammate result/)
  results.push('Real owned delegation capture → saved Agent workflow → public model tool dispatch → receipt-driven fixed-step continuation and approved file write')
  await rt.agentTeam.reconcile()
  const deliveriesBefore = history.filter(item => item.source?.role === 'reply').length
  const restarted = agentTeam.createAgentTeamService(rt)
  try { await restarted.reconcile(); await restarted.reconcile() } finally { restarted.dispose() }
  assert.equal(history.filter(item => item.source?.role === 'reply').length, deliveriesBefore)
  assert.equal((await rt.agentTeam.endpoint('list', { sessionId: two.session.id }, undefined, { localUI: true })).items.length, 0)
  results.push('Restarted receipt service reconciles durable public Session evidence without duplicate input and preserves two-session ownership')

  const foreground = await harness.create(SessionId('peer-main'), { provider: 'agent-team-mock', model: 'worker' }, { cwd: workerDir })
  // Model a historical descendant whose saved association is now the Bot's main Session.
  const oldChild = rt.coordDb.createWork({
    botId: 'peer', kind: 'task', parentWorkId: work.workId, status: 'done', sessionId: foreground.session.id,
  }).work
  const foregroundClaims = new Map()
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (agent === foreground) foregroundClaims.set(message.id, turn)
  })
  const foregroundEvents = start => history.slice(start).filter(event => event.sessionId === foreground.session.id)
  const initialReceipt = rt.coordDb.getWork(work.workId).apiMeta.agentReceipt
  const foregroundStart = history.length
  const followup = sourceMessage('Write a new foreground chat report.')
  plans.set(foreground.session.id, [
    { tool: 'write', args: { file_path: 'foreground.txt', content: 'Fresh work from the foreground conversation' } },
    { text: 'The foreground report is ready.' },
  ])
  foreground.followup(followup)
  await foreground.whenIdle()
  const foregroundTurn = foregroundEvents(foregroundStart)
  assert.deepEqual(foregroundTurn.filter(event => event.type === 'turn/end').map(event => event.reason), [{ kind: 'completed' }])
  assert.equal(foregroundTurn.filter(event => event.type === 'user/message' && event.messageId === followup.id).length, 1)
  assert.equal(await readFile(join(workerDir, 'foreground.txt'), 'utf8'), 'Fresh work from the foreground conversation')
  assert.equal(replies.get(foreground.session.id), 'The foreground report is ready.')
  assert.deepEqual(rt.coordDb.getWork(work.workId).apiMeta.agentReceipt, initialReceipt)
  results.push('A terminal Agent delegation child sharing the Bot main session cannot prevent a fresh foreground turn or its tool call')

  const staleDelivery = key => createUserMessage({
    content: [{ type: 'text', text: 'Obsolete coordinated input' }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', work: oldChild.workId, coordWorkId: oldChild.workId,
      coordClaimToken: 'settled-claim', coordDeliveryKey: key, idempotencyKey: key },
  })
  const mixedStart = history.length
  const mixed = staleDelivery('settled-mixed-delivery')
  const mixedUserInput = sourceMessage('Respond to the live input from this batch.')
  plans.set(foreground.session.id, [{ text: 'Only the live message entered.' }])
  // Public Harness claims pending next-step input with the next-turn follow-up.
  foreground.inject(mixed)
  foreground.followup(mixedUserInput)
  await foreground.whenIdle()
  const mixedTurn = foregroundEvents(mixedStart)
  assert.deepEqual(mixedTurn.filter(event => event.type === 'turn/end').map(event => event.reason), [{ kind: 'completed' }])
  assert.ok(foregroundClaims.has(mixed.id))
  assert.equal(foregroundClaims.get(mixed.id), foregroundClaims.get(mixedUserInput.id))
  assert.ok(mixedTurn.some(event => event.type === 'user/message' && event.messageId === mixedUserInput.id))
  assert.ok(!mixedTurn.some(event => event.messageId === mixed.id))
  assert.equal(replies.get(foreground.session.id), 'Only the live message entered.')

  const staleOnlyStart = history.length
  const modelRequestsBeforeStale = modelRequests.length
  const stale = staleDelivery('settled-only-delivery')
  foreground.send(stale, 'next-turn', true)
  await foreground.whenIdle()
  const staleTurn = foregroundEvents(staleOnlyStart)
  const endReasons = staleTurn.filter(event => event.type === 'turn/end').map(event => event.reason.kind)
  assert.equal(endReasons.length, 1)
  assert.ok(['blocked', 'completed'].includes(endReasons[0]), endReasons[0])
  assert.ok(foregroundClaims.has(stale.id))
  assert.ok(!staleTurn.some(event => event.messageId === stale.id))
  assert.equal(modelRequests.length, modelRequestsBeforeStale)
  assert.equal(foreground.inbox.nextTurn.length + foreground.inbox.nextStep.length, 0)
  assert.deepEqual(rt.coordDb.getWork(work.workId).apiMeta.agentReceipt, initialReceipt)
  results.push('Stale coordinated input is consumed without model calls or repeat errors, and valid input in the same batch enters normally')

  assert.ok(approvalCount >= 2)
  assert.equal(warnings.length, 0, warnings.join('\n'))
  const report = { harness: '@deepseek-ai/dsh 0.2.3-alpha.4', model: 'scripted mock, no API keys', results, approvalCount, modelRequests: modelRequests.length, agentWorks: rt.agentTeam.views().map(view => ({ workRef: view.workRef, status: view.status, receiptDelivery: view.receiptDelivery.status })), warnings }
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} catch (cause) {
  failed = true
  const report = { error: cause.stack, results, warnings, history: history.slice(-70), work: rt.agentTeam?.views(), modelRequests, runs: store?.list('runs') }
  if (process.argv[2]) await writeFile(process.argv[2] + '.failure', JSON.stringify(report, null, 2))
  console.error(cause.stack)
} finally {
  await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
}
if (failed) process.exitCode = 1
