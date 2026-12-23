import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { PtcInspectableValue, PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import * as filesystemTools from '@deepseek-ai/dsh-tool-fs'
import { CodeModeRegistry } from '../src/host/code-mode.js'
import { captureDelegation, createWorkflowExecutors, HARNESS_APP } from '../src/host/workflows/replay.js'
import { parseWorkflow, relativeWorkflowPath } from '../src/host/workflows/data.js'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// The actual DSH registries and policy pipeline run; only their process runtime
// is replaced, so this contract test has no subprocess, network or user files.
async function fixture(t, mode = 'native', { openTurn = true } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'momo-scoped-workflow-'))
  const root = new Context()
  t.after(async () => { await root.fiber.dispose(); rmSync(workspace, { recursive: true, force: true }) })
  class ProgramFixture extends PtcRuntime {
    language = 'typescript'
    isolation = 'workflow-contract-test'
    programFormat = 'function-body'
    resolve(request) { return { ...request, cwd: workspace, timeoutMs: 5_000 } }
    async run(spec) {
      const logs = []
      const functions = spec.bindings.find(binding => binding.global === 'tools').functions
      const tools = Object.fromEntries(Object.entries(functions).map(([name, execute]) => [name, async args => {
        const result = await execute(args)
        // The runtime seam delivers inspectable wrappers as their JSON value.
        return result instanceof PtcInspectableValue ? result.value : result
      }]))
      try {
        await new AsyncFunction('tools', 'console', spec.program)(tools, { log: text => logs.push(String(text)) })
        return { output: logs.map(text => ({ type: 'text', text })) }
      } catch (error) {
        return { output: logs.map(text => ({ type: 'text', text })), error: { kind: 'exception', message: error.message } }
      }
    }
  }
  if (mode !== 'native') await root.plugin(ProgramFixture)
  await mountAgentLoopTestDependencies(root, { tools: { mode: mode === 'ptc' ? 'ptc' : 'native' } })
  await root.plugin(ApprovalService)
  await provideWorkingDirectoryFixture(root, workspace)
  const events = []
  root.on('session/event', (_session, event) => { events.push(event) })
  const session = await createLiveSession(root, { id: SessionId(`workflow-${mode}`), meta: { cwd: workspace } })
  if (openTurn) session.append('turn/start', { turn: 1 })
  const agent = { id: session.id, session }
  const scope = createScope(root, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  let owned
  if (mode === 'code-only') {
    await scope.ctx.plugin({ inject: ['tools', 'systemPrompt', 'ptcRuntime'], apply(ctx) {
      owned = new CodeModeRegistry(ctx, { mode: 'code-only' })
      owned.mountRoot()
    } })
  }
  const context = { kind: 'agent', agent, sessionId: session.id, cwd: workspace }
  let checkpoints = 0
  const rt = {
    ctx: root,
    codeModeRegistryFor: () => owned,
    connectorsView: () => ({ connectors: [{ id: 'fixture' }] }),
    redactSecrets: text => text.replaceAll('fixture-private-value', '••••••'),
  }
  const executors = createWorkflowExecutors(rt, {
    runId: 'contract-run', resolveTarget: async () => context,
    beforeDispatch() { checkpoints += 1 }, noteReceipt() {}, stepId: () => 's1',
  })
  function register(name, execute) {
    return root.tools.register(defineTool({
      name, description: 'Workflow contract fixture', parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute,
    }))
  }
  const callFile = (content = 'saved') => executors.file({ path: 'result.txt', content, signal: new AbortController().signal })
  return { root, agent, scope, session, rt, register, executors, callFile, context, events, workspace, checkpoints: () => checkpoints }
}

