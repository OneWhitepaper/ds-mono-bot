import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listWorkflowTargets, resolveWorkflowContext } from '../src/host/workflows/context.js'
import { captureWorkflowTurn } from '../src/host/workflows/transcript.js'
import { draftWorkflow } from '../src/shared/workflows/draft.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'

const text = value => [{ type: 'text', text: value }]
const event = (seq, type, data) => ({ seq, type, time: seq * 100, data })
const start = (seq, turn = 1) => event(seq, 'turn/start', { turn })
const end = (seq, turn = 1, kind = 'completed') => event(seq, 'turn/end', { turn, reason: { kind } })
const user = (seq, value = 'Create a greeting') => event(seq, 'user/message', { source: { kind: 'user' }, content: text(value) })
const call = (seq, id = 'write-1', name = 'write', args = { path: 'greeting.txt', content: 'Hello' }) => event(seq, 'tool/call', { callId: id, name, arguments: JSON.stringify(args) })
const result = (seq, id = 'write-1', value = 'Written', isError = false) => event(seq, 'tool/result', { message: { toolCallId: id, content: text(value), isError } })
const turn = () => [start(1), user(2), call(3), result(4), end(5)]

function runtime(events = turn(), { pageSize = 100, cold = false } = {}) {
  const bot = { id: 'bot', name: 'Bot', sessionId: 'main', private: false, conversations: [{ id: 'project', sessionId: 'project-now', segments: [{ sessionId: 'project-old' }] }] }
  const agentOwner = { id: 'agent', name: 'MoMo', sessions: ['agent-now'], sideSessions: [{ id: 'side', parentSessionId: 'agent-now' }], retiredSessions: ['agent-old'] }
  const agents = new Map(['main', 'project-now', 'agent-now', 'side'].map(id => [id, { id, status: 'idle', session: { id, header: { id, cwd: '/projects/current' } }, inbox: { nextStep: [], nextTurn: [] } }]))
  const requests = []
  const rt = {
    state: { bots: { bot }, agents: { agent: agentOwner }, rooms: {} },
    chatOwners: new Map([['main', 'bot'], ['project-now', 'bot']]), taskOwners: new Map(), groupOwners: new Map(), pastOwners: new Map([['project-old', { botId: 'bot' }]]), live: new Map(),
    load: async () => {}, readOnly: () => undefined,
    botOf: id => id === 'bot' ? bot : undefined,
    agentOf: id => ['agent-now', 'side'].includes(id) ? agentOwner : undefined,
    sessionFolder: session => session.header.cwd,
    resolveAgent: async id => agents.get(id),
    redactSecrets: value => value.replaceAll('vault-secret-value', '[hidden]'),
    ctx: { workspaceRegistry: { archivedSessionIds: [] }, get: name => name === 'agents' ? { get: id => cold ? undefined : agents.get(id) } : name === 'sessionQuery' ? {
      observeSession: async id => ({ header: agents.get(id)?.session.header, projections: { values: { workingDirectory: agents.get(id)?.session.header.cwd } }, [Symbol.dispose]() {} }),
    } : undefined },
    sessionEndpoint: async (action, body) => {
      requests.push({ action, ...body })
      const eligible = events.filter(item => (body.beforeSeq === undefined || item.seq < body.beforeSeq) && (body.throughSeq === undefined || item.seq <= body.throughSeq))
      const page = eligible.slice(-pageSize)
      return { cursor: events.at(-1)?.seq ?? -1, records: page.map(item => ({ type: 'event', event: item })), hasMore: eligible.length > page.length }
    },
  }
  return { rt, bot, agents, agentOwner, requests }
}

