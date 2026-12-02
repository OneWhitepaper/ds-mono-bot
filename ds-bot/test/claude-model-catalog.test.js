import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine, claudeModelsFromInitialize } from '../src/host/local-agents/claude.js'
import { runProbeCommand } from '../src/host/local-agents/discover.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-claude-models.mjs', import.meta.url))
const cliModels = [
  { id: 'default', name: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
  { id: 'opus', name: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
  { id: 'fable', name: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2' },
  { id: 'sonnet', name: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
  { id: 'haiku', name: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
]

test('Claude initialize preserves every declared CLI value even when aliases resolve to the same version', () => {
  const models = claudeModelsFromInitialize({ models: [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'claude-fable-5-2' },
    { value: 'sonnet', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
    { value: 'haiku', resolvedModel: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
  ] })
  assert.deepEqual(models, cliModels)
})

test('older Claude initialize catalogs retain the CLI value and its versioned display name', () => {
  assert.deepEqual(claudeModelsFromInitialize({ models: [
    { value: 'default', displayName: 'Default (recommended)' },
    { value: 'opus', displayName: 'Opus 5.5' },
    { value: 'fable', displayName: 'Fable 5.2' },
  ] }), [
    { id: 'default', name: 'Default (recommended)' },
    { id: 'opus', name: 'Opus 5.5' },
    { id: 'fable', name: 'Fable 5.2' },
  ])
})

test('Claude model resolution never invents selectable IDs from resolvedModel metadata', () => {
  assert.deepEqual(claudeModelsFromInitialize({ models: [
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Duplicate Fable row' },
    { resolvedModel: 'claude-opus-5-5', displayName: 'No CLI token' },
  ] }), [{ id: 'fable', name: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' }])
})

test('Claude model catalogs accept a concrete version only when the CLI declares it as a selectable value', () => {
  assert.deepEqual(claudeModelsFromInitialize({ models: [
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable (latest)' },
    { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2 (pinned)' },
  ] }), [
    { id: 'fable', name: 'Fable (latest)', resolvedModel: 'claude-fable-5-2' },
    { id: 'claude-fable-5-2', name: 'Fable 5.2 (pinned)', resolvedModel: 'claude-fable-5-2' },
  ])
})

test('Claude model catalog skips malformed entries without fabricating model aliases', () => {
  for (const response of [undefined, null, {}, { models: null }, { models: {} }]) {
    assert.deepEqual(claudeModelsFromInitialize(response), [])
  }
  assert.deepEqual(claudeModelsFromInitialize({ models: [null, {}, { value: '' }, { value: 4 }, { value: 'valid-model', displayName: 'Valid model' }] }), [
    { id: 'valid-model', name: 'Valid model' },
  ])
})

function setup(t, { mode = 'success', profile, timeoutMs = 3000, env = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-claude-models-'))
  const trace = join(cwd, 'probe.jsonl')
  const engine = new ClaudeEngine('local-claude-code', {
    name: 'Claude Code',
    command: process.execPath,
    args: [FIXTURE, '--fixture-model-mode', mode, '--fixture-trace', trace],
    env: { ...env, ...(profile ? { CLAUDE_CONFIG_DIR: join(cwd, profile) } : {}) },
  }, { findExecutable: value => value, modelProbeTimeoutMs: timeoutMs })
  t.after(async () => {
    // Windows taskkill finishes after close() returns; its live child still holds the fixture directory.
    const closed = [...engine.sessions.values()].map(session => session.child)
      .filter(child => child && child.exitCode === null && child.signalCode === null)
      .map(child => once(child, 'close', { signal: AbortSignal.timeout(5_000) }))
    await engine.close()
    await Promise.all(closed)
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  })
  const events = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { cwd, engine, events }
}

test('Claude model discovery initializes without a user prompt, sessions or external MCP servers', async t => {
  const { cwd, engine, events } = setup(t)
  assert.deepEqual(await engine.listModels({ cwd }), cliModels)
  const recorded = events()
  const startup = recorded.find(event => event.type === 'start')
  const input = recorded.filter(event => event.type === 'input').map(event => event.message)
  assert.equal(realpathSync(startup.cwd), realpathSync(cwd))
  assert.ok(startup.args.includes('--no-session-persistence'))
  assert.ok(startup.args.includes('--strict-mcp-config'))
  assert.deepEqual(JSON.parse(startup.args[startup.args.indexOf('--mcp-config') + 1]), { mcpServers: {} })
  assert.equal(JSON.parse(startup.args[startup.args.indexOf('--settings') + 1]).disableAllHooks, true)
  assert.equal(startup.safeMode, '1')
  assert.equal(input.length, 2)
  assert.equal(input[0].type, 'control_request')
  assert.equal(input[0].request.subtype, 'initialize')
  assert.equal(input[1].request.subtype, 'get_settings')
  assert.equal(startup.discoveryOptIn, process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, 'probing must not change the user gateway discovery choice')
  assert.ok(input[0].request_id)
  assert.equal(engine.sessions.size, 0)
})

test('interactive metadata probes never retain stdout or stderr configuration values', async () => {
  let observed = false
  const result = await runProbeCommand(process.execPath, ['-e', `
    process.stdin.once('data', () => {
      process.stderr.write('fixture-sensitive-stderr')
      process.stdout.write('fixture-sensitive-settings\\n')
    })
    process.stdin.resume()
  `], {
    input: 'metadata\n',
    onStdout(text, controls) {
      observed = text.includes('fixture-sensitive-settings')
      controls.end()
    },
  })
  assert.equal(result.ok, true)
  assert.equal(observed, true)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('interactive metadata probes still enforce their output limit without retaining the oversized response', async () => {
  const result = await runProbeCommand(process.execPath, ['-e', `
    process.stdin.once('data', () => process.stdout.write('x'.repeat(2048)))
    process.stdin.resume()
  `], { input: 'metadata\n', onStdout() {}, maxOutputBytes: 512 })
  assert.equal(result.ok, false)
  assert.equal(result.overflowed, true)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

test('configured gateway discovery waits for its delayed public model catalog without sending a prompt', async t => {
  const { cwd, engine, events } = setup(t, { mode: 'delayed' })
  const started = Date.now()
  assert.deepEqual(await engine.listModels({ cwd }), [...cliModels, { id: 'claude-fixture-discovered', name: 'Fixture discovered' }])
  const requests = events().filter(event => event.type === 'input').map(event => event.message)
  assert.deepEqual(requests.map(message => message.request?.subtype), ['initialize', 'get_settings', 'list_models'])
  assert.ok(requests.every(message => message.type === 'control_request'))
  assert.ok(Date.now() - started >= 120, 'the late snapshot must follow the configured discovery timeout')
  assert.ok(Date.now() - started < 2500, 'the configured timeout should replace the three-second default')
})

for (const mode of ['success', 'legacy-unsupported', 'legacy-silent', 'replacement', 'provider', 'anthropic']) {
  test(`Claude ${mode} catalogs do not wait for unrelated gateway discovery`, async t => {
    const { cwd, engine, events } = setup(t, { mode })
    const started = Date.now()
    assert.deepEqual(await engine.listModels({ cwd }), cliModels)
    const requests = events().filter(event => event.type === 'input').map(event => event.message.request?.subtype)
    assert.deepEqual(requests, ['initialize', 'get_settings'])
    assert.ok(Date.now() - started < 2500, 'ordinary and older CLIs should finish after only a short settings grace')
  })
}

for (const mode of ['late-missing', 'late-unsupported', 'budget']) {
  test(`Claude ${mode} discovery retains the valid initial catalog and stays bounded`, async t => {
    const { cwd, engine, events } = setup(t, { mode, timeoutMs: 1200 })
    const started = Date.now()
    const models = await engine.listModels({ cwd })
    assert.deepEqual(models, mode === 'budget' ? [...cliModels, { id: 'claude-fixture-discovered', name: 'Fixture discovered' }] : cliModels)
    assert.deepEqual(events().filter(event => event.type === 'input').map(event => event.message.request?.subtype), ['initialize', 'get_settings', 'list_models'])
    assert.ok(Date.now() - started < 1500, 'a gateway timeout override cannot exceed the whole probe budget')
  })
}

test('closing Claude cancels an in-flight gateway catalog wait without sending its late request', async t => {
  const { cwd, engine, events } = setup(t, { mode: 'budget', timeoutMs: 1500 })
  const pending = engine.listModels({ cwd })
  const rejected = assert.rejects(pending, error => error.code === 'LOCAL_AGENT_MODELS')
  const deadline = Date.now() + 1000
  let requested = false
  while (Date.now() < deadline) {
    try { requested = events().some(event => event.message?.request?.subtype === 'get_settings') } catch {}
    if (requested) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(requested, true)
  await engine.close()
  await rejected
  assert.equal(events().some(event => event.message?.request?.subtype === 'list_models'), false)
  assert.equal(engine.modelProbes.size, 0)
})

test('Claude model discovery uses each route profile environment', async t => {
  const first = setup(t, { mode: 'profile', profile: 'work' })
  const second = setup(t, { mode: 'profile', profile: 'personal' })
  const [work, personal] = await Promise.all([
    first.engine.listModels({ cwd: first.cwd }),
    second.engine.listModels({ cwd: second.cwd }),
  ])
  assert.deepEqual(work, [{ id: 'opus', name: 'Profile work', resolvedModel: 'profile-work' }])
  assert.deepEqual(personal, [{ id: 'opus', name: 'Profile personal', resolvedModel: 'profile-personal' }])
})

test('a model catalog probe preserves a live Claude alias token instead of rewriting it to its resolved version', async t => {
  const { cwd, engine } = setup(t)
  const session = await engine.open('live-conversation', { cwd, model: 'fable' })
  const child = session.child
  assert.equal(child.spawnargs[child.spawnargs.indexOf('--model') + 1], 'fable')
  assert.deepEqual(await engine.listModels({ cwd }), cliModels)
  assert.equal(engine.sessions.get('live-conversation'), session)
  assert.equal(session.child, child)
  assert.equal(child.killed, false)
  assert.equal(session.dead, false)
})

test('an explicit server-declared Claude model token reaches --model unchanged', async t => {
  const { cwd, engine } = setup(t)
  const session = await engine.open('pinned-conversation', { cwd, model: 'claude-fable-5-2' })
  assert.equal(session.child.spawnargs[session.child.spawnargs.indexOf('--model') + 1], 'claude-fable-5-2')
})

for (const mode of ['error', 'exit', 'hang']) {
  test(`a Claude model probe that reports ${mode} finishes without inventing a supported catalog`, async t => {
    const { cwd, engine } = setup(t, { mode, timeoutMs: 100 })
    const started = Date.now()
    const models = await engine.listModels({ cwd }).catch(() => [])
    assert.deepEqual(models, [])
    assert.ok(Date.now() - started < 2500, 'failed model discovery must stay bounded')
    if (mode === 'hang') assert.ok(Date.now() - started >= 80, 'the fixture must wait for the probe timeout')
  })
}

test('Claude adapter keeps CLI tokens and version metadata per profile and preserves saved explicit legacy IDs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-claude-catalog-'))
  const home = join(root, 'home')
  const spawned = []
  const traceFor = route => join(root, `${route}.jsonl`)
  const startsFor = route => readFileSync(traceFor(route), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(event => event.type === 'start')
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    home,
    profiles: () => [{ id: 'work', baseRoute: 'local-claude-code', name: 'Work' }],
    usedModels: () => ['claude-sonnet-5-1'],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    spawnEngine: (kind, route, spec) => {
      assert.equal(kind, 'claude')
      spawned.push(route)
      return new ClaudeEngine(route, {
        ...spec,
        command: process.execPath,
        args: [FIXTURE, '--fixture-model-mode', 'success', '--fixture-trace', traceFor(route)],
      }, { findExecutable: value => value })
    },
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const route = 'local-claude-code'
  const profile = `${route}@work`
  assert.deepEqual((await adapter.listModels(route)).map(model => model.id), ['default', 'claude-sonnet-5-1'])
  assert.deepEqual((await adapter.listModels(profile)).map(model => model.id), ['default', 'claude-sonnet-5-1'])
  assert.deepEqual(spawned, [], 'reading the shared model catalog must not launch a CLI')

  const catalog = await adapter.probeModels(route)
  assert.deepEqual(catalog.map(model => model.id), ['default', 'opus', 'fable', 'sonnet', 'haiku', 'claude-sonnet-5-1'])
  assert.ok(catalog.every(model => model.provider === route))
  assert.equal(catalog.find(model => model.id === 'default').resolvedModel, 'claude-opus-5-5')
  assert.equal(catalog.find(model => model.id === 'default').name, 'Default (recommended)')
  assert.equal(catalog.find(model => model.id === 'fable').resolvedModel, 'claude-fable-5-2')
  assert.equal((await adapter.resolveModel(route, 'fable')).id, 'fable')
  assert.equal((await adapter.resolveModel(route, 'claude-sonnet-5-1')).id, 'claude-sonnet-5-1')
  assert.deepEqual(await adapter.probeModels(route), catalog)
  assert.equal(startsFor(route).length, 1, 'cached catalog access must not probe again')

  const profileCatalog = await adapter.probeModels(profile)
  assert.deepEqual(profileCatalog.map(model => model.id), catalog.map(model => model.id))
  assert.ok(profileCatalog.every(model => model.provider === profile))
  assert.equal(startsFor(profile)[0].configDir, join(home, 'cli-profiles', 'claude-code-work'))
  assert.deepEqual(await adapter.probeModels(profile), profileCatalog)
  assert.equal(startsFor(profile).length, 1)
  assert.deepEqual(spawned, [route, profile])
})