for (const mode of ['native', 'ptc', 'code-only']) {
  test(`${mode} replay uses the exact target Agent and its scoped tools`, async t => {
    const f = await fixture(t, mode)
    const seen = []
    f.register('write', async () => 'global')
    await f.scope.ctx.plugin({ inject: ['tools'], apply(ctx) {
      ctx.tools.register(defineTool({
        name: 'write', description: 'Scoped fixture', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute(args, exec) { seen.push({ args, agent: exec.agent }); return 'scoped' },
      }))
    } })
    const output = await f.callFile()
    assert.deepEqual(output, { ok: true, output: 'scoped' })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].agent, f.agent)
    assert.deepEqual(seen[0].args, { file_path: 'result.txt', content: 'saved' })
    assert.equal(f.checkpoints(), 1)
  })

  test(`${mode} replay obeys the real guard and pre-execute denial`, async t => {
    const f = await fixture(t, mode)
    let executed = 0
    f.register('write', async () => { executed += 1; return 'written' })
    const unguard = f.root.tools.guard(exec => exec.name === 'write' ? 'Fixture guard refused write' : undefined)
    const guard = await f.callFile()
    assert.equal(guard.ok, false)
    assert.match(guard.error, /Fixture guard refused write/)
    unguard()
    f.root.on('tools/pre-execute', (exec, next) => exec.name === 'write'
      ? { kind: 'deny', reason: 'Fixture policy refused write' }
      : next())
    const policy = await f.callFile()
    assert.equal(policy.ok, false)
    assert.match(policy.error, /Fixture policy refused write/)
    assert.equal(executed, 0)
  })

  test(`${mode} replay asks real scoped approval and records its durable decision`, async t => {
    const f = await fixture(t, mode)
    let executed = 0
    const asks = []
    let siblingAsks = 0
    const sibling = { id: 'sibling', session: await createLiveSession(f.root, { id: SessionId('sibling') }) }
    const siblingScope = createScope(f.root, sibling)
    t.after(() => siblingScope.dispose())
    siblingScope.ctx.on('approval/request', () => { siblingAsks += 1; return 'rejected' })
    f.register('write', async () => { executed += 1; return 'written' })
    f.root.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask', reason: 'Fixture write needs approval' } : next())
    f.scope.ctx.on('approval/request', req => { asks.push(req); return 'allowed-once' })
    assert.deepEqual(await f.callFile(), { ok: true, output: 'written' })
    assert.equal(executed, 1)
    assert.equal(asks.length, 1)
    assert.equal(siblingAsks, 0)
    assert.equal(asks[0].agent, f.agent)
    const events = f.events.filter(event => event.type === 'approval/asked' || event.type === 'approval/decided')
    assert.deepEqual(events.map(event => event.type), ['approval/asked', 'approval/decided'])
    assert.equal(events[1].data.outcome, 'allowed-once')
  })

  test(`${mode} replay honors the target Session's real filesystem sandbox mode`, async t => {
    const f = await fixture(t, mode)
    await f.root.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: f.workspace })
    await f.root.plugin(SandboxedFileSystem, { cwd: f.workspace })
    await f.root.plugin(filesystemTools, { read: false, readImage: false, edit: false, applyPatch: false })
    f.session.append('sandbox/mode', { mode: 'read-only' })
    const denied = await f.callFile('must not write')
    assert.equal(denied.ok, false)
    assert.match(denied.error, /sandbox.*read-only/)
    assert.equal(existsSync(join(f.workspace, 'result.txt')), false)
    f.session.append('sandbox/mode', { mode: 'workspace-write' })
    const allowed = await f.callFile('workspace content')
    assert.equal(allowed.ok, true, allowed.error)
    assert.equal(readFileSync(join(f.workspace, 'result.txt'), 'utf8'), 'workspace content')
  })

  test(`${mode} replay does not execute when approval is rejected or unavailable`, async t => {
    const f = await fixture(t, mode)
    let executed = 0
    f.register('write', async () => { executed += 1; return 'written' })
    f.root.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask', reason: 'Fixture approval' } : next())
    assert.equal((await f.callFile()).ok, false)
    f.root.on('approval/request', () => 'rejected')
    assert.equal((await f.callFile()).ok, false)
    assert.equal(executed, 0)
    const outcomes = f.events.filter(event => event.type === 'approval/decided').map(event => event.data.outcome)
    assert.deepEqual(outcomes, ['unavailable', 'rejected'])
  })

  test(`${mode} replay cannot bypass the Session's never-approve policy`, async t => {
    const f = await fixture(t, mode)
    let asks = 0
    let executed = 0
    f.register('write', async () => { executed += 1; return 'written' })
    f.root.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask', reason: 'Needs approval' } : next())
    f.root.on('approval/request', () => { asks += 1; return 'allowed-once' })
    setApprovalPolicy(f.session, 'never')
    assert.equal((await f.callFile()).ok, false)
    assert.equal(asks, 0)
    assert.equal(executed, 0)
  })

  test(`${mode} replay retains post-policy canonical values and scrubs private output`, async t => {
    const f = await fixture(t, mode)
    f.register('read', async () => ({ internal: 'must not survive post policy' }))
    f.root.on('tools/post-execute', (exec, _result, next) => exec.name === 'read'
      ? { kind: 'accept', value: { safe: 'public', token: 'fixture-private-value', note: 'contains fixture-private-value' } }
      : next())
    const output = await f.executors.app({ app: HARNESS_APP, tool: 'read', args: { file_path: 'note.txt' }, signal: new AbortController().signal })
    assert.deepEqual(output, { ok: true, output: { safe: 'public', note: 'contains ••••••' } })
  })
}