test('workflow context binds current Bot conversations and top-level Agents to server-owned scopes', async () => {
  const { rt } = runtime()
  const main = await resolveWorkflowContext(rt, 'main', { write: true })
  const project = await resolveWorkflowContext(rt, 'project-now')
  const agent = await resolveWorkflowContext(rt, 'agent-now', { write: true })
  assert.equal(main.kind, 'bot')
  assert.equal(main.ownerKey, 'bot:bot')
  assert.equal(project.ownerKey, main.ownerKey)
  assert.equal(project.logicalAddress, 'conversation:bot:project')
  assert.equal(project.conversationId, 'project')
  assert.notEqual(project.scopeKey, main.scopeKey)
  assert.equal(agent.ownerKey, 'agent:agent')
  assert.equal(agent.kind, 'agent')
  assert.equal(agent.agent.id, 'agent-now')
  assert.equal(agent.busy, false)
})

test('workflow targets omit old parts, side sessions, tasks, groups and archived conversations', async () => {
  const { rt, bot } = runtime()
  for (const id of ['project-old', 'side', 'agent-old', 'missing', { sessionId: 'main', ownerKey: 'forged' }]) {
    await assert.rejects(resolveWorkflowContext(rt, id), { code: 'workflow/ineligible-session' })
  }
  rt.taskOwners.set('main', { botId: 'bot', taskId: 'task' })
  await assert.rejects(resolveWorkflowContext(rt, 'main'), { code: 'workflow/ineligible-session' })
  rt.taskOwners.clear()
  rt.groupOwners.set('main', { botId: 'bot', roomId: 'room' })
  await assert.rejects(resolveWorkflowContext(rt, 'main'), { code: 'workflow/ineligible-session' })
  rt.groupOwners.clear()
  bot.conversations[0].archived = true
  rt.ctx.workspaceRegistry.archivedSessionIds = ['main']
  assert.deepEqual((await listWorkflowTargets(rt)).map(item => item.sessionId), ['agent-now'])
})

test('workflow context rejects read-only writes, subagent headers and changed ownership during resolution', async () => {
  const { rt, agents } = runtime()
  rt.readOnly = () => 'Another host owns this team'
  await assert.rejects(resolveWorkflowContext(rt, 'main', { write: true }), { code: 'workflow/read-only' })
  rt.readOnly = () => undefined
  agents.get('main').session.header.origin = 'subagent'
  await assert.rejects(resolveWorkflowContext(rt, 'main'), { code: 'workflow/ineligible-session' })
  delete agents.get('main').session.header.origin
  rt.resolveAgent = async id => { rt.state.bots.bot.sessionId = 'replacement'; return agents.get(id) }
  await assert.rejects(resolveWorkflowContext(rt, 'main', { write: true }), { code: 'workflow/ineligible-session' })
})

test('cold context reads passively, reports current folder and local CLI capture limits', async () => {
  const { rt } = runtime(turn(), { cold: true })
  rt.isLocalAgentSession = () => true
  rt.resolveAgent = () => { throw new Error('Read must not activate') }
  const context = await resolveWorkflowContext(rt, 'main')
  assert.equal(context.cwd, '/projects/current')
  assert.equal(context.executionKind, 'local_cli')
  assert.equal(context.captureSupported, false)
  await assert.rejects(captureWorkflowTurn(rt, context), { code: 'workflow/capture-unsupported' })
})

test('workflow context derives busy state from public live Agent and queued input', async () => {
  const { rt, agents } = runtime()
  agents.get('main').inbox.nextTurn.push({ id: 'queued' })
  assert.equal((await resolveWorkflowContext(rt, 'main')).busy, true)
})

