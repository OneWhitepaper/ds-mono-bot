import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCapabilityInstaller } from '../src/host/capability-installer.js'

const local = { local: true }
const sessionId = 'bot-chat'
const deferred = () => Promise.withResolvers()

async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'momo-install-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bots = { bot: { id: 'bot', sessionId, conversations: [{ sessionId: 'bot-extra' }] }, other: { id: 'other', sessionId: 'other-chat' }, cli: { id: 'cli', sessionId: 'cli-chat' } }
  const teamAgent = { id: 'agent', sessions: ['agent-one', 'agent-peer', 'agent-other', 'subagent'] }
  const credentials = new Map()
  const mounts = []
  const adapters = new Map()
  const events = new Map()
  let readOnly
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => adapters.get(id), list: () => [...adapters.values()] }
      if (name === 'loader') return { import: async name => ({ name }) }
    },
    on: (name, fn) => { events.set(name, fn); return () => events.delete(name) },
  }
  for (const id of [sessionId, 'bot-extra', 'other-chat', 'cli-chat', ...teamAgent.sessions, 'foreign']) {
    const definitions = new Map()
    const providers = new Map()
    const agentCtx = {
      plugin(plugin, config) {
        if (config) {
          assert.equal(plugin.name, '@deepseek-ai/dsh-mcp-client')
          const mount = { sessionId: id, config, disposed: false }
          mounts.push(mount)
          return { await: async () => {
            const registered = this.tools.register({ name: `mcp__${config.serverName}__read` })
            mount.registered = registered
            await options.mount?.(mount)
          }, dispose: async () => { mount.disposed = true } }
        }
        const disposers = []
        plugin.apply({ inject: (_, fn) => disposers.push(fn(agentCtx)), skills: agentCtx.skills })
        return { await: async () => {}, dispose: async () => { for (const dispose of disposers) dispose?.() } }
      },
      extend: extra => ({ ...agentCtx, ...extra }),
      tools: {
        register(definition) {
          if (definitions.has(definition.name)) throw new Error('Collision')
          definitions.set(definition.name, definition)
          return () => definitions.delete(definition.name)
        },
        definitions: () => [...definitions.values()],
        executable: name => definitions.get(name),
      },
      skills: {
        registerProvider(create) {
          const provider = create({ invalidate() {} })
          providers.set(provider.name, provider)
          return () => providers.delete(provider.name)
        },
        async list(opts) { return (await Promise.all([...providers.values()].map(provider => provider.list(opts)))).flatMap(result => result.candidates ?? result) },
        async get(name, opts) {
          const entry = (await this.list(opts)).find(row => row.name === name)
          return entry && providers.get(entry.provider)?.get(entry, opts)
        },
      },
    }
    adapters.set(id, { session: { id, header: { cwd: id === 'agent-other' ? join(home, 'outside') : home, ...(id === 'subagent' ? { origin: 'subagent' } : {}) } }, ctx: agentCtx })
  }
  const rt = {
    home, ctx, state: { bots, agents: { agent: teamAgent } },
    load: async () => {}, readOnly: () => readOnly,
    isLocalAgentSession: id => id === 'cli-chat', isBotSession: id => Object.values(bots).some(bot => bot.sessionId === id || bot.conversations?.some(chat => chat.sessionId === id)),
    roomOwners: new Map([['room', true]]), taskOwners: new Map([['task', true]]),
    agentOf: id => teamAgent.sessions.includes(id) ? teamAgent : undefined,
    resolveAgent: async id => adapters.get(id),
    loadSecrets: async () => {}, secretValue: name => credentials.get(name),
    redactSecrets: value => [...credentials.values()].reduce((text, receipt) => text.replaceAll(receipt, '[redacted]'), value),
    async secretEndpoint(operation, body) {
      if (operation === 'secret-set') {
        assert.deepEqual(body.scope, [])
        credentials.set(body.name, body.value)
      } else if (operation === 'secret-delete') credentials.delete(body.name)
      else assert.fail('Unexpected secret operation')
    },
    engineEndpoint: options.engine,
  }
  const installer = createCapabilityInstaller(rt, options.installer)
  t.after(() => installer.dispose())
  const endpoint = (action, body, meta = local, signal) => installer.endpoint(action, body, signal, meta)
  const resolve = (input, body = {}) => endpoint('resolve', { sessionId, input, ...body })
  const apply = (plan, body = {}, meta = local) => endpoint('apply', { sessionId, planId: plan.id, ...body }, meta)
  async function wait(plan, target = sessionId) {
    for (let trial = 0; trial < 100; trial++) {
      const view = await endpoint('status', { sessionId: target ?? undefined, id: plan.id })
      if (view.status !== 'installing') return view
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.fail('Installation did not settle')
  }
  return { home, rt, ctx, adapters, credentials, mounts, installer, endpoint, resolve, apply, wait,
    emit: (type, data, id = sessionId) => events.get('session/event')?.({ id }, { type, data }),
    readonly: () => { readOnly = 'Team is read-only' } }
}

