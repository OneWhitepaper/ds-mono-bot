import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as PluginManagerTools from '@deepseek-ai/dsh-plugin-manager/tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { install as installChannel } from '../src/host/channel.js'
import { install as installEngineSettings } from '../src/host/engine-settings.js'
import { install as installFolders } from '../src/host/folders.js'
import { remoteAccessError } from '../src/host/phone.js'
import { createRemoteService } from '../src/host/remote.js'

function fakeContext(overrides = {}) {
  const services = new Map(Object.entries(overrides.services ?? {}))
  const routes = new Map()
  return {
    get: name => services.get(name),
    effect: (fn) => { fn?.(); return () => {} },
    on: () => () => {},
    connection: {
      fetch: {
        register: (spec) => { routes.set(spec.path, spec); return () => routes.delete(spec.path) },
      },
    },
    workspaceRegistry: overrides.workspaceRegistry ?? {
      archivedSessionIds: [],
      list: () => [],
      unarchiveSession: async () => {},
    },
    sessionController: overrides.sessionController ?? {
      list: async () => ({ items: [] }),
    },
    ...overrides.extra,
  }
}

function makeHarness({ readOnly = undefined, services = {}, workspaceRegistry, sessionController, agents = {} } = {}) {
  const ctx = fakeContext({ services, workspaceRegistry, sessionController })
  const state = {
    revision: 1,
    bots: {},
    rooms: {},
    agents,
    prefs: {},
    questions: {},
    views: {},
    exchangeTurns: {},
    exchanges: [],
    sections: [],
  }
  const adopted = []
  const rt = {
    ctx,
    state,
    config: { version: '0.4.0' },
    readOnly: () => readOnly,
    refresh: async () => {},
    load: async () => {},
    save: async () => {},
    bootstrap: async () => {},
    catalog: async () => {},
    loadSecrets: async () => {},
    cachedCatalog: () => [],
    cachedDefault: () => null,
    defaultRef: () => null,
    secretsView: () => [],
    secretStoreStatus: () => ({}),
    capabilityLibraryView: () => ({}),
    activityView: () => ({}),
    workView: () => ({}),
    roomWorkView: () => ({}),
    approvalsView: () => [],
    memoryNews: () => ({}),
    memoryReviews: () => ({}),
    learningView: () => ({}),
    learningSettledView: () => ({}),
    connectorsView: () => [],
    capabilityStatusesView: () => ({}),
    phoneView: () => ({}),
    mcpView: () => ({}),
    phoneServe: () => {},
    subscribeFeed: () => () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    agentOf: sid => Object.values(state.agents).find(a => a.sessions?.includes(sid)),
    pastOwners: new Map(),
    adoptAgentSession: async (agentId, sessionId) => {
      adopted.push({ agentId, sessionId })
      state.agents[agentId].sessions.push(sessionId)
      return sessionId
    },
    noteFailure: () => {},
  }
  installEngineSettings(rt)
  installChannel(rt)
  return { rt, ctx, state, adopted }
}