test('workflow context ignores known passive snapshots but keeps unknown or waking input busy', async () => {
  const { rt, agents } = runtime()
  const agent = agents.get('main')
  agent.inbox.nextStep = ['working-directory', 'runtime-context', 'time-context', 'ds-bot-time-context', 'bot-memory', 'skill-catalog', 'compact-checkpoint']
    .map(kind => ({ source: { kind } }))
  agent.inbox.nextStep.push({ source: { kind: SOURCE_KIND, role: 'note' } })
  assert.equal((await resolveWorkflowContext(rt, 'main')).busy, false)
  agent.inbox.nextStep.push({ source: { kind: 'unknown', silent: true, form: 'snapshot' } })
  assert.equal((await resolveWorkflowContext(rt, 'main')).busy, true)
  agent.inbox.nextStep.pop()
  agent.inbox.nextStep.push({ source: { kind: SOURCE_KIND, role: 'request' } })
  assert.equal((await resolveWorkflowContext(rt, 'main')).busy, true)
  agent.inbox.nextStep.pop()
  agent.status = 'running'
  assert.equal((await resolveWorkflowContext(rt, 'main')).busy, true)
})

test('captures exactly one completed turn through bounded public pages in dispatch order', async () => {
  const events = [...turn(), start(6, 2), user(7, 'Second request'), call(8, 'second'), result(9, 'second'), end(10, 2)]
  const { rt, requests } = runtime(events, { pageSize: 3 })
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'), { turn: 1 })
  assert.equal(captured.turn, 1)
  assert.equal(captured.firstSeq, 1)
  assert.equal(captured.lastSeq, 5)
  assert.deepEqual(captured.messages.map(message => message.role), ['user', 'bot'])
  assert.equal(captured.messages[1].tool.name, 'Write')
  assert.equal(captured.messages[1].tool.nativeName, 'write')
  assert.deepEqual(JSON.parse(captured.messages[1].tool.input), { path: 'greeting.txt', content: 'Hello', file_path: 'greeting.txt' })
  assert.equal(captured.messages[1].tool.output, 'Written')
  assert.ok(requests.every(request => request.action === 'page' && request.sessionId === 'main'))
  assert.ok(requests.slice(1).every(request => request.throughSeq === 10))
})

test('latest capture does not combine completed turns with a running suffix', async () => {
  const { rt } = runtime([...turn(), start(6, 2), user(7, 'Still running')], { pageSize: 2 })
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'), { turn: 'latest' })
  assert.equal(captured.turn, 1)
  assert.equal(captured.messages.length, 2)
})

test('explicit failed or incomplete turns are rejected without selecting an older turn', async () => {
  for (const events of [[start(1), user(2), end(3, 1, 'error')], [start(1), user(2)]]) {
    const { rt } = runtime(events)
    await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'), { turn: 1 }), { code: 'workflow/incomplete-turn' })
  }
})

test('captures native and PTC calls once, omits wrapper and workflow tools, and preserves dispatch order', async () => {
  const events = [start(1), user(2), call(3, 'program', 'run_code', { code: 'irrelevant wrapper' }),
    event(4, 'tool/ptc-dispatch-start', { parentCallId: 'program', subCallId: 'sub-1', name: 'write', arguments: { path: 'one.txt', content: 'One' } }),
    event(5, 'tool/ptc-dispatch-start', { parentCallId: 'program', subCallId: 'sub-2', name: 'bash', arguments: { command: 'echo done' } }),
    event(6, 'tool/ptc-dispatch', { parentCallId: 'program', subCallId: 'sub-2', name: 'bash', arguments: { command: 'echo done' }, content: text('done'), isError: false }),
    event(7, 'tool/ptc-dispatch', { parentCallId: 'program', subCallId: 'sub-1', name: 'write', content: text('Written'), isError: false }),
    result(8, 'program'), call(9, 'self', 'workflow_save', { raw: 'must disappear' }), result(10, 'self'), end(11)]
  const { rt } = runtime(events, { pageSize: 2 })
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  assert.deepEqual(captured.messages.flatMap(message => message.tool ? [message.tool.itemId] : []), ['sub-1', 'sub-2'])
  assert.equal(JSON.parse(captured.messages[2].tool.input).cwd, '.')
  assert.equal(JSON.stringify(captured).includes('must disappear'), false)
})

