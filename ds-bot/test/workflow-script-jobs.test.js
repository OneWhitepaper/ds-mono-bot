import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createScriptJobs } from '../src/host/workflows/script-jobs.js'

function fixture({ program = false, shell = 'bash', background = true } = {}) {
  const entries = [], calls = [], reads = [], events = [], kills = [], hooks = new Map(), guards = new Set()
  const definition = { name: shell, parameters: { properties: background ? { run_in_background: { type: 'boolean' } } : {} } }
  const job = { id: 'job-1', kind: shell, owner: 'session-a', status: 'running', output: { earliest: 0, total: 7 } }
  const services = {
    jobs: {
      get: (id, owner) => id === job.id && owner === 'session-a' ? job : undefined,
      readAt(id, from, owner) {
        reads.push({ id, from, owner })
        return { chunks: [{ text: 'ok', at: 0, channel: 'stdout' }, { text: 'warn!', at: 2, channel: 'stderr' }], next: 7 }
      },
      kill(id, owner, reason) { kills.push({ id, owner, reason }); job.status = 'stopping'; return 'requested' },
    },
    sessionQuery: { observeSession: async () => ({ header: { id: job.owner }, inheritedEventCount: 0, events, [Symbol.dispose]() {} }) },
    ptcRuntime: { language: 'typescript' },
  }
  const ctx = {
    get: name => services[name],
    on(name, cb) { hooks.set(name, cb); return () => hooks.delete(name) },
  }
  const agent = { ctx, session: { id: 'session-a' } }
  const target = { agent, sessionId: 'session-a', cwd: '/workspace', scopeKey: 'scope' }
  const record = { id: 'run-a', sessionId: 'session-a', scopeKey: 'scope' }
  const deps = { record, resolveTarget: async () => target, lease: { append: entry => entries.push(entry) } }
  const servicesTools = services.tools = {
    get: name => name === (program ? 'run_code' : shell) ? (program ? { name } : definition) : undefined,
    guard(cb) { guards.add(cb); return () => guards.delete(cb) },
    async execute({ calls: [outer], signal }) {
      assert.equal(entries.at(-1)?.rootCallId, outer.id, 'root must be recorded before tools.execute')
      const args = JSON.parse(outer.arguments)
      const innerArgs = program ? JSON.parse(/\]\((.*)\);/.exec(args.code)[1]) : args
      const gate = hooks.get('tools/pre-execute')
      const invokeGate = async exec => (await gate(exec, async () => ({ kind: 'allow' }))).kind === 'allow' && ![...guards].some(cb => cb(exec))
      const common = { agent, rootCallId: outer.id, signal }
      let allowed = await invokeGate({ ...common, callId: outer.id, name: outer.name, arguments: args, definition: this.get(outer.name), environment: this.remote })
      const callId = program ? 'inner-1' : outer.id
      if (allowed && program) allowed = await invokeGate({ ...common, name: shell, arguments: innerArgs, schema: definition, definition, callId })
      if (!allowed) return { results: [{ callId: outer.id, result: { isError: true, error: { message: 'Denied' } } }] }
      assert.equal(entries.at(-1)?.callId, callId, 'inner must be recorded before command')
      calls.push(innerArgs)
      events.push({ type: 'job/registered', data: { owner: job.owner, kind: shell, jobId: job.id, toolCall: { callId, rootCallId: outer.id } } })
      const value = { kind: innerArgs.run_in_background ? 'background' : 'promoted', jobId: job.id }
      return { results: [{ callId: outer.id, result: { isError: false, value: program ? { logs: ['MOMO_WORKFLOW_RESULT ' + JSON.stringify(value)] } : value } }] }
    },
  }
  const rt = { ctx, real: async path => path, codeModeRegistryFor: () => program ? { bindings: () => new Map([[definition.name, definition]]) } : undefined }
  const adapter = createScriptJobs(rt)
  const invoke = (kind = 'local.job', input = {}) => adapter.start({ kind, slot: 'slot-a' }, { command: 'echo hello', ...input }, deps)
  return { adapter, target, invoke, record, deps, entries, calls, job, reads, events, kills, services, servicesTools }
}

for (const program of [false, true]) test(`local jobs persist ${program ? 'PTC' : 'native'} identities and recover the same process`, async () => {
  const f = fixture({ program })
  const started = await f.invoke()
  assert.equal(started.waiting, true)
  assert.equal(started.request.jobId, f.job.id)
  assert.equal(f.calls[0].run_in_background, true)
  const intent = { slot: 'slot-a', kind: 'local.job', ...Object.assign({}, ...f.entries) }
  assert.equal((await f.adapter.poll(intent, f.deps)).request.jobId, f.job.id)
  f.job.status = 'completed'
  f.job.exitCode = 0
  const completed = await f.adapter.poll({ slot: 'slot-a', request: started.request }, f.deps)
  assert.deepEqual(completed.output, { jobId: f.job.id, exitCode: 0, stdout: 'ok', stderr: 'warn!' })
  assert.deepEqual(f.reads, [{ id: f.job.id, from: 0, owner: f.job.owner }])
  assert.equal(f.calls.length, 1)
})