test('engine-settings-list redacts secrets and engine-settings-mutate preserves them with conflict handling', async () => {
  const schema = Schema.object({
    maxTurns: Schema.number().default(30),
    enabled: Schema.boolean().default(true),
    apiKey: Schema.string().role('secret'),
  })
  const stored = { maxTurns: 30, enabled: true, apiKey: 'sk-super-secret' }
  let revision = 3
  const describeCalls = []
  const settings = {
    writable: true,
    describe(options) {
      describeCalls.push(options)
      const redacted = { maxTurns: stored.maxTurns, enabled: stored.enabled }
      return [{
        ns: 'agent-loop',
        autoGenerate: true,
        schema,
        value: options?.redactSecrets ? redacted : stored,
        applies: 'live',
        revision,
        secrets: [{ path: ['apiKey'], set: Boolean(stored.apiKey) }],
      }]
    },
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'agent-loop')
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw Object.assign(new Error('Revision mismatch'), { code: 'SETTINGS_CONFLICT', expected: expectedRevision, actual: revision })
      }
      for (const op of ops) {
        if (op.op === 'set') stored[op.path[0]] = op.value
        else if (op.op === 'unset') delete stored[op.path[0]]
      }
      revision += 1
    },
  }

  const { rt } = makeHarness({ services: { settings } })
  const listed = await rt.channelCall('engine-settings-list', {})
  assert.equal(listed.ok, true)
  assert.equal(listed.value.available, true)
  assert.equal(listed.value.writable, true)
  assert.equal(describeCalls[0]?.redactSecrets, true)
  const ns = listed.value.namespaces[0]
  assert.equal(ns.ns, 'agent-loop')
  assert.equal(ns.value.apiKey, undefined)
  assert.deepEqual(ns.secrets, [{ path: ['apiKey'], set: true }])
  assert.equal(typeof ns.schema.uid, 'number')
  assert.equal(typeof ns.schema.refs, 'object')

  const mutated = await rt.channelCall('engine-settings-mutate', {
    ns: 'agent-loop',
    ops: [{ op: 'set', path: ['maxTurns'], value: 50 }],
    expectedRevision: 3,
  })
  assert.equal(mutated.ok, true)
  assert.equal(mutated.value.value.maxTurns, 50)
  assert.equal(mutated.value.revision, 4)
  assert.equal(stored.apiKey, 'sk-super-secret', 'redacted secret stays intact across non-secret path mutations')

  const conflict = await rt.channelCall('engine-settings-mutate', {
    ns: 'agent-loop',
    ops: [{ op: 'set', path: ['maxTurns'], value: 60 }],
    expectedRevision: 3,
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'bot/stale')

  const protoAttack = await rt.channelCall('engine-settings-mutate', {
    ns: 'agent-loop',
    ops: [{ op: 'set', path: ['__proto__', 'polluted'], value: true }],
  })
  assert.equal(protoAttack.ok, false)
  assert.equal(protoAttack.error.code, 'bot/invalid')

  const missingVal = await rt.channelCall('engine-settings-mutate', {
    ns: 'agent-loop',
    ops: [{ op: 'set', path: ['maxTurns'] }],
  })
  assert.equal(missingVal.ok, false)
  assert.equal(missingVal.error.code, 'bot/invalid')
})

test('engine-account endpoints never access credentials and enforce loopback callback origins', async () => {
  let leakedCredRead = false
  let lastSignIn = null
  const deepseekAccount = {
    async getState() {
      return {
        status: 'credential-stored',
        links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' },
        attempt: null,
      }
    },
    async getProfile() {
      return { status: 'ready', value: { id: 'u1', name: 'Alice', contact: 'a***@example.com' } }
    },
    async getBalance() {
      return { status: 'ready', value: [{ currency: 'CNY', balance: '12.50' }], bonusWallets: [] }
    },
    async startSignIn(client, callbackOrigin, loginSource) {
      lastSignIn = { client, callbackOrigin, loginSource }
      return { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/oauth' } }
    },
    async cancelSignIn(id) {
      return { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id, phase: 'cancelled' } }
    },
    async signOut() {
      return { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
    },
    async getPlatformSession() { leakedCredRead = true; return { token: 'SECRET' } },
    async resolveToken() { leakedCredRead = true; return 'SECRET' },
  }

  const { rt } = makeHarness({ services: { deepseekAccount } })
  const stateRes = await rt.channelCall('engine-account-state', { locale: 'zh-CN' })
  assert.equal(stateRes.ok, true)
  assert.equal(stateRes.value.profile.value.name, 'Alice')
  assert.equal(stateRes.value.balance.value[0].balance, '12.50')
  assert.equal(leakedCredRead, false)

  const evilSignIn = await rt.channelCall('engine-account-signin', { callbackOrigin: 'https://evil.example/cb' })
  assert.equal(evilSignIn.ok, false)
  assert.equal(evilSignIn.error.code, 'bot/refused')

  const okSignIn = await rt.channelCall('engine-account-signin', { callbackOrigin: 'http://127.0.0.1:41901' })
  assert.equal(okSignIn.ok, true)
  assert.equal(lastSignIn.callbackOrigin, 'http://127.0.0.1:41901')
  assert.equal(lastSignIn.loginSource, 'desktop')

  // Custom Electron scheme falls back to the host request's own loopback HTTP origin.
  const fallbackSignIn = await rt.channelCall('engine-account-signin', {}, undefined, { requestOrigin: 'http://127.0.0.1:41902' })
  assert.equal(fallbackSignIn.ok, true)
  assert.equal(lastSignIn.callbackOrigin, 'http://127.0.0.1:41902')

  const cancelled = await rt.channelCall('engine-account-cancel', { attemptId: 'att-1' })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.value.view.attempt.phase, 'cancelled')

  const signedOut = await rt.channelCall('engine-account-signout', {})
  assert.equal(signedOut.ok, true)
  assert.equal(signedOut.value.view.status, 'signed-out')
})