test('failed, orphan, duplicate and unfinished calls never enter a saved capture', async () => {
  const cases = [
    [start(1), user(2), call(3), end(4)],
    [start(1), user(2), call(3), result(4, 'write-1', 'failed', true), end(5)],
    [start(1), user(2), result(3, 'orphan'), end(4)],
    [start(1), user(2), call(3), result(4), result(5), end(6)],
    [start(1), user(2), call(3, 'program', 'run_code'), result(4, 'program'), end(5)],
  ]
  for (const events of cases) {
    const { rt } = runtime(events)
    await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/incomplete-calls' })
  }
})

test('compaction replacements cannot overwrite the actual successful result', async () => {
  const replacement = { ...result(5, 'write-1', 'replacement'), surfaceOp: 'replace' }
  const { rt } = runtime([start(1), user(2), call(3), result(4), replacement, end(6)])
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  assert.equal(captured.messages[1].tool.output, 'Written')
})

test('rejects missing event sequences, stalled pages and page budget exhaustion', async () => {
  const { rt } = runtime([start(1), user(2), call(4), result(5), end(6)])
  await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/history-gap' })
  rt.sessionEndpoint = async () => ({ cursor: 5, hasMore: true, records: [result(4), end(5)].map(item => ({ event: item })) })
  await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/history-gap' })
  let calls = 0
  rt.sessionEndpoint = async () => ({ cursor: 1000, hasMore: true, records: [{ event: event(1000 - calls++, 'unrelated', {}) }] })
  await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/capture-limit' })
  assert.ok(calls <= 20)
})

test('sanitizes user text, nested arguments and results before returning draft input', async () => {
  const events = [start(1), user(2, 'Use vault-secret-value'), call(3, 'write-1', 'custom_tool', { password: 'fixture-unregistered-password', nested: { authorization: 'Bearer hidden-token', value: 'vault-secret-value' } }), result(4, 'write-1', 'Authorization: Bearer output-token\nCookie: session=private\nvault-secret-value'), end(5)]
  const { rt } = runtime(events)
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  const serialized = JSON.stringify(captured)
  for (const secret of ['vault-secret-value', 'fixture-unregistered-password', 'hidden-token', 'output-token', 'session=private']) assert.equal(serialized.includes(secret), false)
  assert.equal(captured.redacted, true)
  assert.equal(events[2].data.arguments.includes('fixture-unregistered-password'), true, 'source events remain unchanged')
})

test('rejects scope forgery, folder drift, ownership switches, private changes and cross-folder turns', async () => {
  const { rt, agents, bot } = runtime()
  const context = await resolveWorkflowContext(rt, 'main')
  await assert.rejects(captureWorkflowTurn(rt, { ...context, ownerKey: 'bot:foreign' }), { code: 'workflow/stale-context' })
  agents.get('main').session.header.cwd = '/projects/elsewhere'
  await assert.rejects(captureWorkflowTurn(rt, context), { code: 'workflow/stale-context' })
  agents.get('main').session.header.cwd = context.cwd
  bot.private = true
  await assert.rejects(captureWorkflowTurn(rt, context), { code: 'workflow/stale-context' })
  bot.private = false
  const original = rt.sessionEndpoint
  rt.sessionEndpoint = async (...args) => { const page = await original(...args); bot.sessionId = 'replacement'; return page }
  await assert.rejects(captureWorkflowTurn(rt, context), { code: 'workflow/ineligible-session' })
  const changed = runtime([start(1), user(2), event(3, 'working-directory/change', { cwd: '/other' }), call(4), result(5), end(6)])
  await assert.rejects(captureWorkflowTurn(changed.rt, await resolveWorkflowContext(changed.rt, 'main')), { code: 'workflow/scope-changed' })
})

test('Windows scopes normalize separators and case without merging different drives', async () => {
  const { rt, agents } = runtime()
  agents.get('main').session.header.cwd = 'C:\\Projects\\Current\\'
  const first = await resolveWorkflowContext(rt, 'main')
  agents.get('main').session.header.cwd = 'c:/projects/current'
  assert.equal((await resolveWorkflowContext(rt, 'main')).scopeKey, first.scopeKey)
  agents.get('main').session.header.cwd = 'D:\\Projects\\Current'
  assert.notEqual((await resolveWorkflowContext(rt, 'main')).scopeKey, first.scopeKey)
})