test('promotion keeps its initial process and authenticates ownership before reads or cancellation', async () => {
  const f = fixture()
  const wait = await f.invoke('step.shell')
  assert.equal(f.calls[0].run_in_background, undefined)
  assert.equal(wait.request.jobId, f.job.id)
  f.job.owner = undefined
  assert.equal((await f.adapter.cancel(wait, f.deps)).control, true)
  assert.equal(f.kills.length, 0)
  f.job.owner = f.record.sessionId
  assert.equal((await f.adapter.cancel(wait, f.deps)).waiting, true)
  assert.equal(f.kills.length, 1)
  f.job.status = 'completed'
  f.job.exitCode = 7
  const failed = await f.adapter.poll(wait, f.deps)
  assert.equal(failed.ok, false)
  assert.equal(failed.control, undefined)
  assert.match(failed.error, /7/)
  f.job.exitCode = undefined
  assert.equal((await f.adapter.poll(wait, f.deps)).needsVerification, true)
  f.services.jobs.get = () => undefined
  assert.equal((await f.adapter.poll(wait, f.deps)).needsVerification, true)
})

test('shell capability, local target and reserved fields are enforced before running', async () => {
  const f = fixture({ shell: 'pwsh', background: false })
  assert.equal(f.adapter.capability(f.target, 'pwsh').available, false)
  assert.equal((await f.invoke('local.job', { shell: 'pwsh' })).control, true)
  assert.equal((await f.invoke('step.shell', { shell: 'bash' })).control, true)
  const reserved = fixture()
  for (const key of ['run_in_background', 'sandbox_permissions', 'justification']) {
    assert.equal((await reserved.invoke('local.job', { [key]: true })).control, true)
  }
  reserved.servicesTools.remote = { id: 'remote' }
  assert.equal((await reserved.invoke()).control, true)
  assert.equal(reserved.calls.length, 0)
  assert.equal(f.calls.length, 0)
})

test('PowerShell uses its own input quoting, with no Bash fallback for explicitly requested bash', async () => {
  const f = fixture({ shell: 'pwsh' })
  const started = await f.invoke('local.job', { shell: 'pwsh', command: 'Write-Output $env:OMB_ARG_TEXT', cwd: '文件夹',
    env: { OMB_ARG_TEXT: "Sam's $value" } })
  assert.equal(started.waiting, true)
  assert.match(f.calls[0].command, /\$env:OMB_ARG_TEXT = 'Sam''s \$value'/)
  assert.equal(f.calls[0].workdir, '文件夹')
  assert.equal((await f.invoke('local.job', { shell: 'bash' })).control, true)
  assert.equal(f.calls.length, 1)
})

test('receipt recovery excludes inherited histories, ambiguous registrations and root-only PTC records', async () => {
  const f = fixture({ program: true })
  const started = await f.invoke()
  const { jobId: _jobId, ...intent } = started.request
  const altered = { ...intent, callId: undefined }
  assert.equal((await f.adapter.poll(altered, f.deps)).needsVerification, true)
  f.events.push({ ...f.events[0], data: { ...f.events[0].data, jobId: 'ambiguous' } })
  assert.equal((await f.adapter.poll(intent, f.deps)).needsVerification, true)
  f.services.sessionQuery.observeSession = async () => ({ header: { id: 'session-a' }, inheritedEventCount: 2, events: f.events })
  assert.equal((await f.adapter.cancel(intent, f.deps)).needsVerification, true)
  assert.equal(f.kills.length, 0)
  assert.equal(f.calls.length, 1)
})

test('incomplete output and sandbox denials halt scripts even with a terminal job', async () => {
  const f = fixture()
  const wait = await f.invoke()
  Object.assign(f.job, { status: 'completed', exitCode: 0, detail: 'exit code: 0; [sandbox: file access denied under read-only mode]' })
  assert.equal((await f.adapter.poll(wait, f.deps)).control, true)
  delete f.job.detail
  f.services.jobs.readAt = () => ({ chunks: [{ at: 0, text: 'x', gapBefore: true }], next: 7 })
  assert.equal((await f.adapter.poll(wait, f.deps)).needsVerification, true)
})