test('engine-plugins, engine-presets, engine-archived, and engine-classic-sessions honor real contracts', async () => {
  const calls = []
  let selectedDefault = 'default'
  let presetRev = 2
  const archived = ['s-archived-1']

  const pluginManager = {
    async listBundles() {
      return [{ name: '@example/bundle', official: false, availability: 'profile', version: '1.0.0', enabled: true, installed: true, optional: false, removable: true, updatable: true, rows: [] }]
    },
    async listPlugins() {
      return [{ id: 'p1', moduleName: '@example/plugin', enabled: true, status: 'active' }]
    },
    async setBundleEnabled(name, enabled) { calls.push(['bundle', name, enabled]); return { changed: true, application: 'applied', stage: 'enable', target: name, enabled } },
    async setPluginEnabled(id, enabled) { calls.push(['plugin', id, enabled]); return { changed: true, application: 'restart-required', stage: 'enable', target: id, enabled } },
    async installBundle(spec, opts) { calls.push(['install', spec, opts.enabled]); return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: spec } },
    async removeBundle(name) { calls.push(['remove', name]); return { changed: true, application: 'applied', stage: 'remove', target: name } },
  }
  const agentPresets = {
    async remoteExportList() {
      return {
        presets: [
          { id: 'default', name: 'Default', isDefault: selectedDefault === 'default' },
          { id: 'minimal', name: 'Minimal', isDefault: selectedDefault === 'minimal' },
          { id: 'bad', name: 'Broken', isDefault: false, broken: 'missing plugin' },
        ],
      }
    },
    async readDocument(id) {
      if (id === 'minimal') return { agentPreset: 'minimal', content: '- name: terminal\n' }
      const err = new Error(`Unknown agent preset: ${id}`)
      err.code = 'agent-preset/not-found'
      throw err
    },
  }
  const settings = {
    writable: true,
    describe: () => [{ ns: 'agent-preset-registry', autoGenerate: false, schema: {}, value: { selectedDefault }, applies: 'live', revision: presetRev, secrets: [] }],
    async mutate(ns, ops) {
      assert.equal(ns, 'agent-preset-registry')
      const op = ops[0]
      selectedDefault = op.op === 'unset' ? 'default' : op.value
      presetRev += 1
    },
  }
  const workspaceRegistry = {
    get archivedSessionIds() { return archived },
    list: () => [{ id: 'ws-1', sessionIds: ['s-classic-1'] }],
    async unarchiveSession(id) {
      const idx = archived.indexOf(id)
      if (idx >= 0) archived.splice(idx, 1)
    },
  }
  const sessionController = {
    async list() {
      return {
        items: [
          { sessionId: 's-classic-1', updatedAt: 1700000100000, running: false, blank: false, projections: { values: { title: 'Debug build' } } },
          { sessionId: 's-archived-1', updatedAt: 1700000000000, running: false, blank: false, cwd: '/work', projections: { values: { title: 'Old analysis' } } },
        ],
      }
    },
  }

  const { rt, adopted } = makeHarness({
    services: { pluginManager, agentPresets, settings },
    workspaceRegistry,
    sessionController,
    agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s-classic-1'] } },
  })

  const plist = await rt.channelCall('engine-plugins-list', {})
  assert.equal(plist.ok, true)
  assert.equal(plist.value.bundles.length, 1)
  assert.equal(plist.value.plugins.length, 1)

  const badInstall = await rt.channelCall('engine-plugins-install', { spec: 'bad\x00spec' })
  assert.equal(badInstall.ok, false)
  assert.equal(badInstall.error.code, 'bot/invalid')

  await rt.channelCall('engine-plugins-toggle-bundle', { name: '@example/bundle', enabled: false })
  await rt.channelCall('engine-plugins-toggle-plugin', { id: 'p1', enabled: false })
  await rt.channelCall('engine-plugins-install', { spec: '@example/new', enabled: true })
  await rt.channelCall('engine-plugins-remove', { name: '@example/bundle' })
  assert.deepEqual(calls, [
    ['bundle', '@example/bundle', false],
    ['plugin', 'p1', false],
    ['install', '@example/new', true],
    ['remove', '@example/bundle'],
  ])

  const brokenPreset = await rt.channelCall('engine-presets-default', { id: 'bad' })
  assert.equal(brokenPreset.ok, false)
  assert.equal(brokenPreset.error.code, 'bot/refused')

  const switchedPreset = await rt.channelCall('engine-presets-default', { id: 'minimal', expectedRevision: 2 })
  assert.equal(switchedPreset.ok, true)
  assert.equal(switchedPreset.value.presets.find(p => p.id === 'minimal').isDefault, true)

  const readPreset = await rt.channelCall('engine-presets-read', { id: 'minimal' })
  assert.equal(readPreset.ok, true)
  assert.equal(readPreset.value.id, 'minimal')
  assert.equal(readPreset.value.content, '- name: terminal\n')

  const missingPreset = await rt.channelCall('engine-presets-read', { id: 'does-not-exist' })
  assert.equal(missingPreset.ok, false)
  assert.equal(missingPreset.error.code, 'bot/not-found')

  const classic = await rt.channelCall('engine-classic-sessions', {})
  assert.equal(classic.ok, true)
  assert.deepEqual(classic.value.sessions, [{
    id: 's-classic-1',
    title: 'Debug build',
    updatedAt: 1700000100000,
    running: false,
    blank: false,
    workspaceId: 'ws-1',
  }])

  const archList = await rt.channelCall('engine-archived-list', {})
  assert.equal(archList.ok, true)
  assert.equal(archList.value.sessions[0].id, 's-archived-1')
  assert.equal(archList.value.sessions[0].title, 'Old analysis')

  const restored = await rt.channelCall('engine-archived-unarchive', { sessionId: 's-archived-1' })
  assert.equal(restored.ok, true)
  assert.equal(restored.value.restored, true)
  assert.equal(restored.value.adoptedAgentId, 'a1')
  assert.deepEqual(adopted, [{ agentId: 'a1', sessionId: 's-archived-1' }])
})