test('capture rejects non-user trigger-only and text-only turns instead of inventing replayable actions', async () => {
  for (const events of [[start(1), event(2, 'user/message', { source: { kind: 'runtime-context' }, content: text('private host context') }), call(3), result(4), end(5)], [start(1), user(2), end(3)]]) {
    const { rt } = runtime(events)
    await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/no-actions' })
  }
})

test('capture keeps successful delegation receipt and removes previous approval grant parameters', async () => {
  const events = [start(1), user(2), call(3, 'delegate', 'delegate_work', { bot: 'Helper', message: 'Review the file' }), result(4, 'delegate', 'Work #W123 accepted'), call(5, 'shell', 'bash', { command: 'echo done', workdir: '/projects/current/sub', sandbox_permissions: 'require_escalated', prefix_rule: ['echo'], justification: 'Previous authorization' }), result(6, 'shell'), end(7)]
  const { rt } = runtime(events)
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  assert.equal(captured.messages[1].tool.nativeName, 'delegate_work')
  assert.equal(captured.messages[1].tool.output, 'Work #W123 accepted')
  assert.deepEqual(JSON.parse(captured.messages[2].tool.input), { command: 'echo done', workdir: 'sub', cwd: 'sub' })
})

test('captured shell command text is preserved instead of rewriting source workspace literals', async () => {
  const command = 'cat "/projects/current/report.txt" && printf "%s" /projects/current-sibling/report.txt'
  const events = [start(1), user(2), call(3, 'shell', 'bash', { command, workdir: '/projects/current' }), result(4, 'shell'), end(5)]
  const { rt } = runtime(events)
  const captured = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  assert.deepEqual(JSON.parse(captured.messages[1].tool.input), { command, workdir: '.', cwd: '.' })
  assert.equal(JSON.parse(events[2].data.arguments).command, command)
})

test('source-bound shell actions become neutral manual steps without storing the original command', async () => {
  const commands = [
    'cat "/"Users/example/source/report.txt > copy.txt', "cat '/'Users/example/source/report.txt > copy.txt",
    'cat /""Users/example/source/report.txt > copy.txt', 'cat "."./outside.txt > copy.txt',
    String.raw`cat C"":\source\report.txt > copy.txt`, 'cat /projects/current/report.txt',
    'cat "/Users/<user>/source/report.txt"', String.raw`cat "C:\source\report.txt"`, 'cd .. && npm test',
  ]
  for (const command of commands) {
    const events = [start(1), user(2, 'Read the report'), call(3, 'shell', 'bash', { command }), result(4, 'shell'), end(5)]
    const { rt } = runtime(events)
    const context = await resolveWorkflowContext(rt, 'main')
    const captured = await captureWorkflowTurn(rt, context)
    const { workflow } = draftCapturedWorkflow(rt, context, captured)
    assert.equal(workflow.steps.length, 1)
    assert.equal(workflow.steps[0].kind, 'ai', command)
    assert.equal(JSON.stringify(workflow).includes(command), false)
    assert.equal(JSON.stringify(workflow).includes('/source/'), false)
    assert.equal(JSON.stringify(workflow).includes('/projects/current/'), false)
  }
  for (const command of ['printf hello > "report.txt"', 'cat "reports/"result.txt > copy.txt', "cat 'reports/'result.txt > copy.txt"]) {
    const events = [start(1), user(2, 'Write the report'), call(3, 'shell', 'bash', { command }), result(4, 'shell'), end(5)]
    const { rt } = runtime(events)
    const context = await resolveWorkflowContext(rt, 'main')
    const { workflow } = draftCapturedWorkflow(rt, context, await captureWorkflowTurn(rt, context))
    assert.equal(workflow.steps[0].kind, 'shell', command)
    assert.equal(workflow.steps[0].run, command)
  }
})