test('an idle Session cannot ask real DSH approval outside a turn and fails closed', async t => {
  const f = await fixture(t, 'native', { openTurn: false })
  let executed = 0
  f.register('write', async () => { executed += 1; return 'written' })
  f.root.on('tools/pre-execute', () => ({ kind: 'ask', reason: 'Requires an actual turn' }))
  f.root.on('approval/request', () => 'allowed-once')
  const output = await f.callFile()
  assert.equal(output.ok, false)
  assert.match(output.error, /outside an open turn/)
  assert.equal(executed, 0)
})

test('native replay cannot escape scoped tool restrictions or a changed target identity', async t => {
  const f = await fixture(t)
  let executed = 0
  f.register('write', async () => { executed += 1; return 'written' })
  await f.scope.ctx.plugin({ inject: ['tools'], apply(ctx) { ctx.tools.restrict({ deny: ['write'] }) } })
  assert.equal((await f.callFile()).ok, false)
  f.context.sessionId = 'different-session'
  assert.equal((await f.callFile()).ok, false)
  assert.equal(executed, 0)
})

test('a known connector dispatch is scoped and invalid saved approval options never reach DSH', async t => {
  const f = await fixture(t)
  const seen = []
  f.register('mcp__fixture__lookup', async (args, exec) => { seen.push({ args, agent: exec.agent }); return { found: true } })
  const input = { app: 'fixture', tool: 'mcp__fixture__lookup', args: { query: 'item' }, signal: new AbortController().signal }
  assert.deepEqual(await f.executors.app(input), { ok: true, output: { found: true } })
  assert.equal(seen[0].agent, f.agent)
  assert.equal((await f.executors.app({ ...input, args: { approval: 'granted' } })).ok, false)
  assert.equal(seen.length, 1)
})

test('delegation capture validates both Bot identities against the tracked receipt', () => {
  const target = { id: 'receiver', name: 'Receiver' }
  const rt = { findBot: () => target, resolveWork: () => ({ id: 'tracked-work', work: { from: 'caller', to: 'receiver' } }) }
  const context = { kind: 'bot', botId: 'caller' }
  assert.deepEqual(captureDelegation(rt, context, { to: 'Receiver', goal: 'Check report' }, 'Delegated work #W7 to Receiver.'), { bot: target, message: 'Check report' })
  assert.equal(captureDelegation(rt, { ...context, botId: 'different-caller' }, { to: 'Receiver', goal: 'Check report' }, 'Delegated work #W7 to Receiver.'), undefined)
  assert.equal(captureDelegation(rt, context, { to: 'Receiver', goal: 'Check report', deliver_to: 'user' }, 'Delegated work #W7 to Receiver.'), undefined)
})

test('shell replay refuses local absolute paths and non-workspace navigation before dispatch', async t => {
  const f = await fixture(t)
  let executions = 0
  f.register('bash', async () => { executions += 1; return { kind: 'foreground', exitCode: 0, stdout: { text: 'ok' } } })
  const commands = [
    'cat "/"Users/example/source/report.txt', "cat '/'Users/example/source/report.txt",
    'cat /""Users/example/source/report.txt', 'cat "."./outside.txt', String.raw`cat C"":\source\report.txt`,
    'cat /source/report.txt', 'cat "/Users/<user>/source/report.txt"', "cat '/home/user/source/report.txt'",
    'cat /var/folders/example/source/report.txt', 'cat /private/var/folders/example/source/report.txt',
    String.raw`cat "C:\source\report.txt"`, 'cat C:/source/report.txt', String.raw`cat "\\server\share\report.txt"`,
    'cd /source && npm test', 'cd / && npm test', 'cd .. && npm test', 'cd ../sibling && npm test', 'cd', 'cd -', 'cd "$HOME"',
    'cp local.txt ../outside.txt', 'cat "sub/../../outside.txt"', 'echo hello > ~/outside.txt',
    'curl https://example.test;/source/script.sh', 'curl https://example.test&/source/script.sh',
    'git -C/source status', String.raw`git -CC:\source status`, 'curl "file:///source/report.txt"',
  ]
  for (const command of commands) {
    const result = await f.executors.shell({ command, where: 'bot', signal: new AbortController().signal })
    assert.equal(result.ok, false, command)
  }
  assert.equal(executions, 0)
  assert.equal(f.checkpoints(), 0)
  const input = await f.executors.shell({ command: 'cat "$OMB_ARG_PATH"', env: { OMB_ARG_PATH: '/source/report.txt' }, where: 'bot', signal: new AbortController().signal })
  assert.equal(input.ok, false)
  assert.equal(executions, 0)
})