test('classic workspace registration accepts only existing directories outside Harness data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'momo-classic-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'harness')
  const workspace = join(root, 'project')
  const file = join(root, 'notes.txt')
  const link = join(root, 'linked-project')
  const protectedLink = join(root, 'linked-data')
  await Promise.all([mkdir(data), mkdir(workspace), writeFile(file, '')])
  await Promise.all([symlink(workspace, link, 'junction'), symlink(data, protectedLink, 'junction')])
  const registered = []
  const workspaceRegistry = {
    get: () => undefined,
    async create(path) {
      registered.push(path)
      return { id: 'ws-1', title: 'project' }
    },
  }
  const { rt } = makeHarness({ workspaceRegistry })
  rt.dshHome = data
  rt.home = join(data, 'bot')
  installFolders(rt)
  const add = path => rt.channelCall('engine-classic-workspace-add', { path })
  for (const path of ['relative', join(root, 'missing'), file]) {
    assert.equal((await add(path)).error.code, 'bot/invalid')
  }
  for (const path of [root, data, protectedLink]) {
    assert.equal((await add(path)).error.code, 'bot/refused')
  }
  assert.deepEqual((await add(link)).value, { id: 'ws-1', name: 'project' })
  assert.deepEqual(registered, [await realpath(workspace)])
})

test('read-only windows can read engine settings but cannot mutate; phone and remote reject all engine-* endpoints', async () => {
  const { rt } = makeHarness({
    readOnly: 'Another dsh holds this team',
    services: {
      agentPresets: {
        async remoteExportList() { return { presets: [{ id: 'standard', isDefault: true }] } },
        async readDocument(id) { return { agentPreset: id, content: '- name: core\n' } },
      },
    },
  })
  for (const [readEp, body] of [
    ['engine-settings-list', {}],
    ['engine-account-state', {}],
    ['engine-plugins-list', {}],
    ['engine-presets-list', {}],
    ['engine-presets-read', { id: 'standard' }],
    ['engine-archived-list', {}],
    ['engine-classic-sessions', {}],
  ]) {
    const res = await rt.channelCall(readEp, body)
    assert.equal(res.ok, true, `${readEp} should be allowed read-only`)
  }
  for (const writeEp of ['engine-settings-mutate', 'engine-account-signin', 'engine-plugins-install', 'engine-presets-default', 'engine-archived-unarchive']) {
    const res = await rt.channelCall(writeEp, {})
    assert.equal(res.ok, false, `${writeEp} must be refused read-only`)
    assert.equal(res.error.code, 'bot/read-only')
  }

  for (const ep of ['engine-settings-list', 'engine-settings-mutate', 'engine-account-state', 'engine-classic-sessions', 'plugins-list', 'plugins-install', 'plugins-custom-save', 'plugins-source-save']) {
    assert.equal(remoteAccessError({ deviceId: 'p1', kind: 'phone' }, ep).code, 'bot/refused')
    assert.equal(remoteAccessError({ deviceId: 'b1', kind: 'browser' }, ep).code, 'bot/refused')
  }

  const RemoteService = createRemoteService(rt)
  const fakeRemote = Object.create(RemoteService.prototype)
  for (const ep of ['engine-settings-list', 'plugins-list', 'plugins-install', 'plugins-custom-save']) {
    const rpcRes = await fakeRemote.call(ep, {})
    assert.equal(rpcRes.ok, false, `${ep} must be refused on remote RPC`)
    assert.equal(rpcRes.error.code, 'bot/refused')
  }

  // Remote RPC strips `data` from `folders` so host data paths never leak remotely.
  const folderRemote = createRemoteService({
    ...rt,
    channelCall: async (name) => (name === 'folders'
      ? { ok: true, value: { team: '/tmp/team', data: '/tmp/secret-data', picker: null, folders: [] } }
      : { ok: false }),
  })
  const folderClient = Object.create(folderRemote.prototype)
  const folderRes = await folderClient.call('folders', {})
  assert.equal(folderRes.ok, true)
  assert.equal(folderRes.value.team, '/tmp/team')
  assert.equal('data' in folderRes.value, false, 'remote folders must strip protected data path')
})