test('credential and administration calls are refused before their input or result can leave capture', async () => {
  for (const name of ['request_secret', 'secret_store', 'api_token_create', 'create_bot', 'update_bot', 'update_group', 'capability_install', 'schedule_create']) {
    const { rt } = runtime([start(1), user(2), call(3, 'unsafe', name, { data: 'sensitive credential or administration detail' }), result(4, 'unsafe', 'private result'), end(5)])
    await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), failure => failure.code === 'workflow/unsafe-tool' && !failure.message.includes('sensitive') && !failure.message.includes('private result'))
  }
})

test('file paths are relative only inside the verified POSIX or Windows workspace', async () => {
  for (const [cwd, path, expected] of [
    ['/projects/current', '/projects/current/sub/a.txt', 'sub/a.txt'],
    ['C:\\Projects\\Current', 'c:/projects/current/sub/a.txt', 'sub/a.txt'],
    ['/var/project', '/var/project/a.txt', 'a.txt'],
  ]) {
    const { rt, agents } = runtime([start(1), user(2), call(3, 'write-1', 'write', { path, content: 'Hi' }), result(4), end(5)])
    agents.get('main').session.header.cwd = cwd
    if (cwd.startsWith('/var')) rt.real = async value => value.replace('/var/', '/private/var/')
    const capture = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
    assert.equal(JSON.parse(capture.messages[1].tool.input).file_path, expected)
  }
  for (const path of ['/projects/current-other/a.txt', '../outside.txt', 'D:\\Projects\\a.txt']) {
    const { rt } = runtime([start(1), user(2), call(3, 'write-1', 'write', { path, content: 'Hi' }), result(4), end(5)])
    await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/scope-changed' })
  }
})

test('an old local-CLI turn stays unsupported after switching the current model', async () => {
  const { rt } = runtime([start(1), user(2), event(3, 'request/context', { provider: 'local-codex' }), call(4), result(5), end(6)])
  await assert.rejects(captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main')), { code: 'workflow/capture-unsupported' })
})

test('capture checks cancellation and detects the missing latest committed event', async () => {
  const { rt } = runtime()
  const context = await resolveWorkflowContext(rt, 'main')
  const stop = new AbortController()
  stop.abort()
  await assert.rejects(captureWorkflowTurn(rt, context, { signal: stop.signal }), { name: 'AbortError' })
  rt.sessionEndpoint = async () => ({ cursor: 9, hasMore: false, records: turn().map(item => ({ event: item })) })
  await assert.rejects(captureWorkflowTurn(rt, context), { code: 'workflow/history-gap' })
})

test('captured DSH actions feed the upstream drafter without copying source folders or masked contents', async () => {
  const events = [start(1), user(2, 'Write two documents'), call(3, 'first', 'write', { path: '/projects/current/first.txt', content: 'First document' }), result(4, 'first'), call(5, 'second', 'write', { path: '/projects/current/second.txt', content: 'Second document' }), result(6, 'second'), end(7)]
  const { rt } = runtime(events)
  const capture = await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))
  const drafted = draftWorkflow(capture.messages)
  assert.equal(drafted.workflow.version, 1)
  assert.equal(drafted.workflow.steps.length, 2)
  assert.ok(drafted.workflow.steps.every(step => step.kind === 'file'))
  assert.equal(JSON.stringify(drafted.workflow).includes('/projects/current'), false)
  events[2] = call(3, 'first', 'write', { path: 'first.txt', content: 'vault-secret-value' })
  const redacted = draftWorkflow((await captureWorkflowTurn(rt, await resolveWorkflowContext(rt, 'main'))).messages)
  assert.equal(redacted.workflow.steps[0].kind, 'ai')
  assert.equal(JSON.stringify(redacted).includes('vault-secret-value'), false)
})