test('shell replay preserves ordinary relative commands, quoted filenames and URL destinations', async t => {
  const f = await fixture(t)
  const seen = []
  f.register('bash', async args => { seen.push(args); return { kind: 'foreground', exitCode: 0, stdout: { text: 'ok' } } })
  const commands = [
    'cat "reports/"result.txt', "cat 'reports/'result.txt", 'cat re""port.txt',
    'npm test', 'git status --short', 'cat "relative report.txt"', 'cd output && npm test', 'cc -Iinclude/sub source.c',
    'cd ./output && npm test', 'cd "$PWD" && npm test', 'cd "${PWD}/output" && npm test', "sed 's/foo/bar/g' input.txt", "awk '{ print $1 / 2 }' input.txt",
    'curl --output "relative result.txt" "https://example.test/data?path=/source&next=../foo"',
  ]
  for (const command of commands) {
    assert.equal((await f.executors.shell({ command, where: 'bot', signal: new AbortController().signal })).ok, true, command)
  }
  assert.deepEqual(seen.map(args => args.command), commands)
  for (const value of ['', 'cd', 'hello world']) {
    assert.equal((await f.executors.shell({ command: 'printf "%s" "$OMB_ARG_TEXT"', env: { OMB_ARG_TEXT: value }, where: 'bot', signal: new AbortController().signal })).ok, true, value)
  }
})

test('manually edited shell steps cannot save absolute locations or outside navigation', () => {
  const rt = { redactSecrets: text => text }
  const workflow = run => ({ version: 1, summary: 'A command', args: {}, steps: [{ id: 's1', label: 'Command', kind: 'shell', where: 'bot', run }] })
  const commands = [
    'cat "/"Users/example/source/report.txt', 'cat "."./outside.txt', String.raw`cat C"":\source\report.txt`,
    'cat /source/report.txt', String.raw`cat "C:\source\report.txt"`, 'cd .. && npm test',
  ]
  for (const command of commands) {
    assert.throws(() => parseWorkflow(rt, workflow(command)), /workspace|relative|portable/i, command)
  }
  assert.equal(parseWorkflow(rt, workflow('cat "report.txt"')).steps[0].run, 'cat "report.txt"')
})

test('workflow paths use their owning OS semantics and reject cross-platform absolutes', () => {
  assert.equal(relativeWorkflowPath('/target', String.raw`C:\outside\report.txt`, { capture: true }), undefined)
  assert.equal(relativeWorkflowPath('/target', String.raw`\\server\share\report.txt`, { capture: true }), undefined)
  assert.equal(relativeWorkflowPath('C:\\target', 'c:/TARGET/sub/report.txt', { capture: true }), 'sub/report.txt')
  assert.equal(relativeWorkflowPath('C:\\target', 'D:/outside/report.txt', { capture: true }), undefined)
  assert.equal(relativeWorkflowPath('C:\\target', '/outside/report.txt', { capture: true }), undefined)
  assert.equal(relativeWorkflowPath('C:\\target', '../outside.txt', { capture: true }), undefined)
  assert.equal(relativeWorkflowPath('/target', 'sub/report.txt'), 'sub/report.txt')
})