test('archived-list excludes Bot/group segments and archived-unarchive refuses restoring them', async () => {
  const unarchived = []
  const { rt } = makeHarness({
    workspaceRegistry: {
      archivedSessionIds: ['s-classic-arch', 's-bot-part', 's-room-part'],
      list: () => [],
      unarchiveSession: async sid => unarchived.push(sid),
    },
  })
  rt.roomOf = id => (id === 's-room-part' || id === 'r1' ? { id: 'r1', name: 'Ops' } : undefined)
  rt.pastOwners = new Map([['s-bot-part', { botId: 'b1' }]])

  const list = await rt.channelCall('engine-archived-list', {})
  assert.equal(list.ok, true)
  assert.deepEqual(list.value.sessions.map(entry => entry.id), ['s-classic-arch'])

  for (const ownedSid of ['s-bot-part', 's-room-part']) {
    const res = await rt.channelCall('engine-archived-unarchive', { sessionId: ownedSid })
    assert.equal(res.ok, false, `${ownedSid} must be refused`)
    assert.equal(res.error.code, 'bot/refused')
  }
  assert.deepEqual(unarchived, [], 'refused restore must not call workspaceRegistry.unarchiveSession')
})

test('Classic Agent approvals bridge into approvalsView without botId, and session-scoped stop-agent cancels only the targeted session', async () => {
  const { install: installApprovals } = await import('../src/host/approvals.js')
  const { install: installTurns } = await import('../src/host/turns.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const ctx = fakeContext()
  const cancelled = []
  const approvalWaitCalls = []
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, agents: { a1: { id: 'a1', sessions: ['cs-1', 'cs-2'] } } },
    load: async () => {},
    warn: () => {},
    groupOwners: new Map(),
    taskOwners: new Map(),
    chatOwners: new Map(),
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOf: () => undefined,
    agentById: id => (id === 'a1' ? { id: 'a1', sessions: ['cs-1', 'cs-2'] } : undefined),
    agentOf: sid => (sid === 'cs-1' || sid === 'cs-2' ? { id: 'a1', sessions: ['cs-1', 'cs-2'] } : undefined),
    resolveAgent: async sid => ({ cancel: reason => cancelled.push([sid, reason]) }),
    approvalWaiting: entry => approvalWaitCalls.push(entry),
    switchJobs: () => [],
  }
  installTurns(rt)
  installApprovals(rt)

  // Classic Agent approval request queues in approvalsView without botId, never triggers bot-only approvalWaiting or activity['undefined'].
  let nextCalled = false
  const approvalMiddleware = ctx.listeners.get('approval/request').at(-1)
  const outcomePromise = approvalMiddleware({
    agent: { id: 'cs-1', session: { id: 'cs-1' } },
    toolName: 'bash',
    reason: 'Run build script',
    callId: 'c1',
    signal: new AbortController().signal,
  }, () => {
    nextCalled = true
    return new Promise(() => {})
  })
  await Promise.resolve()
  assert.equal(nextCalled, true, 'Classic Agent approval still races DSH native card when present')
  const view = rt.approvalsView()
  assert.equal(view.length, 1)
  assert.equal(view[0].sessionId, 'cs-1')
  assert.equal('botId' in view[0], false)
  assert.equal(view[0].answerable, true)
  assert.equal(approvalWaitCalls.length, 0, 'Classic Agent approval must not trigger Bot mobile approvalWaiting')
  assert.equal('undefined' in rt.activityView(), false, 'activityView must not gain an undefined key')

  rt.answerApproval(view[0].id, 'allow')
  assert.equal(await outcomePromise, 'allowed-once')
  assert.equal(rt.approvalsView().length, 0)

  // Session-scoped stopAgent cancels only cs-2 and leaves cs-1 running; unscoped stops remaining cs-1.
  rt.live.set('cs-1', { turn: 1, since: 100, texts: [], shown: 0 })
  rt.live.set('cs-2', { turn: 2, since: 200, texts: [], shown: 0 })
  assert.equal(await rt.stopAgent('a1', 'cs-2'), true)
  assert.deepEqual(cancelled, [['cs-2', { kind: 'user' }]])
  assert.equal(await rt.stopAgent('a1', 'foreign-session'), false)
  assert.deepEqual(cancelled, [['cs-2', { kind: 'user' }]])
  rt.live.delete('cs-2')
  assert.equal(await rt.stopAgent('a1'), true)
  assert.deepEqual(cancelled, [['cs-2', { kind: 'user' }], ['cs-1', { kind: 'user' }]])
})