const remoteInput = (host = 'example.invalid') => `https://${host}/mcp`
const credentialInput = name => JSON.stringify({ name, url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${API_KEY}' } })

test('ensuring an empty installed catalog does not resolve a foreground Agent', async t => {
  const f = await fixture(t)
  let resolved = 0
  f.adapters.clear()
  f.rt.resolveAgent = async () => { resolved += 1; throw new Error('Agent should stay unloaded') }
  await f.installer.ensure(sessionId)
  assert.equal(resolved, 0)
})

test('changing the same Agent session working folder publishes reconciled availability', async t => {
  const f = await fixture(t, { installer: { hooks: true } })
  const id = 'agent-one'
  const plan = await f.endpoint('resolve', { sessionId: id, input: remoteInput() })
  await f.endpoint('apply', { sessionId: id, id: plan.id })
  assert.equal((await f.wait(plan, id)).status, 'connected')
  const before = f.installer.revision()
  const feeds = []
  f.rt.publishLocalFeed = (type, data) => feeds.push({ type, data })
  f.adapters.get(id).session.header.cwd = join(f.home, 'another-folder')
  await f.emit('working-directory/change', {}, id)
  assert.deepEqual((await f.endpoint('list', { sessionId: id })).installed, [])
  assert.ok(f.mounts.filter(mount => mount.sessionId === id).every(mount => mount.disposed))
  assert.notEqual(f.installer.revision(), before)
  assert.deepEqual(feeds, [{ type: 'capability-install', data: { sessionId: id } }])
})

test('a source-bound plan is scoped to its session; duplicate apply is idempotent and status is passive', async t => {
  const f = await fixture(t)
  const plan = await f.resolve(remoteInput())
  assert.equal(plan.status, 'review')
  await assert.rejects(f.apply(plan, { input: remoteInput('other.invalid') }), { code: 'bot/stale' })
  await assert.rejects(f.apply(plan, { scope: 'shared' }), { code: 'bot/stale' })
  await assert.rejects(f.apply(plan, { sessionId: 'bot-extra' }), { code: 'bot/not-found' })
  await assert.rejects(f.apply(plan, { confirmed: true }, { model: true }), { code: 'bot/refused' })
  assert.equal(f.mounts.length, 0)
  const attempts = await Promise.all([f.apply(plan), f.apply(plan)])
  assert.deepEqual(attempts.map(x => x.id), [plan.id, plan.id])
  const completed = await f.wait(plan)
  assert.equal(completed.status, 'connected')
  assert.ok(Number.isSafeInteger(completed.finishedAt))
  assert.equal((await f.endpoint('list', { sessionId })).operations.find(row => row.id === plan.id).finishedAt, completed.finishedAt)
  assert.equal(completed.tools.length, 1)
  assert.equal(f.mounts.filter(mount => mount.sessionId === sessionId).length, 1)
  assert.deepEqual((await f.endpoint('list', { sessionId })).installed.map(x => x.id), [completed.installedId])
  assert.equal((await f.endpoint('list', { sessionId: 'other-chat' })).installed.length, 0)
  assert.equal(f.mounts.filter(mount => mount.sessionId === sessionId).length, 1)
  await f.installer.ensure('bot-extra')
  assert.equal((await f.installer.rows('bot-extra'))[0].status, 'connected')
  await assert.rejects(f.endpoint('remove', { sessionId, id: 'native-mcp:other' }), { code: 'bot/not-found' })
  await assert.rejects(f.endpoint('remove', { sessionId: 'other-chat', id: completed.installedId }), { code: 'bot/not-found' })
  await f.endpoint('remove', { sessionId, id: completed.installedId })
  assert.ok(f.mounts.every(mount => mount.disposed))
  assert.deepEqual(f.adapters.get(sessionId).ctx.tools.definitions(), [])
})

test('current Agent installs follow the working folder; shared installs exclude local CLI, subagents, rooms and foreign sessions', async t => {
  const f = await fixture(t)
  const plan = await f.resolve(remoteInput(), { sessionId: 'agent-one' })
  f.adapters.get('agent-one').session.header.cwd = '/different-workspace'
  await assert.rejects(f.apply(plan, { sessionId: 'agent-one' }), { code: 'bot/stale' })
  f.adapters.get('agent-one').session.header.cwd = f.home
  await f.apply(plan, { sessionId: 'agent-one' })
  assert.equal((await f.wait(plan, 'agent-one')).status, 'connected')
  await Promise.all(['agent-peer', 'agent-other', 'other-chat'].map(f.installer.ensure))
  assert.deepEqual(f.mounts.map(mount => mount.sessionId).sort(), ['agent-one', 'agent-peer'])
  const shared = await f.resolve(remoteInput('shared.invalid'), { scope: 'shared' })
  await f.apply(shared)
  assert.equal((await f.wait(shared)).status, 'connected')
  for (const id of ['cli-chat', 'room', 'task', 'foreign', 'subagent']) {
    await assert.rejects(f.resolve(remoteInput(), { sessionId: id }), { code: 'bot/not-found' })
    await f.installer.ensure(id)
  }
  assert.ok(f.mounts.some(mount => mount.sessionId === 'other-chat' && mount.config.url.includes('shared')))
  assert.ok(f.mounts.every(mount => !['cli-chat', 'room', 'task', 'foreign', 'subagent'].includes(mount.sessionId)))
  f.readonly()
  await assert.rejects(f.apply(shared), { code: 'bot/read-only' })
})

test('credential values never enter plans, persistence or connection errors, and failed replacement keeps the previous mount', async t => {
  let fail = false
  const f = await fixture(t, { mount: mount => { if (fail) throw new Error(mount.config.headers.Authorization) } })
  const first = await f.resolve(credentialInput('credential-demo'))
  await f.apply(first)
  assert.equal((await f.wait(first)).status, 'waiting-credentials')
  const receipt = 'fixture-private-value'
  await f.apply(first, { credentials: { API_KEY: receipt } })
  const installed = await f.wait(first)
  assert.equal(installed.status, 'connected')
  assert.equal(f.credentials.size, 1)
  assert.equal(f.mounts[0].config.headers.Authorization, `Bearer ${receipt}`)
  const directory = join(f.home, 'capability-installer')
  assert.doesNotMatch(await readFile(join(directory, 'manifest.json'), 'utf8'), new RegExp(receipt))
  const previousMounts = [...f.mounts]
  fail = true
  const replacement = await f.resolve(credentialInput('credential-demo'))
  await f.apply(replacement, { credentials: { API_KEY: 'other-fixture-value' } })
  const failed = await f.wait(replacement)
  assert.equal(failed.status, 'failed')
  assert.doesNotMatch(JSON.stringify(failed), /fixture-value/)
  assert.equal((await f.endpoint('status', { sessionId, id: replacement.id }, { model: true })).review, undefined)
  assert.equal(f.credentials.size, 1)
  assert.ok(f.mounts.length > previousMounts.length)
  assert.ok(f.mounts.slice(previousMounts.length).every(mount => mount.disposed))
  assert.ok(previousMounts.every(mount => !mount.disposed))
  assert.equal((await f.installer.rows(sessionId))[0].id, installed.installedId)
})

test('cancellation prevents publication and cleans late MCP registrations; concurrent writes persist both installations', async t => {
  const started = deferred()
  const release = deferred()
  const f = await fixture(t, { mount: mount => {
    if (!mount.config.url.includes('cancel')) return
    started.resolve(mount)
    return release.promise
  } })
  const cancelled = await f.resolve(remoteInput('cancel.invalid'))
  await f.apply(cancelled)
  const mount = await started.promise
  assert.equal((await f.endpoint('cancel', { sessionId, id: cancelled.id })).status, 'cancelled')
  release.resolve()
  assert.equal((await f.wait(cancelled)).status, 'cancelled')
  const plans = await Promise.all(['one.invalid', 'two.invalid'].map(host => f.resolve(remoteInput(host))))
  await Promise.all(plans.map(plan => f.apply(plan)))
  await Promise.all(plans.map(plan => f.wait(plan)))
  assert.equal(mount.disposed, true)
  const restarted = createCapabilityInstaller(f.rt)
  t.after(() => restarted.dispose())
  const rows = await restarted.rows(sessionId)
  assert.equal(rows.length, 2)
  assert.ok(rows.every(row => row.status === 'installed'))
  assert.equal((await restarted.endpoint('list', { sessionId }, undefined, local)).operations.length, 0)
})

test('explicit local intent is one-shot and cannot authorize unrelated sources or global plugin effects', async t => {
  const f = await fixture(t, { installer: { hooks: true } })
  const revoke = await f.installer.captureIntent(sessionId, remoteInput(), { ...local, requestId: 'local-request' })
  const premature = await f.installer.request({ sessionId, input: remoteInput() }, undefined, { rootCallId: 'earlier-turn' })
  assert.equal(premature.status, 'review')
  revoke.accept()
  f.emit('turn/start', { turn: 2 })
  f.emit('step/start', { turn: 2, step: 1 })
  f.emit('user/message', { source: { kind: 'user', rpcId: 'local-request' } })
  f.emit('tool/call', { turn: 2, step: 1, callId: 'current-call', name: 'capability_install' })
  const unrelated = await f.installer.request({ sessionId, input: remoteInput('other.invalid') })
  assert.equal(unrelated.status, 'review')
  const exact = await f.installer.request({ sessionId, input: remoteInput() }, undefined, { rootCallId: 'current-call' })
  assert.equal(exact.review, undefined, 'automatic application still returns only the model projection')
  assert.equal((await f.wait(exact)).status, 'connected')
  const replay = await f.installer.request({ sessionId, input: remoteInput() })
  assert.equal(replay.status, 'review')
  const listed = await f.endpoint('list', { sessionId }, { model: true })
  assert.ok(listed.operations.length)
  await assert.rejects(f.endpoint('list', {}, { model: true }), { code: 'bot/not-found' })
  await assert.rejects(f.endpoint('resolve', { sessionId, input: remoteInput() }, { local: true, remote: true }), { code: 'bot/refused' })
})

test('plugin install requires the real build receipt from its own plan and reports profile-wide restart-required', async t => {
  const calls = []
  const f = await fixture(t, { engine: async (operation, body) => {
    calls.push({ operation, ...body })
    if (!body.buildApproval) return { application: 'failed', pendingBuilds: ['demo@1.2.3'], buildApproval: 'engine-receipt' }
    return { application: 'restart-required', bundle: 'demo', version: '1.2.3' }
  } })
  const plan = await f.resolve('plugin demo@1.2.3')
  assert.match(plan.scopeLabel, /profile/i)
  await assert.rejects(f.apply(plan, { buildApproval: 'engine-receipt' }), { code: 'bot/stale' })
  await f.apply(plan)
  const waiting = await f.wait(plan)
  assert.equal(waiting.status, 'waiting-approval')
  assert.deepEqual(waiting.pendingBuilds, ['demo@1.2.3'])
  assert.equal(waiting.buildApproval, 'engine-receipt')
  assert.equal((await f.endpoint('status', { sessionId, id: plan.id }, { model: true })).buildApproval, undefined)
  await assert.rejects(f.apply(plan, { buildApproval: true }), { code: 'bot/stale' })
  await f.apply(plan, { buildApproval: waiting.buildApproval })
  const result = await f.wait(plan)
  assert.equal(result.status, 'restart-required')
  assert.equal(result.revision, '1.2.3')
  assert.deepEqual(calls.map(call => [call.operation, call.spec, call.buildApproval]), [['plugins-install', 'demo@1.2.3', undefined], ['plugins-install', 'demo@1.2.3', 'engine-receipt']])
  const row = (await f.installer.rows(sessionId))[0]
  assert.equal(row.removable, false)
  await assert.rejects(f.endpoint('remove', { sessionId, id: row.id }), { code: 'bot/refused' })
})

test('the scoped public skill provider discovers and reads the complete installed directory', async t => {
  const prepareSkill = async (source, { root }) => {
    await mkdir(root, { recursive: true })
    const directory = await mkdtemp(join(root, 'skill-'))
    await mkdir(join(directory, 'references'))
    await writeFile(join(directory, 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nRead references/guide.md.')
    await writeFile(join(directory, 'references', 'guide.md'), 'guide fixture')
    return { directory, name: 'demo', description: 'Demo', content: 'Read references/guide.md.', source: source.source, revision: 'fixture-revision', digest: 'a'.repeat(64), fileCount: 2, cleanup: () => rm(directory, { recursive: true, force: true }) }
  }
  const f = await fixture(t, { installer: { prepareSkill } })
  const plan = await f.resolve('https://github.com/example/demo')
  await f.apply(plan)
  const result = await f.wait(plan)
  assert.equal(result.status, 'discovered')
  const agent = f.adapters.get(sessionId)
  const found = await agent.ctx.skills.get('demo', { scope: agent })
  assert.equal(found.content, 'Read references/guide.md.')
  assert.equal(await readFile(join(found.resourceBase.path, 'references', 'guide.md'), 'utf8'), 'guide fixture')
  assert.equal((await f.installer.read(result.installedId, sessionId)).content, found.content)
  assert.equal(await f.adapters.get('agent-one').ctx.skills.get('demo', {}), undefined)
  assert.deepEqual(await readdir(join(f.home, 'capability-installer', 'staging')), [])
})

test('stdio runner options suppress package scripts before the package argument', async t => {
  const f = await fixture(t)
  for (const [input, expected] of [
    ['npx -y demo@1.2.3 --name "two words"', ['--ignore-scripts', '-y', 'demo@1.2.3', '--name', 'two words']],
    ['npm exec --yes -- other@latest --name "two words"', ['exec', '--ignore-scripts', '--yes', '--', 'other@latest', '--name', 'two words']],
    ['pnpm dlx demo2 --name "two words"', ['dlx', '--config.ignore-scripts=true', '--config.ignore-pnpmfile=true', 'demo2', '--name', 'two words']],
  ]) {
    const plan = await f.resolve(input)
    assert.match(plan.message, /install scripts are disabled/i)
    await f.apply(plan)
    const complete = await f.wait(plan)
    assert.equal(complete.status, 'connected')
    if (/latest|demo2/.test(input)) assert.match(complete.message, /version is not pinned/i)
    const mounted = f.mounts.find(mount => mount.sessionId === sessionId && mount.config.args?.some(arg => arg.includes(expected.at(-3))))
    assert.deepEqual(mounted.config.args, expected)
    assert.equal(mounted.config.env.npm_config_ignore_scripts, 'true')
  }
})

test('a selected skill stays on the reviewed revision and records its repository path', async t => {
  const observed = []
  const repository = 'https://github.com/example/pack'
  const revision = 'c'.repeat(40)
  const prepareSkill = async (source, { root, skillPath }) => {
    observed.push({ source, skillPath })
    if (skillPath === undefined) return { candidates: [{ name: 'demo', description: 'Demo', path: 'skills/demo' }], source: { ...source, revision } }
    await mkdir(root, { recursive: true })
    const directory = await mkdtemp(join(root, 'skill-'))
    await writeFile(join(directory, 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---  \nBody')
    return { directory, name: 'demo', description: 'Demo', source, revision, digest: 'd'.repeat(64), fileCount: 1, cleanup: () => rm(directory, { recursive: true, force: true }) }
  }
  const f = await fixture(t, { installer: { prepareSkill } })
  const list = await f.resolve(repository)
  const selected = await f.endpoint('resolve', { sessionId, planId: list.id, skillPath: 'skills/demo' })
  assert.equal(observed[1].source.revision, revision)
  assert.equal(selected.source, `${repository}/tree/${revision}/skills/demo`)
  await f.apply(selected)
  assert.equal((await f.wait(selected)).status, 'discovered')
  const manifest = JSON.parse(await readFile(join(f.home, 'capability-installer', 'manifest.json'), 'utf8'))
  assert.equal(manifest.entries[0].repository, repository)
  assert.equal(manifest.entries[0].skillPath, 'skills/demo')
  assert.equal(manifest.entries[0].revision, revision)
})

test('shared MCP replacement from settings verifies in an eligible live session before retiring the old installation', async t => {
  let fail = false
  const f = await fixture(t, { mount: () => { if (fail) throw new Error('Replacement failed') } })
  const plan = await f.endpoint('resolve', { input: remoteInput(), scope: 'shared' })
  await f.endpoint('apply', { planId: plan.id })
  const installed = await f.wait(plan, null)
  const previousMounts = [...f.mounts]
  assert.ok(previousMounts.length > 0)
  fail = true
  const replacement = await f.endpoint('resolve', { input: remoteInput(), scope: 'shared' })
  await f.endpoint('apply', { planId: replacement.id })
  assert.equal((await f.wait(replacement, null)).status, 'failed')
  assert.ok(previousMounts.every(mount => !mount.disposed))
  assert.deepEqual((await f.installer.rows()).map(row => row.id), [installed.installedId])
})

test('MCP sources with inferred names round-trip through restart', async t => {
  const f = await fixture(t)
  const inputs = ['http://[::1]:12345/mcp', `https://${'a'.repeat(55)}.${'b'.repeat(55)}.invalid/mcp`, `npx -y ${'long-package-'.repeat(10)}mcp@1.2.3`]
  for (const input of inputs) {
    const plan = await f.resolve(input)
    await f.apply(plan)
    assert.equal((await f.wait(plan)).status, 'connected')
  }
  await f.installer.dispose()
  const restarted = createCapabilityInstaller(f.rt)
  t.after(() => restarted.dispose())
  assert.equal((await restarted.rows(sessionId)).length, inputs.length)
  await restarted.ensure(sessionId)
  assert.ok((await restarted.rows(sessionId)).every(row => row.status === 'connected'))
})

test('npm exec inserts a delimiter before a credential is expanded as a server argument', async t => {
  const f = await fixture(t)
  const plan = await f.resolve("npm exec --yes demo@1.2.3 '${SERVER_ARGUMENT}'")
  await f.apply(plan, { credentials: { SERVER_ARGUMENT: '--fixture-server-flag' } })
  assert.equal((await f.wait(plan)).status, 'connected')
  const config = f.mounts.find(mount => mount.sessionId === sessionId).config
  assert.deepEqual(config.args, ['exec', '--ignore-scripts', '--yes', '--', 'demo@1.2.3', '--fixture-server-flag'])
})

test('a plan made obsolete while apply waits for its conversation cannot start work', async t => {
  const f = await fixture(t)
  const plan = await f.resolve(remoteInput())
  const target = f.adapters.get(sessionId)
  const blocked = deferred()
  const entered = deferred()
  f.adapters.delete(sessionId)
  f.rt.resolveAgent = async () => { entered.resolve(); return blocked.promise }
  const apply = f.apply(plan)
  await entered.promise
  f.adapters.set(sessionId, target)
  const newer = await f.resolve(remoteInput())
  assert.notEqual(newer.id, plan.id)
  blocked.resolve(target)
  await assert.rejects(apply, { code: 'bot/stale' })
  assert.equal(f.mounts.length, 0)
})

test('an older skill resolution cannot become reviewable after a newer plan is published', async t => {
  const started = deferred()
  const blocked = deferred()
  let count = 0
  const prepareSkill = async (source, { root }) => {
    if (++count === 1) { started.resolve(); await blocked.promise }
    await mkdir(root, { recursive: true })
    const directory = await mkdtemp(join(root, 'skill-'))
    await writeFile(join(directory, 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nBody')
    return { directory, name: 'demo', description: 'Demo', source, revision: 'c'.repeat(40), digest: 'd'.repeat(64), fileCount: 1, cleanup: () => rm(directory, { recursive: true, force: true }) }
  }
  const f = await fixture(t, { installer: { prepareSkill } })
  const older = f.resolve('https://github.com/example/demo')
  const rejected = assert.rejects(older, { code: 'bot/stale' })
  await started.promise
  const newer = await f.resolve('https://github.com/example/demo')
  blocked.resolve()
  await rejected
  assert.deepEqual((await f.endpoint('list', { sessionId })).operations.map(plan => plan.id), [newer.id])
  assert.equal((await readdir(join(f.home, 'capability-installer', 'staging'))).length, 1)
})

test('an MCP replacement that fails in a second affected session preserves both original mounts', async t => {
  let replace = false
  const f = await fixture(t, { mount: ({ sessionId }) => { if (replace && sessionId === 'bot-extra') throw new Error('Peer failed') } })
  const source = name => JSON.stringify({ name: 'peer-server', url: `https://${name}.invalid/mcp` })
  const original = await f.resolve(source('first'))
  await f.apply(original)
  const installed = await f.wait(original)
  assert.equal(installed.status, 'connected')
  const previous = [...f.mounts]
  assert.equal(previous.length, 2)
  replace = true
  const next = await f.resolve(source('replacement'))
  await f.apply(next)
  assert.equal((await f.wait(next)).status, 'failed')
  assert.ok(previous.every(mount => !mount.disposed))
  assert.ok(f.mounts.slice(previous.length).every(mount => mount.disposed))
  assert.equal((await f.installer.rows('bot-extra'))[0].id, installed.installedId)
})

test('a skill replacement whose public catalog cannot read it preserves the previous skill', async t => {
  let revision = 0
  const prepareSkill = async (source, { root }) => {
    const current = ++revision
    await mkdir(root, { recursive: true })
    const directory = await mkdtemp(join(root, 'skill-'))
    await writeFile(join(directory, 'SKILL.md'), `---\nname: demo\ndescription: Demo\n---\nVersion ${current}`)
    return { directory, name: 'demo', description: 'Demo', source, revision: `revision-${current}`, digest: String(current).repeat(64), fileCount: 1, cleanup: () => rm(directory, { recursive: true, force: true }) }
  }
  const f = await fixture(t, { installer: { prepareSkill } })
  const original = await f.resolve('https://github.com/example/demo')
  await f.apply(original)
  const installed = await f.wait(original)
  assert.equal(installed.status, 'discovered')
  const skills = f.adapters.get('bot-extra').ctx.skills
  const get = skills.get.bind(skills)
  skills.get = async (...args) => {
    const definition = await get(...args)
    return definition?.content === 'Version 2' ? undefined : definition
  }
  const next = await f.resolve('https://github.com/example/demo')
  await f.apply(next)
  assert.equal((await f.wait(next)).status, 'failed')
  assert.equal((await f.installer.read(installed.installedId, sessionId)).content, 'Version 1')
  assert.equal((await skills.get('demo')).content, 'Version 1')
})