for (const mode of ['native', 'ptc', 'code-only']) test(`${mode} workflow observes and cancels real short-lived local shell jobs`, async t => {
  const windows = process.platform === 'win32'
  const name = windows ? 'pwsh' : 'bash'
  const { default: Subprocess } = await import('@deepseek-ai/dsh-subprocess-local')
  const { default: Shell } = await import(windows ? '@deepseek-ai/dsh-pwsh-local' : '@deepseek-ai/dsh-bash-local')
  const { default: Jobs } = await import('@deepseek-ai/dsh-jobs-local')
  const shellTool = await import(windows ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash')
  const { createScriptJobs } = await import('../src/host/workflows/script-jobs.js')
  const f = await fixture(t, mode)
  const { registerTestAgent } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  registerTestAgent(f.root, f.agent)
  f.root.provide('shellEnv', { collect: () => ({}) })
  await f.root.plugin(Subprocess)
  await f.root.plugin(Shell, { cwd: f.workspace })
  await f.root.plugin(Jobs, { pumpPollMs: 5 })
  f.root.jobs.attachController('workflow-test')
  await f.root.plugin(shellTool)
  f.context.scopeKey = 'test-scope'
  const adapter = createScriptJobs(f.rt)
  const entries = []
  const deps = { record: { id: 'local-run', sessionId: f.session.id, scopeKey: f.context.scopeKey },
    lease: { append: entry => entries.push(entry) }, resolveTarget: async () => f.context }
  const start = (slot, command) => adapter.start({ slot, kind: 'local.job' }, { command, shell: name, signal: new AbortController().signal }, deps)
  symlinkSync(tmpdir(), join(f.workspace, 'elsewhere'), windows ? 'junction' : 'dir')
  const outside = await adapter.start({ slot: 'outside', kind: 'local.job' }, { command: 'pwd', cwd: 'elsewhere' }, deps)
  assert.equal(outside.control, true)
  assert.equal(entries.length, 0)
  assert.equal(adapter.capability(f.context, name).available, mode !== 'ptc')
  const success = await start('success', windows ? '[Console]::Write("ok")' : 'printf "ok"')
  assert.equal(success.waiting, true, JSON.stringify(success))
  await f.root.jobs.wait(success.request.jobId, 3000, f.session.id)
  assert.deepEqual((await adapter.poll(success, deps)).output, { jobId: success.request.jobId, exitCode: 0, stdout: 'ok', stderr: '' })
  const registration = f.events.find(e => e.type === 'job/registered' && e.data.jobId === success.request.jobId)
  assert.deepEqual(registration.data.toolCall, { callId: success.request.callId, rootCallId: success.request.rootCallId })
  assert.equal(entries.findLast(e => e.slot === 'success').callId, registration.data.toolCall.callId)
  const failure = await start('failure', 'exit 17')
  await f.root.jobs.wait(failure.request.jobId, 3000, f.session.id)
  assert.equal((await adapter.poll(failure, deps)).exitCode, 17)
  const promoted = await adapter.start({ slot: 'promoted', kind: 'step.shell' }, { shell: name, timeoutMs: 10,
    command: windows ? 'Start-Sleep -Milliseconds 100; [Console]::Write("finished")' : 'sleep .1; printf finished' }, deps)
  assert.equal(promoted.waiting, true, JSON.stringify(promoted))
  await f.root.jobs.wait(promoted.request.jobId, 5000, f.session.id)
  assert.equal((await adapter.poll(promoted, deps)).output, 'finished')
  const pause = windows ? 'Start-Sleep -Seconds 2' : 'sleep 2'
  const cancelled = await start('cancelled', pause)
  assert.equal((await adapter.cancel(cancelled, deps)).waiting, true)
  await f.root.jobs.wait(cancelled.request.jobId, 3000, f.session.id)
  assert.equal((await adapter.poll(cancelled, deps)).status, 'killed')
  const released = await start('released', pause)
  await f.scope.dispose()
  assert.equal(f.root.jobs.list(f.session.id).some(view => view.id === released.request.jobId), false)
  assert.equal((await adapter.poll(released, deps)).needsVerification, true)
})

for (const mode of ['native', 'ptc']) test(`${mode} script policy denial and changed ownership during approval halt later script actions`, async t => {
  const f = await fixture(t, mode)
  let changed = false, writes = 0
  const resolveTarget = async () => ({ ...f.context, scopeKey: changed ? 'other' : 'initial' })
  const strict = createWorkflowExecutors(f.rt, { runId: 'strict', resolveTarget, beforeDispatch() {}, noteReceipt() {}, stepId: () => 'one', strict: true })
  f.register('write', async () => { writes++; return 'done' })
  const write = () => strict.file({ path: 'seen.txt', content: 'text', signal: new AbortController().signal })
  const off = f.root.tools.guard(exec => exec.name === 'write' ? 'refused by policy' : undefined)
  const first = await write()
  assert.equal(first.control, true)
  assert.equal(first.needsVerification, undefined)
  off()
  f.root.on('tools/pre-execute', (exec, next) => exec.name === 'write' ? { kind: 'ask', reason: 'A fixture approval' } : next())
  f.scope.ctx.on('approval/request', () => { changed = true; return 'allowed-once' })
  const denied = await write()
  assert.equal(denied.control, true)
  assert.equal(writes, 0)
})