test('custom plugin indexes normalize Git repository links and reject unsafe Git sources', async () => {
  const previouslySaved = 'https://github.com/acme/previously-saved'
  let indexes = [previouslySaved]
  const pluginMarket = {
    listIndexes: () => indexes.map(url => ({ url })),
    setIndexes: async urls => { indexes = urls },
    search: async url => ({ url, fetchedAt: 1, total: 0, nextOffset: null, entries: [] }),
  }
  const { rt } = makeHarness({ services: { pluginMarket } })
  const call = rt.channelCall
  const save = async (urls, expected = indexes) => call('engine-plugin-market-set-indexes', { expected, urls })

  const rawIndex = 'https://raw.githubusercontent.com/acme/plugins/main/index.json'
  const result = await save([
    previouslySaved,
    'https://github.com/acme/plugins',
    'git@github.com:acme/ssh-plugins.git',
    'ssh://git@git.example.test/acme/plugins.git?path=market/index.json&ref=release%2Fstable',
    rawIndex,
  ])
  assert.deepEqual(result.value.indexes.map(index => index.url), [
    previouslySaved,
    'git+https://github.com/acme/plugins.git',
    'git+ssh://git@github.com/acme/ssh-plugins.git',
    'git+ssh://git@git.example.test/acme/plugins.git?path=market%2Findex.json&ref=release%2Fstable',
    rawIndex,
  ])
  assert.equal((await call('engine-plugin-market-search', { url: previouslySaved })).value.url, previouslySaved)
  assert.equal((await call('engine-plugin-market-search', { url: 'https://github.com/acme/plugins' })).value.url,
    'git+https://github.com/acme/plugins.git')
  assert.equal((await call('engine-plugin-market-search', { url: 'https://github.com/acme/undeclared' })).error.code, 'bot/refused')

  const before = indexes
  for (const address of [
    'git+https://git.example.test/acme/plugins?path=../index.json',
    'git+https://git.example.test/acme/plugins?ref=main&ref=release',
    'git+https://git.example.test/acme/plugins?ref=feature%20work',
    'git+http://git.example.test/acme/plugins',
    'git+https://user:password@example.test/acme/plugins',
    'https://user:password@example.test/index.json',
    'https://example.test/index.json#',
    `https://example.test/${'界'.repeat(240)}.json`,
  ]) assert.equal((await save([...indexes, address])).error.code, 'bot/invalid')
  assert.equal(indexes, before)
})

test('agent plugin discovery uses an exact compatible indexed target and binds script consent to it', async () => {
  const index = 'https://plugins.example.test/index.json'
  let indexes = []
  const requested = []
  const version = { version: '1.2.3', compatibility: { compatible: true }, install: { spec: '@fixture/momo@1.2.3', registry: 'https://plugins.example.test/' } }
  const entry = { name: '@fixture/momo', versions: [version, { ...version, version: '2.0.0', compatibility: { compatible: false } }], installation: { status: 'not-installed' } }
  const pluginMarket = {
    listIndexes: () => indexes.map(url => ({ url })),
    setIndexes: async urls => { indexes = urls },
    search: async (url, query) => ({ url, title: 'Fixture index', fetchedAt: 1, total: 1, nextOffset: null, entries: [entry], query }),
    entry: async (url, name) => url === index && name === entry.name ? entry : undefined,
  }
  const pluginManager = {
    installBundle: async (spec, options) => {
      requested.push({ spec, options })
      return options.approvedBuilds?.length ? { application: 'applied' } : { application: 'failed', pendingBuilds: ['fixture-native'] }
    },
  }
  const { rt } = makeHarness({ services: { pluginMarket, pluginManager } })
  const call = rt.channelCall
  assert.equal((await call('engine-plugin-market-set-indexes', { expected: [], urls: ['https://user:secret@example.test/index'] })).error.code, 'bot/invalid')
  assert.equal((await call('engine-plugin-market-set-indexes', { expected: [], urls: [index] })).ok, true)
  assert.equal((await call('engine-plugin-market-set-indexes', { expected: [], urls: [] })).error.code, 'bot/stale')
  const search = await call('engine-plugin-market-search', { url: index, text: 'mo' })
  assert.equal(search.value.entries[0].versions[0].install, undefined, 'the renderer does not choose the actual spec')
  const target = { url: index, name: entry.name, version: version.version }
  assert.equal((await call('engine-plugin-market-install', target)).error.code, 'bot/refused')
  assert.equal((await call('engine-plugin-market-install', { ...target, version: '2.0.0', confirmed: true })).error.code, 'bot/refused')
  const blocked = await call('engine-plugin-market-install', { ...target, confirmed: true, spec: 'bad', approvedBuilds: ['extra'] })
  assert.equal(blocked.value.application, 'failed')
  assert.deepEqual(requested, [{ spec: version.install.spec, options: { saveExact: true, enabled: true, expected: { name: entry.name, version: version.version }, registry: version.install.registry } }])
  assert.equal((await call('engine-plugin-market-install', { ...target, confirmed: true, buildApproval: 'arbitrary' })).error.code, 'bot/refused')
  const approved = { ...target, confirmed: true, buildApproval: blocked.value.buildApproval }
  assert.equal((await call('engine-plugin-market-install', approved)).value.application, 'applied')
  assert.deepEqual(requested[1].options.approvedBuilds, ['fixture-native'])
  assert.equal((await call('engine-plugin-market-install', approved)).error.code, 'bot/refused', 'consent can only be used once')
})

test('direct plugin install binds build approval to the source, registry and enable choice', async () => {
  const requests = []
  const pluginManager = {
    async installBundle(spec, options) {
      requests.push([spec, options])
      return options.approvedBuilds ? { application: 'applied' } : { application: 'failed', pendingBuilds: ['fixture-native'] }
    },
  }
  const { rt } = makeHarness({ services: { pluginManager } })
  const install = payload => rt.channelCall('engine-plugins-install', payload)
  const target = { spec: '@example/safe-bundle', enabled: false, registry: 'https://registry.example.test' }
  assert.equal((await install({ ...target, registry: 'file:///test/registry' })).error.code, 'bot/invalid')
  assert.equal((await install({ ...target, registry: 'https://fixture:fake@registry.example.test' })).error.code, 'bot/invalid')
  assert.equal(requests.length, 0)
  const initial = await install({ ...target, approvedBuilds: ['unexpected'] })
  assert.equal(initial.value.application, 'failed')
  assert.deepEqual(requests[0], [target.spec, { enabled: false, registry: `${target.registry}/` }])
  const consent = { ...target, buildApproval: initial.value.buildApproval }
  assert.equal((await install({ ...consent, spec: '@example/different' })).error.code, 'bot/refused')
  assert.equal((await install({ ...consent, enabled: true })).error.code, 'bot/refused')
  assert.equal((await install({ ...consent, registry: 'https://elsewhere.example.test' })).error.code, 'bot/refused')
  assert.equal(requests.length, 1)
  assert.equal((await install(consent)).value.application, 'applied')
  assert.deepEqual(requests[1], [target.spec, { enabled: false, registry: `${target.registry}/`, approvedBuilds: ['fixture-native'] }])
  assert.equal((await install(consent)).error.code, 'bot/refused')
})

test('Auto review may be selected only in an ordinary session and cannot be disabled while a saved session uses it', async () => {
  const bundleName = '@deepseek-ai/dsh-experimental-auto-review'
  const session = { id: 'owned', header: {} }
  let saved = 'workspace-write'
  let disabled = false
  let observed = 0
  const permissionPresets = {
    catalog: () => ({ options: [{ value: 'workspace-write' }, { value: 'auto' }] }),
    current: () => saved,
    set: (target, choice) => { assert.equal(target, session); saved = choice },
  }
  const sessionQuery = {
    listSessions: async () => [{ header: { id: 'persisted' } }],
    observeSession: async () => ({ header: {}, events: [{ type: 'permission/preset', data: { preset: saved } }], [Symbol.dispose]() { observed += 1 } }),
  }
  const pluginManager = {
    listBundles: async () => [{ name: bundleName, enabled: !disabled, rows: [{ entryId: 'auto-review' }] }],
    setBundleEnabled: async (name, enabled) => { assert.equal(name, bundleName); disabled = !enabled; return { application: 'applied' } },
  }
  const { rt } = makeHarness({ services: { permissionPresets, sessionQuery, pluginManager, sessions: new Map([[session.id, session]]) },
    agents: { a1: { id: 'a1', sessions: [session.id] } } })
  rt.resolveAgent = async () => ({ session })
  const call = rt.channelCall
  assert.equal((await call('engine-agent-permission', { sessionId: 'other' })).error.code, 'bot/refused')
  assert.equal((await call('engine-agent-permission-set', { sessionId: session.id, preset: 'auto' })).error.code, 'bot/refused')
  assert.equal((await call('engine-agent-permission-set', { sessionId: session.id, preset: 'auto', confirmAuto: true })).value.current, 'auto')
  for (const [endpoint, body] of [['engine-plugins-toggle-bundle', { name: bundleName, enabled: false }], ['engine-plugins-toggle-plugin', { id: 'auto-review', enabled: false }]]) {
    assert.match((await call(endpoint, body)).error.message, /before disabling/)
  }
  assert.equal(disabled, false)
  assert.equal(observed, 2)
  await call('engine-agent-permission-set', { sessionId: session.id, preset: 'workspace-write' })
  assert.equal((await call('engine-plugins-toggle-bundle', { name: bundleName, enabled: false })).value.application, 'applied')
  assert.equal(disabled, true)
  assert.equal(observed, 3)
})

test('Harness tool calls cannot disable, remove, or replace Auto review', async (t) => {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const bundleName = '@deepseek-ai/dsh-experimental-auto-review'
  const entryId = 'include:auto-review'
  const changes = []
  const change = (action) => (...args) => {
    changes.push([action, ...args])
    return { application: 'applied' }
  }
  ctx.provide('pluginManager', {
    listBundles: () => [{ name: bundleName, rows: [{ rowId: 'auto-review', entryId }] }],
    listPlugins: () => [{ moduleName: bundleName, entryId }],
    setPluginEnabled: change('plugin'), setBundleEnabled: change('bundle'), removeBundle: change('remove'),
    setVersionExemption: change('exemption'), installBundle: change('install'),
  })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  await ctx.plugin({ inject: ['tools'], apply: inner => installEngineSettings({ ctx: inner, state: {} }) })
  const agent = { id: 'ordinary-agent', session: { id: 'ordinary-agent' } }
  const scope = createScope(ctx, agent)
  t.after(async () => { await scope.dispose(); await ctx.fiber.dispose() })
  await scope.ctx.plugin(NativeExecutor)
  await scope.ctx.plugin(PluginManagerTools)

  const run = async (args) => {
    const batch = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(3000),
      calls: [{ id: 'manager-call', name: 'plugin_manager', arguments: JSON.stringify(args) }] })
    return batch.results[0].result
  }
  for (const args of [
    { action: 'set_plugin', target: entryId, enabled: false },
    { action: 'set_bundle', target: bundleName, enabled: false },
    { action: 'remove_bundle', target: bundleName },
    { action: 'set_version_exemption', target: `${bundleName}@0.2.3-alpha.2`, runtimeVersion: '0.2.3-alpha.2', enabled: false },
    { action: 'install_bundle', target: `${bundleName}@0.2.3-alpha.2` },
  ]) {
    const result = await run(args)
    assert.equal(result.isError, true, args.action)
    assert.match(result.error.message, /Auto review.*Plugins/)
  }
  assert.deepEqual(changes, [])
  assert.equal((await run({ action: 'list_bundles' })).isError, false)
  assert.equal((await run({ action: 'set_bundle', target: bundleName, enabled: true })).isError, false)
  assert.equal((await run({ action: 'set_plugin', target: 'include:other-plugin', enabled: false })).isError, false)
  assert.deepEqual(changes, [['bundle', bundleName, true], ['plugin', 'include:other-plugin', false]])
})

test('a saved delegated Auto session blocks disabling the integration with actionable feedback', async () => {
  const bundleName = '@deepseek-ai/dsh-experimental-auto-review'
  const header = { id: 'delegated', origin: 'subagent' }
  let changes = 0
  const { rt } = makeHarness({ services: {
    pluginManager: {
      listBundles: () => [{ name: bundleName, enabled: true }],
      setBundleEnabled: () => { changes += 1 },
    },
    sessionQuery: {
      listSessions: async () => [{ header: { id: 'ordinary' } }, { header, live: false, persisted: true }],
      observeSession: async () => ({ events: [{ type: 'permission/preset', data: { preset: 'auto' } }] }),
    },
  } })
  const result = await rt.channelCall('engine-plugins-toggle-bundle', { name: bundleName, enabled: false })
  assert.equal(result.error.code, 'bot/refused')
  assert.match(result.error.message, /Keep Auto review enabled.*saved subagent session/)
  assert.equal(changes, 0)
})
