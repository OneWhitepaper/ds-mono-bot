import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BlockAssembler, LlmRuntime, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as dshPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { accountModels, accountStatus, appMoMoAccountRequest, install } from '../src/host/momo-account.js'
import { install as installProviders } from '../src/host/providers.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installConversations } from '../src/host/conversations.js'
import { install as installModels } from '../src/host/models.js'

function fixture(t, { app = true, state = 'connected', models = [{ id: 'cloud-model', api: 'openai-completions' }], route = { baseURL: 'http://127.0.0.1:34567/v1', secret: 'fake-local-key' }, initialRoutes = {}, initialKeys = {}, savedRoutes, savedBackups, savedSelection, savedPreferences, accountId = 12, issuer = 'https://models.example.test', profileIssuer, usage, useNativeIPC, now } = {}) {
  const effects = [], disposers = [], calls = [], keys = { ...initialKeys }, ipc = new EventEmitter()
  const routes = { own: { api: 'openai-completions', apiKeyEnv: 'OWN_KEY', models: [{ id: 'own-model' }] }, ...structuredClone(initialRoutes) }
  let revision = 0, keyWrites = 0
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai'); assert.equal(expected, revision)
      for (const op of ops) {
        let target = routes
        for (const part of op.path.slice(1, -1)) target = target[part] ??= {}
        const last = op.path.at(-1)
        if (op.op === 'unset') delete target[last]
        else target[last] = structuredClone(op.value)
      }
      revision++
    },
  }
  const credentials = { set: async (key, value) => { keys[key] = value; keyWrites++ }, unset: async key => { delete keys[key]; keyWrites++ }, describe: async key => ({ configured: !!keys[key], writable: true }), resolve: async key => keys[key] === undefined ? undefined : { value: keys[key] } }
  const ctx = {
    get: name => ({ settings, credentials })[name], on: () => () => {}, effect: effect => effects.push(effect), logger: { warn() {}, info() {} },
    connection: { fetch: { register: () => () => {} } },
    llm: { listConfigurableProviders: () => Object.entries(routes).map(([provider, profile]) => ({ provider, displayName: profile.displayName ?? provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], declared: true })) },
  }
  const rt = { ctx, state: { bots: {}, rooms: {}, prefs: {}, ...(savedRoutes ? { momoAccountRoutes: structuredClone(savedRoutes) } : {}), ...(savedBackups ? { momoAccountRouteBackups: structuredClone(savedBackups) } : {}), ...(savedSelection ? { momoAccountModelSelection: structuredClone(savedSelection) } : {}), ...(savedPreferences ? { momoAccountModelPreferences: structuredClone(savedPreferences) } : {}) }, dropCatalog() {}, cachedCatalog: () => [], cachedDefault: () => undefined,
    catalog: async () => Object.entries(routes).flatMap(([provider, profile]) => profile.models.map(model => ({ ...model, provider, ref: `${provider}/${model.id}` }))),
    refresh: async () => {}, load: async () => {}, save: async ({ stage, commit } = {}) => { stage?.()?.(); commit?.() }, readOnly: () => undefined, phoneServe() {}, warn() {},
  }
  for (const name of ['bootstrap', 'loadSecrets', 'secretStoreStatus', 'secretsView', 'activityView', 'workView', 'roomWorkView', 'approvalsView', 'memoryNews',
    'learningView', 'learningSettledView', 'connectorsView', 'capabilityStatusesView', 'phoneView']) rt[name] = () => ({})
  rt.memoryReviews = () => 0
  installProviders(rt); installChannel(rt)
  const status = () => ({ state, configured: true, issuer, profileIssuer, account: state === 'connected' ? { id: accountId, username: 'demo', quota: 500, usedQuota: 100, secret: 'never-show' } : undefined, access_token: 'never-show' })
  const request = async (method, body) => {
    calls.push({ method, body })
    const name = method.slice('momo-account:'.length)
    if (['status', 'refresh', 'cancel', 'configure'].includes(name)) return status()
    if (name === 'sign-in') { state = 'connected'; return status() }
    if (name === 'sign-out') { state = 'signed-out'; return status() }
    if (name === 'models') return typeof models === 'function' ? models() : models
    if (name === 'route') return route
    if (name === 'usage') return usage ?? { items: [{ id: 7, model_name: 'cloud-model', created_at: 12345, prompt_tokens: 10, completion_tokens: 3, quota: 2, request_id: 'request-example', token: 'never-show' }], total: 1 }
    if (name === 'open') return { access_token: 'never-show' }
    throw new Error(`Unexpected ${method}`)
  }
  install(rt, { env: app ? { DS_BOT_APP: '1' } : {}, request: useNativeIPC ? (method, body) => appMoMoAccountRequest(method, body, ipc) : request, ipc, now })
  const post = (name, body, meta = { localUI: true }) => rt.channelCall(name, body, undefined, meta)
  const start = async () => { for (const effect of effects.splice(0)) { const cleanup = effect(); if (cleanup) disposers.push(cleanup) }; await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }
  t.after(() => disposers.forEach(dispose => dispose()))
  return { rt, routes, keys, calls, ipc, post, start, switchAccount: id => { accountId = id }, routeWrites: () => ({ settings: revision, keys: keyWrites }) }
}

const sseData = event => `data: ${JSON.stringify(event)}\n\n`

function writeResponses(res) {
  const part = { type: 'output_text', text: 'OK', annotations: [] }
  const item = { type: 'message', id: 'msg_mock', status: 'completed', role: 'assistant', content: [part] }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: part.text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_mock', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map(sseData).join(''))
}

async function wireFixture(t, respond) {
  const requests = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const request = { path: req.url.split('?')[0], body }
    requests.push(request)
    respond(request, res)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  return { requests, baseURL: `http://127.0.0.1:${upstream.address().port}/v1` }
}

test('cloud picker selection applies by logical model ID without changing the managed routes', async t => {
  let models = [{ id: 'shared', api: 'openai-completions' }, { id: 'shared', api: 'anthropic-messages' }, { id: 'other', api: 'openai-responses' }]
  const f = fixture(t, { models: () => models })
  await f.start()
  const select = modelIds => f.post('momo-account-model-selection-set', { modelIds })
  const read = () => f.post('momo-account-model-selection')
  const configured = structuredClone(f.routes)
  const writes = f.routeWrites()

  const { preferenceScope, ...initial } = (await read()).value
  assert.equal(typeof preferenceScope, 'string')
  assert.deepEqual(initial, { models, modelIds: null })
  assert.equal(f.rt.isMoMoModelHidden('other'), false)
  assert.deepEqual((await select(['shared', 'unknown', 'shared'])).value, { models, modelIds: ['shared'], preferenceScope })
  assert.equal(f.rt.isMoMoModelHidden('shared'), false)
  assert.equal(f.rt.isMoMoModelHidden('other'), true)
  assert.deepEqual(f.routes, configured)
  assert.deepEqual(f.routeWrites(), writes)

  models = [...models, { id: 'new', api: 'openai-responses' }]
  await f.post('momo-account-refresh')
  const { preferenceScope: updatedScope, ...updated } = (await read()).value
  assert.notEqual(updatedScope, preferenceScope)
  assert.deepEqual(updated, { models, modelIds: ['shared'] })
  assert.equal(f.rt.isMoMoModelHidden('new'), true)

  assert.deepEqual((await select([])).value.modelIds, [])
  assert.equal(f.rt.isMoMoModelHidden('shared'), true)
  assert.equal((await select(null)).value.modelIds, null)
  assert.equal(f.rt.isMoMoModelHidden('new'), false)
})

test('a cloud picker selection survives sign-out and restart only for its original issuer and account', async t => {
  const f = fixture(t)
  await f.start()
  assert.equal((await f.post('momo-account-model-selection-set', { modelIds: [] })).ok, true)
  const savedSelection = f.rt.state.momoAccountModelSelection
  await f.post('momo-account-sign-out')
  assert.equal(f.rt.isMoMoModelHidden('cloud-model'), false)
  assert.equal((await f.post('momo-account-model-selection')).ok, false)
  assert.deepEqual(f.rt.state.momoAccountModelSelection, savedSelection)
  for (const [options, hidden] of [[{}, true], [{ accountId: 13 }, false], [{ issuer: 'https://elsewhere.example.test' }, false]]) {
    const reopened = fixture(t, { savedSelection, ...options })
    await reopened.start()
    const response = await reopened.post('momo-account-model-selection')
    assert.equal(reopened.rt.isMoMoModelHidden('cloud-model'), hidden)
    assert.deepEqual(response.value.modelIds, hidden ? [] : null)
  }
})

test('only writable local desktop account settings can change picker selection', async t => {
  const f = fixture(t)
  await f.start()
  const endpoint = 'momo-account-model-selection-set'
  for (const meta of [{ remote: true, localUI: true }, {}, false]) {
    assert.equal((await f.post(endpoint, { modelIds: [] }, meta)).ok, false)
    assert.equal((await f.post('momo-account-model-selection', {}, meta)).ok, false)
  }
  assert.equal((await f.post(endpoint, { modelIds: 'cloud-model' })).ok, false)
  f.rt.readOnly = () => 'This team is open elsewhere.'
  assert.equal((await f.post(endpoint, { modelIds: [] })).error?.code, 'bot/read-only')
  f.rt.readOnly = () => undefined
  f.rt.save = async () => { throw new Error('mock write failure') }
  assert.equal((await f.post(endpoint, { modelIds: [] })).ok, false)
  assert.equal(f.rt.isMoMoModelHidden('cloud-model'), false)
  assert.equal((await f.post('momo-account-model-selection')).value.modelIds, null)
})

const editCloudModel = 'momo-account-model-preferences-set'

test('an official issuer migration preserves local picker and route preferences for the same account', async t => {
  const legacyIssuer = 'https://39.107.37.149'
  const issuer = 'https://momo.agentera.com.cn'
  const before = fixture(t, { issuer: legacyIssuer })
  await before.start()
  assert.equal((await before.post('momo-account-model-selection-set', { modelIds: [] })).ok, true)
  const { preferenceScope } = (await before.post('momo-account-model-selection')).value
  const preferences = { contextWindow: 12000, maxTokens: 2048 }
  assert.equal((await before.post(editCloudModel, { id: 'cloud-model', api: 'openai-completions', preferences, preferenceScope })).ok, true)

  const { momoAccountModelSelection: savedSelection, momoAccountModelPreferences: savedPreferences } = before.rt.state
  for (const [scope, retained] of [[{ profileIssuer: legacyIssuer }, true], [{ profileIssuer: legacyIssuer, accountId: 13 }, false], [{}, false]]) {
    const reopened = fixture(t, { issuer, savedSelection, savedPreferences, ...scope })
    await reopened.start()
    assert.equal((await reopened.post('momo-account-status')).value.issuer, issuer)
    assert.equal(reopened.rt.isMoMoModelHidden('cloud-model'), retained)
    assert.deepEqual(reopened.rt.momoModelPreferences('momo-cloud/cloud-model'), retained ? preferences : undefined)
  }
})

test('cloud preferences narrow only the exact published route and preserve stable IDs and original capabilities', async t => {
  const api = 'openai-completions'
  const chat = { id: 'primary', api, model: 'wire-name', group: 'Plus', name: 'Cloud name',
    contextWindow: 100000, maxTokens: 16000, input: ['text', 'image'], reasoningEfforts: { low: 'low', high: 'high' }, legacy: true }
  const peer = { ...chat, id: 'secondary', group: 'Basic', legacy: false }
  const image = { id: 'studio', api: 'image-generation', model: 'image-wire', group: 'Basic', name: 'Cloud image', supportsEdits: true }
  let catalog = { catalogVersion: 2, revision: 1, models: [chat, peer], imageModels: [image] }
  const f = fixture(t, { models: () => catalog })
  await f.start()
  const read = () => f.post('momo-account-model-selection')
  const save = async (id, protocol, preferences, meta) => {
    const { revision, preferenceScope } = (await read()).value
    return f.post(editCloudModel, { id, api: protocol, preferences, revision, preferenceScope }, meta)
  }
  const editing = { displayName: 'My model', contextWindow: 24000, maxTokens: 12000, effort: 'high', imageInput: false, visible: false }
  const { revision, preferenceScope } = (await read()).value
  const response = await save('primary', api, editing)
  assert.equal(response.ok, true, response.error?.message)
  assert.deepEqual(response.value.models[0], { ...chat, preferences: editing })
  assert.equal(response.value.models[1].preferences, undefined)
  assert.deepEqual(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), editing)
  assert.equal(f.rt.momoModelPreferences('momo-cloud/momo-catalog-secondary'), undefined)
  assert.deepEqual(f.rt.momoModelPreferences('momo-cloud/wire-name'), editing)
  assert.deepEqual(f.routes['momo-cloud'].models.map(({ id, name, contextWindow, maxTokens, input }) => [id, name, contextWindow, maxTokens, input]), [
    ['momo-catalog-primary', 'Cloud name', 24000, 12000, ['text']],
    ['momo-catalog-secondary', 'Cloud name', 100000, 16000, ['text', 'image']],
    ['wire-name', 'Cloud name', 24000, 12000, ['text']],
  ])
  assert.doesNotThrow(() => dshPiAi.Config({ providers: structuredClone(f.routes) }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(LlmRuntime)
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const llm = ctx.get('llm')
  const provider = 'momo-cloud', model = 'momo-catalog-primary'
  const info = await llm.resolveModelInfo(provider, model)
  assert.equal(info.context.contextWindow, 24000)
  assert.equal(info.defaultMaxTokens, 12000)
  assert.deepEqual(info.inputModalities, ['text'])
  assert.deepEqual(info.reasoning.efforts.map(level => level.id), ['low', 'high'])
  assert.equal((await llm.resolveCallConfig({ provider, model })).maxTokens, 12000)
  for (const preferences of [{ input: ['image'] }, { contextWindow: 110000 }, { maxTokens: 17000 }, { effort: 'ultra' }, { maxTokens: 9000, contextWindow: 8000 }]) {
    assert.equal((await save('primary', api, preferences)).ok, false)
  }
  assert.equal((await save('primary', api, {}, { localUI: true, remote: true })).ok, false)
  assert.equal((await save('wire-name', api, {})).ok, false)
  assert.equal((await save('primary', 'openai-responses', {})).ok, false)
  assert.equal((await save('studio', 'image-generation', { imageInput: false })).ok, false)
  const withImage = await save('studio', 'image-generation', { displayName: 'My images', visible: false })
  assert.deepEqual(withImage.value.imageModels, [{ ...image, preferences: { displayName: 'My images', visible: false } }])
  assert.deepEqual(f.rt.momoImagePreferences('studio'), { displayName: 'My images', visible: false })
  assert.equal(f.rt.momoImagePreferences('image-wire'), undefined)
  catalog = { ...catalog, revision: 2, models: [{ ...chat, contextWindow: 10000, maxTokens: 8000, reasoningEfforts: { low: 'low', high: 'ultra' } }, peer], imageModels: [] }
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.equal((await f.post(editCloudModel, { id: 'primary', api, preferences: {}, revision, preferenceScope })).error?.code, 'bot/refused')
  const { effort: _effort, ...remaining } = editing
  assert.deepEqual(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), { ...remaining, contextWindow: 10000, maxTokens: 8000 })
  assert.equal(f.rt.momoImagePreferences('studio'), undefined)
  assert.equal((await save('primary', api, null)).ok, true)
  assert.equal(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), undefined)
  assert.deepEqual(f.routes['momo-cloud'].models[0].input, ['text', 'image'])
  assert.equal((await save('primary', api, { contextWindow: 4000 })).ok, true)
  assert.equal(f.routes['momo-cloud'].models[0].maxTokens, 4000)
  catalog = { ...catalog, revision: 3, models: [peer] }
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.equal(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), undefined)
  assert.equal((await save('primary', api, {})).ok, false)
})

test('legacy cloud budgets are local to the original account, exact protocol, and survive a restart', async t => {
  const models = [{ id: 'shared', api: 'openai-completions' }, { id: 'shared', api: 'openai-responses' }]
  const f = fixture(t, { models })
  await f.start()
  const { preferenceScope } = (await f.post('momo-account-model-selection')).value
  const payload = { id: 'shared', api: 'openai-completions', preferences: { contextWindow: 12000, maxTokens: 2048 }, preferenceScope }
  assert.equal((await f.post(editCloudModel, payload)).ok, true)
  assert.deepEqual(f.routes['momo-cloud'].models[0], { id: 'shared', contextWindow: 12000, maxTokens: 2048 })
  assert.deepEqual(f.routes['momo-cloud-responses'].models[0], { id: 'shared' })
  assert.equal((await f.post(editCloudModel, { ...payload, preferences: { imageInput: true } })).ok, false)
  const save = f.rt.save
  f.rt.save = async () => { throw new Error('storage unavailable') }
  assert.equal((await f.post(editCloudModel, { ...payload, preferences: null })).ok, false)
  f.rt.save = save
  assert.deepEqual(f.rt.momoModelPreferences('momo-cloud/shared'), payload.preferences)
  assert.deepEqual(f.routes['momo-cloud'].models[0], { id: 'shared', contextWindow: 12000, maxTokens: 2048 })
  const savedPreferences = f.rt.state.momoAccountModelPreferences
  assert.equal((await f.post('momo-account-sign-out')).ok, true)
  f.switchAccount(13)
  assert.equal((await f.post('momo-account-sign-in')).ok, true)
  assert.equal((await f.post(editCloudModel, payload)).ok, false, 'opening a form on one account cannot write settings to another')
  assert.deepEqual(f.routes['momo-cloud'].models[0], { id: 'shared' })
  const newScope = (await f.post('momo-account-model-selection')).value.preferenceScope
  assert.equal((await f.post(editCloudModel, { ...payload, preferenceScope: newScope, preferences: { contextWindow: 12000 } })).ok, true)
  assert.deepEqual(f.routes['momo-cloud'].models[0], { id: 'shared', contextWindow: 12000 }, 'a context budget alone never raises an unknown cloud output allowance')
  for (const accountId of [12, 13]) {
    const reopened = fixture(t, { models, savedPreferences, accountId })
    await reopened.start()
    assert.equal(reopened.routes['momo-cloud'].models[0].maxTokens, accountId === 12 ? 2048 : undefined)
    assert.equal((await reopened.post(editCloudModel, { ...payload, preferences: {} })).ok, false)
  }
})

test('local polling updates a ready cloud catalog on schedule without rewriting unchanged routes', async t => {
  let clock = 0
  let models = [{ id: 'alpha', api: 'openai-completions' }, { id: 'beta', api: 'openai-completions' }]
  const f = fixture(t, { now: () => clock, models: () => models })
  const calls = () => f.calls.filter(call => call.method === 'momo-account:models').length
  await f.start()
  const initialWrites = f.routeWrites()
  clock = 59_999
  await f.post('state')
  assert.equal(calls(), 1)

  clock = 60_000
  models = [...models].reverse()
  await f.post('state', {}, { remote: true })
  assert.equal(calls(), 1)
  await Promise.all([f.post('state'), f.post('state')])
  await f.post('momo-account-models')
  assert.equal(calls(), 2)
  assert.deepEqual(f.routeWrites(), initialWrites)

  clock += 60_000
  models = [{ id: 'beta', api: 'openai-completions' }]
  await f.post('state')
  assert.deepEqual((await f.post('momo-account-models')).value, models)
  assert.deepEqual(f.routes['momo-cloud'].models, [{ id: 'beta' }])
  assert.equal(f.routeWrites().keys, initialWrites.keys)
})

test('a transient cloud refresh keeps verified models and preferences until the scheduled retry succeeds', async t => {
  let clock = 0, attempts = 0
  const chat = { id: 'primary', model: 'chat', api: 'openai-completions' }
  const f = fixture(t, { now: () => clock, models: () => {
    attempts++
    if (attempts === 1) return { catalogVersion: 2, revision: 1, models: [chat] }
    if (attempts === 2) throw Object.assign(new Error('private upstream text'), { code: 'bot/refused', details: { momoAccountCode: 'network-error' } })
    return { catalogVersion: 2, revision: 2, models: [] }
  } })
  const warnings = [], logs = []
  f.rt.warn = (...args) => warnings.push(args)
  f.rt.ctx.logger.info = (...args) => logs.push(args)
  await f.start()
  const { preferenceScope } = (await f.post('momo-account-model-selection')).value
  const preferences = { displayName: 'My model' }
  assert.equal((await f.post(editCloudModel, { ...chat, preferenceScope, preferences })).ok, true)
  const before = f.routeWrites()
  clock = 60_000
  await Promise.all([f.post('state'), f.post('state')])
  assert.deepEqual((await f.post('momo-account-models')).value, [chat])
  assert.deepEqual(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), preferences)
  assert.deepEqual(f.routeWrites(), before)
  assert.deepEqual(warnings, [])
  assert.match(JSON.stringify(logs), /network-error/)
  assert.doesNotMatch(JSON.stringify(logs), /private/)
  clock += 14_999
  await f.post('state')
  assert.equal(attempts, 2)
  clock++
  await f.post('state')
  assert.deepEqual((await f.post('momo-account-models')).value, [])
  assert.equal(attempts, 3)
  assert.equal(f.rt.momoModelPreferences('momo-cloud/momo-catalog-primary'), undefined)
})

test('cloud refresh reports persistent failures and never shares cached models across accounts', async t => {
  let clock = 0, failure
  const f = fixture(t, { now: () => clock, models: () => {
    if (failure) throw Object.assign(new Error('private upstream text'), { code: 'bot/refused', details: { momoAccountCode: failure } })
    return [{ id: 'original', api: 'openai-completions' }]
  } })
  const warnings = []
  f.rt.warn = (...args) => warnings.push(args)
  await f.start()
  failure = 'service-unavailable'
  clock += 60_000
  await f.post('state')
  await f.post('momo-account-models')
  clock += 15_000
  await f.post('state')
  assert.equal((await f.post('momo-account-models')).value[0].id, 'original')
  assert.match(JSON.stringify(warnings), /service-unavailable/)
  assert.doesNotMatch(JSON.stringify(warnings), /private/)
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  f.switchAccount(17)
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  assert.equal((await f.post('momo-account-models')).ok, false)
  assert.equal(f.rt.momoAccountConnection().hasModels, false)
})

const highEffort = { efforts: [{ id: 'high', name: 'High' }] }
for (const [change, before, after] of [['added', undefined, highEffort], ['withdrawn', highEffort, undefined]]) {
  test(`a late thinking-level lookup cannot undo ${change} cloud capabilities`, async t => {
    const ref = 'momo-cloud-responses/example-model'
    const { rt } = fixture(t, { app: false })
    installModels(rt)
    const old = Promise.withResolvers()
    let initial = true
    rt.ctx.llm.resolveModelInfo = async () => {
      if (!initial) return { reasoning: after }
      initial = false
      return old.promise
    }

    const pending = rt.reasoningOf(ref)
    rt.dropCatalog()
    assert.deepEqual(await rt.reasoningOf(ref), after)
    old.resolve({ reasoning: before })
    const late = await pending

    assert.deepEqual(await rt.reasoningOf(ref), after, 'the late lookup cannot overwrite the new cached levels')
    assert.deepEqual(late, after, 'the original caller also receives the current levels')
  })
}

test('a catalog read in flight cannot publish the old cloud capability key after refresh', async t => {
  const provider = 'momo-cloud-responses'
  const id = 'example-model'
  const ref = `${provider}/${id}`
  const { rt } = fixture(t, { app: false })
  rt.ctx.llm.listProviders = () => [{ id: provider }]
  rt.ctx.llm.listModels = async () => [{ id }]
  installModels(rt)
  rt.state.bots.b1 = { id: 'b1', model: ref }
  rt.isMoMoProvider = candidate => candidate === provider
  let key = 'before'
  rt.momoCloudReasoningKey = () => key
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  rt.ctx.llm.resolveModelInfo = async () => {
    if (key === 'after') return {}
    started.resolve()
    return finish.promise
  }

  const pending = rt.catalog({ fresh: true })
  await Promise.race([started.promise, pending.then(() => assert.fail('The catalog must read the selected model’s reasoning capabilities'))])
  key = 'after'
  rt.dropCatalog()
  const current = await rt.catalog({ fresh: true })
  assert.equal(current[0].reasoningKey, 'after')
  assert.equal(current[0].reasoning, undefined)
  finish.resolve({ reasoning: highEffort })
  const late = await pending

  assert.deepEqual(rt.cachedCatalog(), current, 'later callers must receive the refreshed catalog')
  assert.deepEqual(late, current, 'the original catalog read also receives the refreshed entries')
})

test('refresh publishes effort changes for an Agent-only cloud route without moving a Bot', async t => {
  const id = 'future-test-model-v27'
  const provider = 'momo-cloud-responses'
  const ref = `${provider}/${id}`
  const chatRef = `momo-cloud/${id}`
  const { requests, baseURL } = await wireFixture(t, ({ path }, res) => {
    if (path === '/v1/responses') writeResponses(res)
    else res.writeHead(404).end()
  })
  let reasoningEfforts
  const f = fixture(t, {
    route: { baseURL, secret: 'mock-momo-relay-secret' },
    initialRoutes: { own: { api: 'openai-completions', baseURL, models: [{ id: 'own-model' }] } },
    models: () => [
      { id, api: 'openai-completions' },
      { id, api: 'openai-responses', ...(reasoningEfforts ? { reasoningEfforts } : {}) },
    ],
  })
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const settings = f.rt.ctx.get('settings')
  ctx.plugin(LlmRuntime)
  ctx.provide('settings', { configure: () => () => {} })
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  const piAi = ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const mutate = settings.mutate
  t.mock.method(settings, 'mutate', async (...args) => {
    await mutate(...args)
    await piAi.update({ providers: structuredClone(f.routes) })
  })
  for (const method of ['listProviders', 'listModels', 'resolveModelInfo']) f.rt.ctx.llm[method] = (...args) => ctx.llm[method](...args)
  f.rt.chatOf = id => id
  f.rt.archivesView = () => []
  f.rt.capabilityLibraryView = () => []
  Object.assign(f.rt.state, { revision: 1, mainBotIds: ['writer'], agents: {} })
  f.rt.state.bots.writer = { id: 'writer', model: chatRef }
  installModels(f.rt)
  await f.start()

  const read = async (name, body) => {
    const reply = await f.post(name, body)
    assert.equal(reply.ok, true, reply.error?.message)
    return reply.value
  }
  const reasoning = async modelRef => (await read('efforts', { ref: modelRef })).efforts
  const efforts = async modelRef => (await reasoning(modelRef)).map(effort => effort.id)
  const modelsKey = async () => (await read('state')).modelsKey
  const initial = await read('state')
  const initialKey = initial.modelsKey
  const initialKeys = f.routeWrites().keys
  const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
  const send = async (storedEffort, wireEffort) => {
    const reasoningEffort = await f.rt.resolveEffort(ref, storedEffort)
    const reply = new BlockAssembler()
    const count = requests.length
    for await (const chunk of ctx.llm.stream({ provider, model: id, messages, tools: [], maxTokens: 8192, ...(reasoningEffort ? { reasoningEffort } : {}), signal: AbortSignal.timeout(5000) })) reply.push(chunk)
    assert.equal(reply.finish?.kind, 'stop')
    assert.equal(requests.length, count + 1)
    assert.equal(requests.at(-1).body.reasoning?.effort, wireEffort)
    if (wireEffort === undefined) assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false)
  }
  assert.deepEqual(await efforts(ref), [])
  assert.deepEqual(await efforts(chatRef), [])

  reasoningEfforts = { medium: 'medium', xhigh: 'xhigh', max: 'max' }
  await read('momo-account-refresh')
  assert.deepEqual(await efforts(ref), ['medium', 'xhigh', 'max'], 'refresh must discard the cached absence of levels')
  assert.deepEqual(await efforts(chatRef), [], 'same-name Chat route must not inherit Responses capabilities')
  const maxKey = await modelsKey()
  assert.notEqual(maxKey, initialKey, 'the model list must flag a capability change even without a Bot using this route')
  const refreshed = await read('state', { since: initial.revision, models: initialKey, live: initial.liveKey })
  assert.equal(refreshed.modelsKey, maxKey, 'an ordinary state poll publishes the Agent-only change')
  assert.ok(refreshed.models.find(entry => entry.ref === ref)?.reasoningKey)
  const savedTopSlot = await f.rt.resolveEffort(ref, 'max')
  await send('xhigh', 'xhigh')
  await send(savedTopSlot, 'max')

  reasoningEfforts = { medium: 'medium', xhigh: 'xhigh', ultra: 'ultra' }
  await read('momo-account-refresh')
  assert.notEqual(await modelsKey(), maxKey, 'the wire value of a retained slot is also part of the catalog identity')
  assert.equal((await reasoning(ref)).find(effort => effort.id === savedTopSlot)?.name, 'Ultra')
  assert.equal(await f.rt.resolveEffort(ref, savedTopSlot), savedTopSlot)
  await send(savedTopSlot, 'ultra')

  reasoningEfforts = { medium: 'medium', xhigh: 'xhigh', max: 'max' }
  await read('momo-account-refresh')
  assert.equal(await modelsKey(), maxKey)
  assert.equal((await reasoning(ref)).find(effort => effort.id === savedTopSlot)?.name, 'Max')
  assert.equal(await f.rt.resolveEffort(ref, savedTopSlot), savedTopSlot)
  await send(savedTopSlot, 'max')

  reasoningEfforts = undefined
  await read('momo-account-refresh')
  assert.deepEqual(await efforts(ref), [], 'refresh must also discard revoked levels')
  await assert.rejects(() => f.rt.resolveEffort(ref, 'xhigh'), /has no thinking levels/)
  await send(undefined, undefined)
  assert.equal(await modelsKey(), initialKey)
  assert.equal(f.rt.state.bots.writer.model, chatRef)
  assert.equal(f.routeWrites().keys, initialKeys)
})

async function mountAccountTestSessions(t, ctx, rt) {
  const root = mkdtempSync(join(tmpdir(), 'momo-account-sessions-'))
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
  // This fixture mounts the account and channel without the Bot task host.
  rt.confirmSessionFlushed = async (sessionId, requestId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined || await ctx.sessions.flush(agent.session) !== true) return false
    const matches = message => message.source?.rpcId === requestId
    return agent.inbox.nextTurn.some(matches)
      || (await agent.session.readEvents()).some(event => event.type === 'user/message' && matches(event.data))
  }
}

const cloudProtocols = [
  { provider: 'momo-cloud', api: 'openai-completions', path: '/v1/chat/completions' },
  { provider: 'momo-cloud-responses', api: 'openai-responses', path: '/v1/responses' },
  { provider: 'momo-cloud-anthropic', api: 'anthropic-messages', path: '/v1/messages' },
]

function writeCloudReply(res, { api }, model, text = '') {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (api === 'openai-responses') {
    const output = text ? [{ type: 'message', id: 'msg_retry', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }] : []
    if (text) {
      const item = output[0], part = item.content[0]
      res.write(sseData({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } }))
      res.write(sseData({ type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: '' } }))
      res.write(sseData({ type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: text }))
      res.write(sseData({ type: 'response.output_item.done', output_index: 0, item }))
    }
    res.end(sseData({ type: 'response.completed', response: { id: 'resp_retry', object: 'response', model, status: 'completed', output, usage: { input_tokens: 1, output_tokens: text ? 1 : 0, total_tokens: text ? 2 : 1 } } }))
  } else if (api === 'anthropic-messages') {
    const events = [{ type: 'message_start', message: { id: 'msg_retry', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }]
    if (text) events.push(
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
    )
    events.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: text ? 1 : 0 } }, { type: 'message_stop' })
    res.end(events.map(event => `event: ${event.type}\n${sseData(event)}`).join(''))
  } else {
    const frame = { id: 'chat_retry', object: 'chat.completion.chunk', model, created: 1 }
    res.end((text ? sseData({ ...frame, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) : '') +
      sseData({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  }
}

function writeCloudTool(res, model) {
  const frame = { id: 'chat_tool', object: 'chat.completion.chunk', model, created: 1 }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(sseData({ ...frame, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_image_ready', type: 'function', function: { name: 'save_image_result', arguments: '{}' } }] }, finish_reason: null }] }) +
    sseData({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
}

async function cloudRetryFixture(t, protocol, respond, preferences) {
  const model = 'synthetic-cloud-retry-model'
  const wire = await wireFixture(t, respond)
  const f = fixture(t, { route: { baseURL: wire.baseURL, secret: 'mock-momo-route-credential-1' }, models: [{ id: model, api: protocol.api,
    ...(preferences ? { maxTokens: 10000, contextWindow: 32000 } : {}),
  }] })
  await f.start()
  if (preferences) {
    const { preferenceScope } = (await f.post('momo-account-model-selection')).value
    const saved = await f.post(editCloudModel, { id: model, api: protocol.api, preferences, preferenceScope })
    assert.equal(saved.ok, true, saved.error?.message)
  }
  const ctx = new Context()
  await mountAccountTestSessions(t, ctx, f.rt)
  ctx.provide('settings', { configure: () => () => {} })
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  await ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) }).await()
  await ctx.plugin(llmRetry).await()
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId(`cloud-retry-${protocol.api}`), { provider: protocol.provider, model })
  const events = () => agent.session.snapshotEvents()
  const end = () => events().findLast(event => event.type === 'turn/end')?.data.reason
  const send = async () => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Complete the mock task' }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  return { ...wire, f, ctx, agent, model, events, end, send }
}

test('each managed protocol sends the local output budget on a normal pinned Harness turn', { timeout: 10_000 }, async t => {
  for (const protocol of cloudProtocols) await t.test(protocol.api, async t => {
    const maxTokens = 6144
    const run = await cloudRetryFixture(t, protocol, ({ body }, res) => writeCloudReply(res, protocol, body.model, 'Budget applied'), { maxTokens })
    await run.send()
    assert.equal(run.end()?.kind, 'completed', JSON.stringify(run.end()))
    assert.equal(run.requests.length, 1)
    const [request] = run.requests
    assert.equal(request.path, protocol.path)
    assert.equal(request.body[protocol.api === 'openai-responses' ? 'max_output_tokens' : 'max_tokens'], maxTokens)
  })
})

for (const protocol of cloudProtocols) {
  test(`managed ${protocol.api} recovers one completed empty response in the real Harness loop`, { timeout: 10_000 }, async t => {
    let attempt = 0
    const run = await cloudRetryFixture(t, protocol, ({ body }, res) => writeCloudReply(res, protocol, body.model, ++attempt === 1 ? '' : 'Recovered cloud answer'))
    await run.send()
    assert.equal(run.end()?.kind, 'completed', JSON.stringify(run.end()))
    assert.equal(run.requests.length, 2)
    assert.deepEqual(run.requests.map(request => request.path), [protocol.path, protocol.path])
    assert.deepEqual(run.requests[0].body, run.requests[1].body, 'recovery keeps the failed model step and its durable history')
    const retries = run.events().filter(event => event.type === 'llm/retry')
    assert.equal(retries.length, 1)
    assert.equal(retries[0].data.failure.code, 'EMPTY_RESPONSE')
    const replies = run.events().filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content)
    assert.ok(replies.some(block => block.type === 'text' && block.text === 'Recovered cloud answer'))
  })

  test(`managed ${protocol.api} exposes a persistent empty response after its bounded recovery`, { timeout: 10_000 }, async t => {
    const run = await cloudRetryFixture(t, protocol, ({ body }, res) => writeCloudReply(res, protocol, body.model))
    await run.send()
    assert.equal(run.end()?.kind, 'error')
    assert.equal(run.requests.length, 2)
    assert.equal(run.events().filter(event => event.type === 'llm/retry').length, 1)
    assert.equal(run.end().error.code, 'EMPTY_RESPONSE')
  })

  test(`managed ${protocol.api} keeps a normal nonempty answer single-attempt`, { timeout: 10_000 }, async t => {
    const run = await cloudRetryFixture(t, protocol, ({ body }, res) => writeCloudReply(res, protocol, body.model, 'Ordinary cloud answer'))
    await run.send()
    assert.equal(run.end()?.kind, 'completed', JSON.stringify(run.end()))
    assert.equal(run.requests.length, 1)
    assert.equal(run.events().filter(event => event.type === 'llm/retry').length, 0)
  })
}

test('cloud empty-response recovery retains a committed image tool result without executing it again', { timeout: 10_000 }, async t => {
  const protocol = cloudProtocols[0]
  let attempt = 0, saved = 0
  const run = await cloudRetryFixture(t, protocol, ({ body }, res) => {
    attempt++
    if (attempt === 1) writeCloudTool(res, body.model)
    else writeCloudReply(res, protocol, body.model, attempt === 2 ? '' : 'The image is ready')
  })
  run.ctx.tools.register(defineTool({
    name: 'save_image_result', description: 'Save the controlled image result', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => { saved++; return 'generated-image-ready' },
  }))
  await run.send()
  assert.equal(run.end()?.kind, 'completed', JSON.stringify(run.end()))
  assert.equal(run.requests.length, 3)
  assert.equal(saved, 1)
  assert.equal(run.events().filter(event => event.type === 'tool/result').length, 1)
  assert.equal(run.requests[1].body.messages.find(message => message.role === 'tool')?.content, 'generated-image-ready')
  assert.deepEqual(run.requests[2].body.messages, run.requests[1].body.messages)
})

test('cloud empty-response recovery gives each failed model step one bounded recovery', { timeout: 10_000 }, async t => {
  const protocol = cloudProtocols[0]
  let attempt = 0
  const run = await cloudRetryFixture(t, protocol, ({ body }, res) => {
    attempt++
    if (attempt === 2) writeCloudTool(res, body.model)
    else writeCloudReply(res, protocol, body.model, attempt > 3 ? 'Must not be reached' : '')
  })
  run.ctx.tools.register(defineTool({
    name: 'save_image_result', description: 'Save the controlled image result', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'generated-image-ready',
  }))
  await run.send()
  assert.equal(run.end()?.kind, 'completed', JSON.stringify(run.end()))
  assert.equal(run.requests.length, 4)
  assert.equal(run.events().filter(event => event.type === 'llm/retry').length, 2)
  assert.equal(run.events().filter(event => event.type === 'tool/result').length, 1)
})

test('cancelling cloud empty-response backoff does not send another model request', { timeout: 10_000 }, async t => {
  const protocol = cloudProtocols[0]
  const run = await cloudRetryFixture(t, protocol, ({ body }, res) => writeCloudReply(res, protocol, body.model))
  const scheduled = Promise.withResolvers()
  run.ctx.on('session/event', (_session, event) => { if (event.type === 'llm/retry') scheduled.resolve() })
  run.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Cancel during mock recovery' }], source: { kind: 'user' } }))
  await scheduled.promise
  run.agent.cancel({ kind: 'user' })
  await run.agent.whenIdle()
  assert.equal(run.requests.length, 1)
  assert.equal(run.events().filter(event => event.type === 'llm/retry-started').length, 0)
  assert.equal(run.end()?.kind, 'aborted')
})

for (const [name, status, code] of [['authentication', 401, 'invalid_api_key'], ['quota', 402, 'insufficient_quota'], ['server', 500, 'server_error'], ['transport', null, null]]) {
  test(`managed cloud does not add recovery for a ${name} failure`, { timeout: 10_000 }, async t => {
    const run = await cloudRetryFixture(t, cloudProtocols[0], (_request, res) => {
      if (status === null) { res.destroy(); return }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: code, code, message: `Synthetic ${name} failure` } }))
    })
    await run.send()
    assert.equal(run.end()?.kind, 'error')
    assert.equal(run.requests.length, 1)
    assert.equal(run.events().filter(event => event.type === 'llm/retry').length, 0)
  })
}

test('an owned cloud connection with the old retry policy upgrades without losing its ownership', async t => {
  const old = fixture(t, { models: cloudProtocols.map(({ api }) => ({ id: 'migration-model', api })) })
  await old.start()
  for (const { provider } of cloudProtocols) old.routes[provider].retryPolicy = { mode: 'normal', maxRetries: 0 }
  const reopened = fixture(t, {
    models: cloudProtocols.map(({ api }) => ({ id: 'migration-model', api })),
    initialRoutes: old.routes, initialKeys: old.keys, savedRoutes: old.rt.state.momoAccountRoutes,
  })
  await reopened.start()
  for (const { provider } of cloudProtocols) {
    assert.equal(reopened.rt.isMoMoProvider(provider), true)
    assert.deepEqual(reopened.routes[provider].retryPolicy, { mode: 'normal', maxRetries: 1, retryableCodes: ['EMPTY_RESPONSE'] })
  }
  const writes = reopened.routeWrites()
  assert.equal((await reopened.post('momo-account-refresh')).ok, true)
  assert.deepEqual(reopened.routeWrites(), writes, 'an unchanged refresh preserves the migrated connection')
})

test('sending to an open Agent after catalog refresh clears only its withdrawn MoMo effort', { timeout: 10_000 }, async t => {
  const id = 'future-test-model-v27'
  const provider = 'momo-cloud-responses'
  let reasoningEfforts = { medium: 'medium', high: 'high', max: 'max' }
  let pauseResponse
  const { requests, baseURL } = await wireFixture(t, (_request, res) => {
    const paused = pauseResponse
    pauseResponse = undefined
    if (paused) paused.resolve(() => writeResponses(res))
    else writeResponses(res)
  })
  const f = fixture(t, {
    route: { baseURL, secret: 'mock-momo-relay-secret' },
    initialRoutes: { own: { api: 'openai-responses', baseURL, apiKeyEnv: 'OWN_KEY', models: [{ id, reasoningEfforts: { high: 'high' } }] } },
    initialKeys: { OWN_KEY: 'synthetic-custom-key' },
    models: () => [{ id, api: 'openai-responses', reasoningEfforts }],
  })
  const ctx = new Context()
  await mountAccountTestSessions(t, ctx, f.rt)
  const settings = f.rt.ctx.get('settings')
  ctx.provide('settings', { configure: () => () => {} })
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  const piAi = ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const mutate = settings.mutate
  t.mock.method(settings, 'mutate', async (...args) => {
    await mutate(...args)
    await piAi.update({ providers: structuredClone(f.routes) })
  })
  let coldSessionId
  Object.assign(f.rt.ctx, {
    on: (...args) => ctx.on(...args),
    agents: { list: () => ctx.agents.list().filter(agent => agent.id !== coldSessionId) },
    sessionController: {
      prompt: async ({ sessionId, requestId, content }) => {
        ctx.agents.get(sessionId).followup(createUserMessage({ content, source: { kind: 'user', rpcId: requestId } }))
      },
      selectModel: () => assert.fail('Automatic recovery must not save a global default'),
    },
  })
  Object.assign(f.rt, {
    agentOf: sessionId => ctx.agents.get(sessionId),
    pastOwners: new Map(), chatOwners: new Map(), groupOwners: new Map(),
    botOf: () => undefined, roomOf: () => undefined, ensureCapabilities: async () => {},
  })
  await f.start()
  const loop = await mountAgentLoopTestHarness(ctx)
  const open = async (name, route, effort) => {
    const agent = await loop.create(SessionId(name), { provider: route, model: id })
    agent.model.select({ provider: route, model: id, reasoningEffort: effort })
    return agent
  }
  const high = await open('cloud-high', provider, 'high')
  const max = await open('cloud-max', provider, 'max')
  const cold = await open('cloud-cold', provider, 'max')
  const queued = await open('cloud-queued', provider, 'max')
  coldSessionId = cold.id
  const own = await open('custom-high', 'own', 'high')
  const send = async (agent, expected) => {
    const before = requests.length
    const reply = await f.post('send', { sessionId: agent.id, text: `Message ${before + 1}` })
    assert.equal(reply.ok, true, reply.error?.message)
    await agent.whenIdle()
    const turn = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data
    assert.equal(turn?.reason?.kind, 'completed', turn?.reason?.error?.message)
    assert.equal(requests.length, before + 1)
    assert.equal(requests.at(-1).path, '/v1/responses')
    const { body } = requests.at(-1)
    assert.equal(body.model, id)
    assert.equal(body.reasoning?.effort, expected)
    assert.equal(Object.hasOwn(body, 'reasoning'), expected !== undefined)
  }
  const refresh = async efforts => {
    reasoningEfforts = efforts
    assert.equal((await f.post('momo-account-refresh')).ok, true)
    const model = await ctx.llm.resolveModelInfo(provider, id)
    assert.deepEqual(model.reasoning?.efforts.map(effort => effort.id) ?? [], Object.keys(efforts ?? {}))
  }
  await send(high, 'high')
  await send(max, 'max')

  const pause = Promise.withResolvers()
  pauseResponse = pause
  const before = requests.length
  assert.equal((await f.post('send', { sessionId: queued.id, text: 'Active message' })).ok, true)
  const finish = await pause.promise
  try {
    assert.equal(requests[before].body.reasoning?.effort, 'max')
    assert.equal((await f.post('send', { sessionId: queued.id, text: 'Queued message' })).ok, true)
    assert.equal(queued.inbox.nextTurn.length, 1)
    await refresh({ medium: 'medium', high: 'high' })
    assert.equal(requests.length, before + 1)
  } finally { finish() }
  await queued.whenIdle()
  assert.deepEqual(queued.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['completed', 'completed'])
  assert.equal(requests.length, before + 2)
  assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false)
  await send(high, 'high')
  await send(max, undefined)
  assert.deepEqual(max.model.current(), { provider, model: id })

  await refresh(undefined)
  const writes = f.routeWrites()
  await send(high, undefined)
  assert.deepEqual(high.model.current(), { provider, model: id })
  assert.equal(cold.model.current().reasoningEffort, 'max', 'the catalog update does not load an inactive session')
  coldSessionId = undefined
  await send(cold, undefined)
  assert.deepEqual(cold.model.current(), { provider, model: id })
  await send(own, 'high')
  assert.deepEqual(own.model.current(), { provider: 'own', model: id, reasoningEffort: 'high' })
  assert.deepEqual(f.routeWrites(), writes)

  await refresh({ max: 'max' })
  max.model.select({ provider, model: id, reasoningEffort: 'max' })
  await refresh({ max: 'ultra' })
  assert.deepEqual(max.model.current(), { provider, model: id }, 'an existing Max selection must not turn into Ultra')
  await send(max, undefined)
})

test('Bot keeps a withdrawn cloud effort but clears it when its slot is repurposed', { timeout: 10_000 }, async t => {
  const id = 'future-bot-model-v23'
  const provider = 'momo-cloud-responses'
  const ref = `${provider}/${id}`
  let reasoningEfforts = { high: 'high', max: 'max' }
  let pauseResponse
  const { requests, baseURL } = await wireFixture(t, (_request, res) => {
    const paused = pauseResponse
    pauseResponse = undefined
    if (paused) paused.resolve(() => writeResponses(res))
    else writeResponses(res)
  })
  const f = fixture(t, {
    route: { baseURL, secret: 'mock-momo-relay-secret' },
    models: () => [{ id, api: 'openai-responses', reasoningEfforts }],
  })
  const ctx = new Context()
  await mountAccountTestSessions(t, ctx, f.rt)
  const settings = f.rt.ctx.get('settings')
  ctx.provide('settings', { configure: () => () => {} })
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  const piAi = ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const mutate = settings.mutate
  t.mock.method(settings, 'mutate', async (...args) => {
    await mutate(...args)
    await piAi.update({ providers: structuredClone(f.routes) })
  })
  const botOf = id => f.rt.state.bots[id]
  const selectionsViaController = []
  const savedEfforts = []
  const save = f.rt.save
  t.mock.method(f.rt, 'save', async options => {
    await save(options)
    savedEfforts.push(botOf('writer')?.effort)
  })
  Object.assign(f.rt.ctx, {
    on: (...args) => ctx.on(...args),
    agents: ctx.agents, sessionTitle: { rename: async () => {} },
    sessionController: {
      prompt: async ({ sessionId, requestId, content }) => {
        ctx.agents.get(sessionId).followup(createUserMessage({ content, source: { kind: 'user', rpcId: requestId } }))
      },
      selectModel: async ({ sessionId, ...selection }) => {
        selectionsViaController.push([sessionId, selection])
        ctx.agents.get(sessionId).model.select(selection)
        return { selected: selection }
      },
    },
  })
  for (const method of ['listProviders', 'listModels', 'resolveModelInfo']) f.rt.ctx.llm[method] = (...args) => ctx.llm[method](...args)
  Object.assign(f.rt, {
    pastOwners: new Map(), chatOwners: new Map(), groupOwners: new Map(), groupSessionsOf: () => [],
    isBotSession: id => f.rt.chatOwners.has(id),
    botOf, chatOf: id => botOf(id)?.sessionId, roomOf: () => undefined, ensureCapabilities: async () => {},
  })
  installModels(f.rt)
  await f.start()
  const loop = await mountAgentLoopTestHarness(ctx)
  Object.assign(f.rt, {
    createSession: async () => (await loop.create(SessionId('bot-after-remap'), { provider, model: id })).id,
    indexSessions: () => {
      for (const entry of botOf('writer').conversations ?? []) f.rt.chatOwners.set(entry.sessionId, 'writer')
    },
    applyPermission: async () => {},
    resolveAgent: sessionId => ctx.agents.get(sessionId),
  })
  installConversations(f.rt)
  const open = async (botId, sessionId, effort) => {
    const model = { provider, model: id, reasoningEffort: effort }
    const agent = await loop.create(SessionId(sessionId), model)
    agent.model.select(model)
    const bot = f.rt.state.bots[botId] ??= { id: botId, model: ref, effort, appliedModel: ref, appliedEffort: effort }
    bot.sessionId = sessionId
    f.rt.chatOwners.set(sessionId, botId)
    return agent
  }
  const max = await open('writer', 'bot-max', 'max')
  const high = await open('editor', 'bot-high', 'high')
  const send = async (agent, text) => {
    const reply = await f.post('send', { sessionId: agent.id, text })
    assert.equal(reply.ok, true, reply.error?.message)
  }
  const ends = agent => agent.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason)
  const pause = Promise.withResolvers()
  pauseResponse = pause
  await send(max, 'Active before withdrawal')
  const finish = await pause.promise
  try {
    assert.equal(requests[0].body.reasoning?.effort, 'max')
    await send(max, 'Already queued before withdrawal')
    assert.equal(max.inbox.nextTurn.length, 1)
    assert.equal(requests.length, 1)
    reasoningEfforts = { high: 'high' }
    assert.equal((await f.post('momo-account-refresh')).ok, true)
    assert.deepEqual((await ctx.llm.resolveModelInfo(provider, id)).reasoning.efforts.map(effort => effort.id), ['high'])
    assert.deepEqual(max.model.current(), { provider, model: id })
    assert.deepEqual(selectionsViaController, [[max.id, { provider, model: id }]])
  } finally { finish() }
  await max.whenIdle()
  assert.deepEqual(ends(max), [{ kind: 'completed' }, { kind: 'completed' }])
  assert.equal(requests.length, 2)
  assert.equal(Object.hasOwn(requests[1].body, 'reasoning'), false)

  await send(max, 'Direct send after withdrawal')
  await max.whenIdle()
  assert.equal(ends(max).at(-1).kind, 'completed')
  assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false)
  assert.equal(botOf('writer').effort, 'max', 'the saved Bot preference remains intact')

  await send(high, 'Retain a supported effort')
  await high.whenIdle()
  assert.equal(ends(high).at(-1).kind, 'completed')
  assert.equal(requests.at(-1).body.reasoning?.effort, 'high')
  assert.equal(selectionsViaController.some(([sessionId]) => sessionId === high.id), false)
  const writes = selectionsViaController.length
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.equal(selectionsViaController.length, writes, 'unchanged catalog does not rewrite Sessions')

  f.rt.chatOwners.delete(max.id)
  const renewed = await open('writer', 'bot-max-renewed', 'max')
  await send(renewed, 'New Session with the old selected effort')
  await renewed.whenIdle()
  assert.equal(ends(renewed).at(-1).kind, 'completed')
  assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false)
  assert.deepEqual(renewed.model.current(), { provider, model: id })

  reasoningEfforts = { high: 'high', max: 'max' }
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.deepEqual(renewed.model.current(), { provider, model: id, reasoningEffort: 'max' })
  await send(renewed, 'Saved preference becomes available again')
  await renewed.whenIdle()
  assert.equal(ends(renewed).at(-1).kind, 'completed')
  assert.equal(requests.at(-1).body.reasoning?.effort, 'max')

  f.rt.state.bots.custom = { id: 'custom', model: 'own/own-model', effort: 'max' }
  const remapping = Promise.withResolvers()
  pauseResponse = remapping
  const beforeSave = savedEfforts.length
  const before = requests.length
  await send(renewed, 'Active before Max becomes Ultra')
  const complete = await remapping.promise
  try {
    assert.equal(requests[before].body.reasoning?.effort, 'max')
    await send(renewed, 'Queued before Max becomes Ultra')
    assert.equal(renewed.inbox.nextTurn.length, 1)
    reasoningEfforts = { high: 'high', ultra: 'ultra' }
    assert.equal((await f.post('momo-account-refresh')).ok, true)
    assert.equal(requests.length, before + 1)
  } finally { complete() }
  await renewed.whenIdle()
  assert.equal(ends(renewed).at(-1).kind, 'completed')
  assert.equal(requests.length, before + 2)
  assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false)

  assert.ok(savedEfforts.length > beforeSave, 'the reset must be saved even if no new conversation opens')
  const persistedEffortAfterRefresh = savedEfforts.at(-1)
  const opened = await f.post('bot-conversation-create', { botId: 'writer', title: 'After the catalog change' })
  assert.equal(opened.ok, true, opened.error?.message)
  const fresh = ctx.agents.get(opened.value.conversation.sessionId)
  await send(fresh, 'New conversation after Max is replaced')
  await fresh.whenIdle()
  assert.equal(ends(fresh).at(-1).kind, 'completed')
  assert.equal(requests.length, before + 3)
  assert.equal(requests.at(-1).body.model, id)
  assert.equal(Object.hasOwn(requests.at(-1).body, 'reasoning'), false, 'a new conversation must not inherit Ultra')
  assert.equal(botOf('writer').effort, undefined, 'the Bot preference must no longer select the repurposed slot')
  assert.equal(persistedEffortAfterRefresh, undefined)
  assert.equal(botOf('editor').effort, 'high')
  assert.equal(botOf('custom').effort, 'max')
})

test('MoMo startup installs managed protocol routes without guessing capabilities', async t => {
  const f = fixture(t, { models: [{ id: 'shared-model', api: 'openai-completions' }, { id: 'shared-model', api: 'openai-responses', reasoningEfforts: { low: 'low', high: 'high' } }, { id: 'other-model', api: 'anthropic-messages', input: ['text', 'image'] }] }); await f.start()
  assert.equal(f.routes['momo-cloud'].api, 'openai-completions'); assert.equal(f.routes['momo-cloud-responses'].api, 'openai-responses'); assert.equal(f.routes['momo-cloud-anthropic'].api, 'anthropic-messages'); assert.equal(f.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34567')
  assert.deepEqual(f.routes['momo-cloud-responses'].models[0].reasoningEfforts, { low: 'low', high: 'high' })
  assert.doesNotThrow(() => dshPiAi.Config({ providers: structuredClone(f.routes) }))
  assert.equal(f.routes['momo-cloud'].models[0].contextWindow, undefined)
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'fake-local-key'); assert.equal(f.routes.own.models[0].id, 'own-model')
  const providers = await f.rt.providersView(), managed = providers.providers.find(item => item.id === 'momo-cloud')
  assert.equal(managed.auth, 'momo-account'); assert.equal(managed.key.writable, false); assert.equal(managed.removable, false); assert.equal(managed.refreshable, false)
  assert.doesNotMatch(JSON.stringify(providers), /fake-local-key/)
  const detail = await f.rt.providerDetail('momo-cloud')
  assert.equal(detail.auth, 'momo-account'); assert.equal(detail.key, null); assert.equal(detail.writable, false); assert.equal(detail.models.listable, false)
})

test('the first desktop publication populates an initially empty catalog', async t => {
  let models = { catalogVersion: 2, revision: 0, models: [], imageModels: [] }
  const f = fixture(t, { models: () => models })
  await f.start()
  const first = await f.post('momo-account-model-selection')
  assert.ok(first.ok)
  assert.deepEqual(first.value.models, [])
  models = { ...models, revision: 1, models: [{ id: 'published', model: 'chat', api: 'openai-completions' }] }
  assert.ok((await f.post('momo-account-refresh')).ok)
  assert.equal(f.routes['momo-cloud'].models[0].id, 'momo-catalog-published')
})

test('published desktop catalog registers stable Harness aliases and applies the verified default only to new choices', async t => {
  const publish = { catalogVersion: 2, revision: 1, defaultModelId: 'balanced', defaultImageModelId: 'studio-image', models: [
    { id: 'premium', model: 'same-wire', name: 'Shared', group: 'Premium', api: 'openai-responses', reasoningEfforts: { high: 'high' }, input: ['text', 'image'], legacy: true },
    { id: 'balanced', model: 'same-wire', name: 'Shared', group: 'Basic', api: 'openai-responses', input: ['text'] },
  ] }
  let models = publish
  const f = fixture(t, { models: () => models, savedSelection: { identity: JSON.stringify(['https://models.example.test', '12']), modelIds: ['same-wire'] } })
  f.rt.ctx.llm.listProviders = () => Object.keys(f.routes).map(id => ({ id }))
  f.rt.ctx.llm.listModels = id => f.routes[id]?.models ?? []
  installModels(f.rt)
  await f.start()
  assert.deepEqual(f.routes['momo-cloud-responses']?.models.map(model => [model.id, model.input]), [
    ['momo-catalog-premium', ['text', 'image']], ['momo-catalog-balanced', ['text']], ['same-wire', ['text', 'image']],
  ])
  assert.doesNotThrow(() => dshPiAi.Config({ providers: structuredClone(f.routes) }))
  const choices = (await f.rt.catalog()).filter(model => model.source === 'momo-cloud')
  assert.deepEqual(choices.map(model => [model.cloudCatalogId, model.cloudGroup, Boolean(model.pickerHidden)]), [['premium', 'Premium', false], ['balanced', 'Basic', false], ['premium', 'Premium', true]])
  assert.equal(await f.rt.desiredModel({ model: 'momo-cloud-responses/same-wire' }), 'momo-cloud-responses/same-wire')
  assert.equal(await f.rt.newBotModel(), 'momo-cloud-responses/momo-catalog-balanced')
  assert.equal(await f.rt.newBotModel('momo-cloud-responses/same-wire'), 'momo-cloud-responses/momo-catalog-balanced')
  await assert.rejects(f.rt.resolveModel('same-wire'), /is not available/)
  await assert.rejects(f.rt.resolveModel('Shared'), error => /momo-catalog-premium, momo-cloud-responses\/momo-catalog-balanced/.test(error.message) && !error.message.includes('/same-wire'))
  assert.equal(f.rt.momoCloudImageDefault(), 'studio-image')
  const pinned = { model: 'momo-cloud-responses/momo-catalog-premium', appliedModel: 'own/own-model' }
  assert.equal(await f.rt.desiredModel(pinned), pinned.model)
  models = { catalogVersion: 2, revision: 2, models: [] }
  await f.post('momo-account-refresh')
  await assert.rejects(f.rt.desiredModel(pinned), { code: 'session/model-unavailable' })
  assert.equal(pinned.model, 'momo-cloud-responses/momo-catalog-premium')
  assert.equal(f.rt.momoCloudImageDefault(), undefined)
  await assert.rejects(f.rt.desiredModel({ model: 'momo-cloud-responses/same-wire', appliedModel: 'own/own-model' }), { code: 'session/model-unavailable' })
})

test('a saved cloud Bot waits for both the first catalog and its adapter without switching providers', async t => {
  const firstCatalog = Promise.withResolvers()
  const { rt, routes, start, post } = fixture(t, { models: () => firstCatalog.promise })
  await start()
  assert.equal(rt.momoAccountConnection().catalog, 'syncing')
  const bot = { id: 'chief', name: 'Chief', model: 'momo-cloud/momo-catalog-primary', appliedModel: 'own/own-model' }
  rt.state.bots.chief = bot
  rt.groupSessionsOf = () => []
  const warnings = [], selections = []
  rt.warn = (...args) => warnings.push(args)
  let registered = false
  rt.ctx.llm.listProviders = () => Object.keys(routes).filter(id => registered || id === 'own').map(id => ({ id }))
  rt.ctx.llm.listModels = id => routes[id].models
  rt.ctx.sessionController = { selectModel: async selection => { selections.push(selection) } }
  installModels(rt)
  await rt.syncModels()
  assert.deepEqual(warnings, [])
  assert.deepEqual(selections, [])
  assert.equal(await rt.desiredModel(bot), bot.model)

  firstCatalog.resolve({ catalogVersion: 2, revision: 1, models: [{ id: 'primary', model: 'chat', api: 'openai-completions' }] })
  assert.equal((await post('momo-account-models')).ok, true)
  await rt.catalog({ fresh: true })
  await rt.syncModels()
  assert.equal(await rt.desiredModel(bot), bot.model)
  assert.deepEqual(selections, [])

  registered = true
  await rt.catalog({ fresh: true })
  await rt.syncModels()
  assert.deepEqual(selections, [{ sessionId: 'chief', provider: 'momo-cloud', model: 'momo-catalog-primary' }])
  assert.equal(bot.appliedModel, bot.model)
  assert.deepEqual(warnings, [])
})

test('an interrupted cloud route rotation keeps its ownership and recovers on refresh and restart', async t => {
  const models = [{ id: 'chat', api: 'openai-completions' }, { id: 'claude', api: 'anthropic-messages' }]
  const route = { baseURL: 'http://127.0.0.1:34567/v1', secret: 'mock-momo-route-credential-2' }
  const f = fixture(t, { models, route })
  await f.start()
  route.baseURL = 'http://127.0.0.1:34568/v1'
  route.secret = 'mock-momo-route-credential-3'
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  let fail = true
  settings.mutate = async (ns, ops, revision) => {
    if (fail && ops.some(op => op.path[1] === 'momo-cloud-anthropic')) throw new Error('synthetic settings write failure')
    return mutate(ns, ops, revision)
  }
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  assert.equal(f.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34567')
  assert.equal(f.rt.isMoMoProvider('momo-cloud-anthropic'), true, 'a known incomplete rotation must not become a second custom cloud provider')
  const savedRoutes = structuredClone(f.rt.state.momoAccountRoutes)
  const initialRoutes = structuredClone(f.routes), initialKeys = { ...f.keys }
  fail = false
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.equal(f.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34568')
  assert.equal((await f.rt.providersView()).providers.find(row => row.id === 'momo-cloud-anthropic').auth, 'momo-account')
  const reopened = fixture(t, { models, route, savedRoutes, initialRoutes, initialKeys })
  await reopened.start()
  assert.equal((await reopened.post('momo-account-refresh')).ok, true)
  assert.equal(reopened.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34568')
  assert.equal(reopened.rt.isMoMoProvider('momo-cloud-anthropic'), true)
  assert.equal(reopened.rt.state.momoAccountRoutes['momo-cloud-anthropic'].previous, undefined)
})

test('cloud rotation preserves ownership if a credential write fails before the profile changes', async t => {
  const models = [{ id: 'claude', api: 'anthropic-messages' }]
  const route = { baseURL: 'http://127.0.0.1:34567/v1', secret: 'mock-momo-route-credential-2' }
  const f = fixture(t, { models, route })
  await f.start()
  route.baseURL = 'http://127.0.0.1:34568/v1'; route.secret = 'mock-momo-route-credential-4'
  const credentials = f.rt.ctx.get('credentials'), set = credentials.set
  credentials.set = async () => { throw new Error('synthetic credential write failure') }
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  credentials.set = set
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.equal(f.rt.isMoMoProvider('momo-cloud-anthropic'), true)
  assert.equal(f.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34568')
  assert.equal(f.keys.MOMO_CLOUD_ANTHROPIC_API_KEY, 'mock-momo-route-credential-4')
})

test('pending cloud rotations never adopt a key or connection outside the saved lineage', async t => {
  const models = [{ id: 'claude', api: 'anthropic-messages' }]
  const route = { baseURL: 'http://127.0.0.1:34567/v1', secret: 'mock-momo-route-credential-2' }
  const f = fixture(t, { models, route })
  await f.start()
  route.baseURL = 'http://127.0.0.1:34568/v1'; route.secret = 'mock-momo-route-credential-4'
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async () => { throw new Error('synthetic settings write failure') }
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  settings.mutate = mutate
  f.keys.MOMO_CLOUD_ANTHROPIC_API_KEY = 'synthetic-user-replacement'
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  assert.equal(f.rt.isMoMoProvider('momo-cloud-anthropic'), false)
  assert.equal(f.keys.MOMO_CLOUD_ANTHROPIC_API_KEY, 'synthetic-user-replacement')
  assert.equal(f.routes['momo-cloud-anthropic'].baseURL, 'http://127.0.0.1:34567')
})

test('an explicit local cloud reconnection preserves the old connection and credential for Undo', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  assert.equal(f.rt.isMoMoProvider(provider), false)
  let view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates.map(item => item.id), [provider])
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: 'stale' })).ok, false)
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision }, { remote: true, localUI: true })).ok, false)
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  assert.equal(f.rt.isMoMoProvider(provider), true)
  assert.equal(f.routes[provider].models[0].id, 'current-model')
  assert.equal((await f.rt.providersView()).providers.find(row => row.id === provider).auth, 'momo-account')
  const saved = f.rt.state.momoAccountRouteBackups[provider]
  assert.deepEqual(saved.profile, profile)
  assert.equal(f.keys[saved.credentialRef], 'synthetic-old-relay')
  assert.doesNotMatch(JSON.stringify(f.rt.state), /synthetic-old-relay|fake-local-key/)
  view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates, []); assert.deepEqual(view.backups, [{ id: provider }])
  assert.equal((await f.post('momo-account-restore-route', { provider, revision: view.revision })).ok, true)
  assert.deepEqual(f.routes[provider], profile)
  assert.equal(f.keys[ref], 'synthetic-old-relay')
  assert.equal(f.keys[saved.credentialRef], undefined)
  assert.equal(f.rt.isMoMoProvider(provider), false)
  assert.equal(f.rt.state.momoAccountRouteBackups[provider], undefined)
})

test('retired cloud protocols can be repaired once and retain their Undo backup after restart', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const models = [{ id: 'current-model', api: 'openai-completions' }]
  const f = fixture(t, { models, initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay', OWN_KEY: 'synthetic-user-key' } })
  await f.start()
  let view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates.map(item => item.id), [provider])
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  assert.equal(f.routes[provider], undefined)
  assert.equal(f.keys[ref], undefined)
  assert.equal(f.rt.isMoMoProvider('momo-cloud'), true)
  assert.equal(f.keys.OWN_KEY, 'synthetic-user-key')
  const backup = f.rt.state.momoAccountRouteBackups[provider]
  assert.deepEqual(backup.profile, profile)
  assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
  view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates, [])
  assert.deepEqual(view.backups, [{ id: provider }])
  const before = f.routeWrites()
  assert.equal((await f.post('momo-account-refresh')).ok, true)
  assert.deepEqual(f.routeWrites(), before)
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
  assert.deepEqual(f.routeWrites(), before)

  const reopened = fixture(t, { models, initialRoutes: f.routes, initialKeys: f.keys, savedRoutes: f.rt.state.momoAccountRoutes, savedBackups: f.rt.state.momoAccountRouteBackups })
  await reopened.start()
  view = (await reopened.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates, [])
  assert.deepEqual(view.backups, [{ id: provider }])
  assert.equal((await reopened.post('momo-account-restore-route', { provider, revision: view.revision })).ok, true)
  assert.deepEqual(reopened.routes[provider], profile)
  assert.equal(reopened.keys[ref], 'synthetic-old-relay')
  assert.equal(reopened.keys[backup.credentialRef], undefined)
  assert.equal(reopened.keys.OWN_KEY, 'synthetic-user-key')
})

test('retired cloud repairs support empty and image-only catalogs', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const catalogs = [[], { catalogVersion: 2, revision: 1, models: [], imageModels: [{ id: 'studio', api: 'image-generation', model: 'image-wire' }] }]
  for (const models of catalogs) {
    const f = fixture(t, { models, initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
    await f.start()
    let view = (await f.post('momo-account-route-repairs')).value
    assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
    assert.equal(f.routes[provider], undefined)
    assert.equal(f.keys[ref], undefined)
    view = (await f.post('momo-account-route-repairs')).value
    assert.deepEqual(view.candidates, [])
    assert.deepEqual(view.backups, [{ id: provider }])
    const selection = await f.post('momo-account-model-selection')
    assert.equal(selection.ok, true)
    assert.deepEqual(selection.value.models, [])
    if (!Array.isArray(models)) assert.deepEqual(selection.value.imageModels, models.imageModels)
  }
})

test('cloud repair reconnects all explicitly inspected legacy protocols before catalog synchronization', async t => {
  const protocols = { 'momo-cloud': 'openai-completions', 'momo-cloud-responses': 'openai-responses', 'momo-cloud-anthropic': 'anthropic-messages' }
  const initialRoutes = {}, initialKeys = { OWN_KEY: 'synthetic-user-key' }
  for (const [provider, api] of Object.entries(protocols)) {
    const ref = `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
    initialRoutes[provider] = { displayName: 'MoMo Cloud', api, baseURL: 'http://127.0.0.1:34566/v1', apiKeyEnv: ref, models: [{ id: `old-${api}` }] }
    initialKeys[ref] = `synthetic-old-${api}`
  }
  const models = Object.values(protocols).map(api => ({ id: `current-${api}`, api }))
  const f = fixture(t, { models, initialRoutes, initialKeys })
  await f.start()
  const originalProfiles = structuredClone(f.routes)
  let view = (await f.post('momo-account-route-repairs')).value
  const providers = view.candidates.map(item => item.id)
  assert.deepEqual(providers, Object.keys(protocols))
  const before = f.routeWrites()
  assert.equal((await f.post('momo-account-repair-route', { providers, revision: 'stale' })).ok, false)
  assert.deepEqual(f.routeWrites(), before)
  assert.equal((await f.post('momo-account-repair-route', { providers, revision: view.revision })).ok, true)
  for (const [provider, api] of Object.entries(protocols)) {
    assert.equal(f.rt.isMoMoProvider(provider), true)
    assert.equal(f.routes[provider].models[0].id, `current-${api}`)
    assert.deepEqual(f.rt.state.momoAccountRouteBackups[provider].profile, originalProfiles[provider])
    assert.equal(f.keys[f.rt.state.momoAccountRouteBackups[provider].credentialRef], initialKeys[initialRoutes[provider].apiKeyEnv])
  }
  assert.equal(f.keys.OWN_KEY, 'synthetic-user-key')
  assert.equal(f.routes.own.models[0].id, 'own-model')
  view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates, [])
  assert.deepEqual(view.backups.map(item => item.id), providers)
})

test('cloud repair rejects an unverified provider in a batch before changing verified candidates', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const custom = { displayName: 'My API', api: 'openai-responses', baseURL: 'https://custom.example/v1', apiKeyEnv: 'CUSTOM_KEY', compat: { supportsDeveloperRole: false }, models: [{ id: 'my-model' }] }
  const f = fixture(t, { initialRoutes: { [provider]: profile, 'momo-cloud-responses': custom }, initialKeys: { [ref]: 'synthetic-old-relay', CUSTOM_KEY: 'synthetic-user-key' } })
  await f.start()
  const view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates.map(item => item.id), [provider])
  const before = f.routeWrites()
  for (const providers of [[provider, 'momo-cloud-responses'], [provider, 'own']]) {
    assert.equal((await f.post('momo-account-repair-route', { providers, revision: view.revision })).ok, false)
    assert.deepEqual(f.routeWrites(), before)
    assert.deepEqual(f.routes[provider], profile)
    assert.deepEqual(f.routes['momo-cloud-responses'], custom)
    assert.equal(f.keys.CUSTOM_KEY, 'synthetic-user-key')
    assert.equal(f.keys[ref], 'synthetic-old-relay')
    assert.equal(f.rt.state.momoAccountRouteBackups, undefined)
  }
})

test('cloud repair resumes after profile removal when removing the old credential fails', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const credentials = f.rt.ctx.get('credentials'), unset = credentials.unset
  credentials.unset = async key => { if (key === ref) throw new Error('synthetic credential cleanup failure'); return unset(key) }
  let view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.routes[provider], undefined)
  assert.equal(f.keys[ref], 'synthetic-old-relay')
  const backup = f.rt.state.momoAccountRouteBackups[provider]
  assert.ok(backup)
  assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
  credentials.unset = unset
  view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates.map(item => item.id), [provider])
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  assert.equal(f.rt.isMoMoProvider(provider), true)
  assert.equal(f.rt.state.momoAccountRouteBackups[provider].credentialRef, backup.credentialRef)
  assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
  assert.deepEqual((await f.post('momo-account-route-repairs')).value.candidates, [])
})

test('cloud repair rejects malformed batches before saving backups or changing settings', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const view = (await f.post('momo-account-route-repairs')).value
  const malformed = [
    {},
    { providers: [] },
    { providers: provider },
    { providers: [provider, provider] },
    { providers: [provider, null] },
    { providers: [provider, {}] },
    { providers: ['__proto__'] },
    { providers: [provider, 'a', 'b', 'c'] },
    { provider, providers: [provider] },
  ]
  const before = f.routeWrites()
  for (const body of malformed) {
    assert.equal((await f.post('momo-account-repair-route', { ...body, revision: view.revision })).ok, false)
    assert.deepEqual(f.routeWrites(), before)
    assert.deepEqual(f.routes[provider], profile)
    assert.equal(f.keys[ref], 'synthetic-old-relay')
    assert.equal(f.rt.state.momoAccountRouteBackups, undefined)
  }
})

test('cloud repair preserves a second credential changed while repairing the first inspected provider', async t => {
  const protocols = { 'momo-cloud': 'openai-completions', 'momo-cloud-anthropic': 'anthropic-messages' }
  const initialRoutes = {}, initialKeys = {}
  for (const [provider, api] of Object.entries(protocols)) {
    const ref = `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
    initialRoutes[provider] = { displayName: 'MoMo Cloud', api, baseURL: 'http://127.0.0.1:34566/v1', apiKeyEnv: ref, models: [{ id: `old-${api}` }] }
    initialKeys[ref] = `synthetic-old-${api}`
  }
  const models = Object.values(protocols).map(api => ({ id: `current-${api}`, api }))
  const f = fixture(t, { models, initialRoutes, initialKeys })
  await f.start()
  const view = (await f.post('momo-account-route-repairs')).value
  const providers = view.candidates.map(item => item.id)
  const [first, second] = providers
  assert.deepEqual(providers, Object.keys(protocols))
  const originalSecond = structuredClone(f.routes[second])
  const credentials = f.rt.ctx.get('credentials'), unset = credentials.unset
  credentials.unset = async key => {
    await unset(key)
    if (key === initialRoutes[first].apiKeyEnv) f.keys[initialRoutes[second].apiKeyEnv] = 'synthetic-external-replacement'
  }
  assert.equal((await f.post('momo-account-repair-route', { providers, revision: view.revision })).ok, false)
  assert.equal(f.routes[first], undefined)
  assert.equal(f.keys[initialRoutes[first].apiKeyEnv], undefined)
  assert.ok(f.rt.state.momoAccountRouteBackups[first])
  assert.deepEqual(f.routes[second], originalSecond)
  assert.equal(f.keys[initialRoutes[second].apiKeyEnv], 'synthetic-external-replacement')
  assert.equal(f.rt.state.momoAccountRouteBackups[second], undefined)
})

test('cloud repair retries only unfinished providers after a later batch credential cleanup fails', async t => {
  const protocols = { 'momo-cloud': 'openai-completions', 'momo-cloud-anthropic': 'anthropic-messages' }
  const initialRoutes = {}, initialKeys = {}
  for (const [provider, api] of Object.entries(protocols)) {
    const ref = `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
    initialRoutes[provider] = { displayName: 'MoMo Cloud', api, baseURL: 'http://127.0.0.1:34566/v1', apiKeyEnv: ref, models: [{ id: `old-${api}` }] }
    initialKeys[ref] = `synthetic-old-${api}`
  }
  const models = Object.values(protocols).map(api => ({ id: `current-${api}`, api }))
  const f = fixture(t, { models, initialRoutes, initialKeys })
  await f.start()
  let view = (await f.post('momo-account-route-repairs')).value
  const providers = view.candidates.map(item => item.id)
  const [first, second] = providers
  assert.deepEqual(providers, Object.keys(protocols))
  const credentials = f.rt.ctx.get('credentials'), unset = credentials.unset
  credentials.unset = async key => {
    if (key === initialRoutes[second].apiKeyEnv) throw new Error('synthetic later credential cleanup failure')
    return unset(key)
  }
  assert.equal((await f.post('momo-account-repair-route', { providers, revision: view.revision })).ok, false)
  const firstBackup = f.rt.state.momoAccountRouteBackups[first], secondBackup = f.rt.state.momoAccountRouteBackups[second]
  assert.equal(f.routes[first], undefined)
  assert.equal(f.keys[initialRoutes[first].apiKeyEnv], undefined)
  assert.equal(f.routes[second], undefined)
  assert.equal(f.keys[initialRoutes[second].apiKeyEnv], initialKeys[initialRoutes[second].apiKeyEnv])
  view = (await f.post('momo-account-route-repairs')).value
  assert.deepEqual(view.candidates.map(item => item.id), [second])
  credentials.unset = unset
  assert.equal((await f.post('momo-account-repair-route', { providers: [second], revision: view.revision })).ok, true)
  assert.equal(f.rt.state.momoAccountRouteBackups[first].credentialRef, firstBackup.credentialRef)
  assert.equal(f.rt.state.momoAccountRouteBackups[second].credentialRef, secondBackup.credentialRef)
  assert.equal(f.keys[firstBackup.credentialRef], initialKeys[initialRoutes[first].apiKeyEnv])
  assert.equal(f.keys[secondBackup.credentialRef], initialKeys[initialRoutes[second].apiKeyEnv])
  for (const provider of providers) assert.equal(f.rt.isMoMoProvider(provider), true)
  assert.deepEqual((await f.post('momo-account-route-repairs')).value.candidates, [])
})

test('cloud reconnect never offers external or user-named BYOK connections', async t => {
  for (const patch of [{ baseURL: 'https://gateway.example/v1' }, { displayName: 'My API' }, { apiKeyEnv: 'OWN_KEY' }, { baseURL: 'http://localhost:34566' }, { headers: { 'x-owned': 'custom' } }]) {
    const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
    const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }], ...patch }
    const f = fixture(t, { initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay', OWN_KEY: 'synthetic-own-key' } })
    await f.start()
    const view = (await f.post('momo-account-route-repairs')).value
    assert.deepEqual(view.candidates, [])
    assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
    assert.deepEqual(f.routes[provider], profile)
  }
})

test('a detached endpoint retains its provenance without being adopted or overwritten', async t => {
  const f = fixture(t); await f.start()
  const before = structuredClone(f.rt.state.momoAccountRoutes['momo-cloud'])
  f.routes['momo-cloud'].baseURL = 'https://user-gateway.example/v1'
  assert.equal((await f.post('momo-account-refresh')).ok, false)
  assert.equal(f.rt.isMoMoProvider('momo-cloud'), false)
  assert.deepEqual(f.rt.state.momoAccountRoutes['momo-cloud'], before)
  assert.equal(f.routes['momo-cloud'].baseURL, 'https://user-gateway.example/v1')
})

test('a failed reconnect preserves its backup and can finish after a retry', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async () => { throw new Error('synthetic settings write failure') }
  let view = (await f.post('momo-account-route-repairs')).value
  const failed = await f.post('momo-account-repair-route', { provider, revision: view.revision })
  assert.equal(failed.ok, false)
  assert.doesNotMatch(JSON.stringify(failed), /synthetic settings write failure/)
  const backup = f.rt.state.momoAccountRouteBackups[provider]
  assert.ok(backup); assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
  assert.deepEqual(f.routes[provider], profile)
  settings.mutate = mutate
  view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  assert.equal(f.rt.isMoMoProvider(provider), true)
  assert.equal(f.rt.state.momoAccountRouteBackups[provider].credentialRef, backup.credentialRef)
})

test('Undo refuses changed credentials and preserves a saved backup until an interrupted restore completes', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  let view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  const current = f.keys[ref]
  f.keys[ref] = 'synthetic-user-key'
  view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-restore-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-user-key'); assert.ok(f.rt.state.momoAccountRouteBackups[provider])
  f.keys[ref] = current
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async () => { throw new Error('synthetic restore write failure') }
  assert.equal((await f.post('momo-account-restore-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-old-relay')
  assert.ok(f.rt.state.momoAccountRouteBackups[provider].restoring)
  settings.mutate = mutate
  view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-restore-route', { provider, revision: view.revision })).ok, true)
  assert.deepEqual(f.routes[provider], profile); assert.equal(f.rt.state.momoAccountRouteBackups[provider], undefined)
})

test('reconnection preserves an external credential replacement during the settings write', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async (ns, ops, revision) => {
    await mutate(ns, ops, revision)
    if (ops.some(op => op.op === 'unset' && op.path[1] === provider)) f.keys[ref] = 'synthetic-new-external-key'
  }
  const view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-new-external-key')
  assert.deepEqual(f.routes[provider], profile)
  assert.ok(f.rt.state.momoAccountRouteBackups[provider])
})

test('reconnection preserves a credential newly shared during the legacy profile removal', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const shared = { displayName: 'My shared connection', api: 'anthropic-messages', baseURL: 'https://custom.example', apiKeyEnv: ref, models: [{ id: 'custom-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async (ns, ops, revision) => {
    await mutate(ns, ops, revision)
    if (ops.some(op => op.op === 'unset' && op.path[1] === provider)) {
      await mutate(ns, [{ op: 'set', path: ['providers', 'custom-shared'], value: shared }], settings.describe()[0].revision)
    }
  }
  const view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-old-relay')
  assert.deepEqual(f.routes['custom-shared'], shared)
  assert.deepEqual(f.routes[provider], profile)
  const backup = f.rt.state.momoAccountRouteBackups[provider]
  assert.ok(backup)
  assert.deepEqual(backup.profile, profile)
  assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
})

test('reconnection preserves an external provider replacement during the legacy profile removal', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const replacement = { displayName: 'My replacement connection', api: 'anthropic-messages', baseURL: 'https://custom.example', apiKeyEnv: ref, models: [{ id: 'custom-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  const settings = f.rt.ctx.get('settings'), mutate = settings.mutate
  settings.mutate = async (ns, ops, revision) => {
    await mutate(ns, ops, revision)
    if (ops.some(op => op.op === 'unset' && op.path[1] === provider)) {
      await mutate(ns, [{ op: 'set', path: ['providers', provider], value: replacement }], settings.describe()[0].revision)
    }
  }
  const view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-old-relay')
  assert.deepEqual(f.routes[provider], replacement)
  const backup = f.rt.state.momoAccountRouteBackups[provider]
  assert.ok(backup)
  assert.deepEqual(backup.profile, profile)
  assert.equal(f.keys[backup.credentialRef], 'synthetic-old-relay')
})

test('Undo preserves an external credential replacement during its backup checkpoint', async t => {
  const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
  const profile = { displayName: 'MoMo Cloud', api: 'anthropic-messages', baseURL: 'http://127.0.0.1:34566', apiKeyEnv: ref, models: [{ id: 'old-model' }] }
  const f = fixture(t, { models: [{ id: 'current-model', api: 'anthropic-messages' }], initialRoutes: { [provider]: profile }, initialKeys: { [ref]: 'synthetic-old-relay' } })
  await f.start()
  let view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-repair-route', { provider, revision: view.revision })).ok, true)
  const currentProfile = structuredClone(f.routes[provider]), save = f.rt.save
  f.rt.save = async options => {
    await save(options)
    if (f.rt.state.momoAccountRouteBackups[provider]?.restoring) f.keys[ref] = 'synthetic-new-external-key'
  }
  view = (await f.post('momo-account-route-repairs')).value
  assert.equal((await f.post('momo-account-restore-route', { provider, revision: view.revision })).ok, false)
  assert.equal(f.keys[ref], 'synthetic-new-external-key')
  assert.deepEqual(f.routes[provider], currentProfile)
  assert.ok(f.rt.state.momoAccountRouteBackups[provider])
})

test('cloud synchronization refuses an external key changed after its ownership preflight', async t => {
  for (const during of ['predecessor-read', 'checkpoint-save']) {
    const provider = 'momo-cloud-anthropic', ref = 'MOMO_CLOUD_ANTHROPIC_API_KEY'
    const route = { baseURL: 'http://127.0.0.1:34567/v1', secret: 'mock-momo-route-credential-2' }
    const f = fixture(t, { models: [{ id: 'claude', api: 'anthropic-messages' }], route })
    await f.start()
    route.baseURL = 'http://127.0.0.1:34568/v1'; route.secret = 'mock-momo-route-credential-4'
    const credentials = f.rt.ctx.get('credentials'), resolve = credentials.resolve, save = f.rt.save
    let reads = 0
    if (during === 'predecessor-read') credentials.resolve = async key => {
      if (key === ref && ++reads === 3) f.keys[ref] = 'synthetic-new-external-key'
      return resolve(key)
    }
    else f.rt.save = async options => { await save(options); if (f.rt.state.momoAccountRoutes[provider]?.previous) f.keys[ref] = 'synthetic-new-external-key' }
    assert.equal((await f.post('momo-account-refresh')).ok, false, during)
    assert.equal(f.keys[ref], 'synthetic-new-external-key', during)
    assert.equal(f.routes[provider].baseURL, 'http://127.0.0.1:34567', during)
  }
})

test('managed Chat and Responses requests send only their declared efforts and omit Default', async t => {
  const id = 'future-wire-test-model-v27'
  const known = 'gpt-5.4'
  const knownClaude = 'claude-opus-4-6'
  const specs = [
    {
      provider: 'momo-cloud', api: 'openai-completions', path: '/v1/chat/completions', field: 'reasoning_effort',
      reasoningEfforts: { low: 'minimal', ultra: 'ultra' }, picks: [['low', 'minimal'], ['max', 'ultra']],
    },
    {
      provider: 'momo-cloud-responses', api: 'openai-responses', path: '/v1/responses', field: 'reasoning',
      reasoningEfforts: { xhigh: 'high', ultra: 'ultra' }, picks: [['xhigh', 'high'], ['max', 'ultra']],
    },
  ]
  const { requests, baseURL } = await wireFixture(t, ({ path, body }, res) => {
    if (!specs.some(spec => spec.path === path)) { res.writeHead(404).end(); return }
    if (path === '/v1/responses') { writeResponses(res); return }
    const frame = { id: 'chat_mock', object: 'chat.completion.chunk', created: 1, model: body.model }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sseData({ ...frame, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }] }) +
      sseData({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
  })
  const f = fixture(t, {
    route: { baseURL, secret: 'mock-momo-relay-secret' },
    initialRoutes: {
      openai: { api: 'openai-responses', baseURL, models: [{ id: known }] },
      anthropic: { api: 'anthropic-messages', baseURL, models: [{ id: knownClaude }] },
    },
    models: [
      ...specs.flatMap(({ api, reasoningEfforts }) => [{ id, api, reasoningEfforts }, { id: known, api }]),
      { id: knownClaude, api: 'anthropic-messages' },
    ],
  })
  await f.start()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(LlmRuntime)
  ctx.provide('credentials', f.rt.ctx.get('credentials'))
  ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const llm = ctx.get('llm')
  const levels = async (provider, model) => (await llm.resolveModelInfo(provider, model)).reasoning?.efforts?.map(effort => effort.id) ?? []
  assert.ok((await levels('openai', known)).includes('high'), 'the pinned adapter knows this model on its built-in provider')
  assert.ok((await levels('anthropic', knownClaude)).includes('high'))
  assert.deepEqual(await levels('momo-cloud-anthropic', knownClaude), [], 'a known Claude model does not gain undeclared levels either')

  const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
  const send = async ({ provider, path, field }, model, level, wireValue) => {
    const count = requests.length
    const reply = new BlockAssembler()
    for await (const chunk of llm.stream({ provider, model, messages, tools: [], maxTokens: 8192, signal: AbortSignal.timeout(5000), ...(level ? { reasoningEffort: level } : {}) })) reply.push(chunk)
    assert.equal(requests.length, count + 1, JSON.stringify(reply.finish))
    const received = requests.at(-1)
    assert.equal(received.path, path)
    assert.equal(reply.finish?.kind, 'stop', `${provider}/${model} ${level ?? 'Default'}: ${JSON.stringify(reply.finish)}`)
    assert.equal(received.body.model, model)
    assert.equal(Object.hasOwn(received.body, field === 'reasoning' ? 'reasoning_effort' : 'reasoning'), false)
    if (wireValue === undefined) assert.equal(Object.hasOwn(received.body, field), false, 'Default lets the server choose')
    else assert.equal(field === 'reasoning' ? received.body.reasoning?.effort : received.body[field], wireValue)
  }
  for (const spec of specs) {
    assert.deepEqual(await levels(spec.provider, id), spec.picks.map(([level]) => level))
    assert.deepEqual(await levels(spec.provider, known), [], 'a known model name does not grant capabilities on MoMo Cloud')
    await send(spec, id)
    for (const [level, wireValue] of spec.picks) await send(spec, id, level, wireValue)
    await send(spec, known)
  }
})

test('authorized adaptive Claude thinking levels reach the Anthropic wire without overriding Default', async t => {
  const model = 'claude-fable-5-2'
  const provider = 'momo-cloud-anthropic'
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  const reasoningEfforts = Object.fromEntries(levels.map(level => [level, level]))
  const requests = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({ path: req.url.split('?')[0], model: body.model, thinking: body.thinking, output: body.output_config })
    const events = [
      { type: 'message_start', message: { id: 'message-mock', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const compat = { forceAdaptiveThinking: true, supportsTemperature: false }
  const f = fixture(t, { route: { baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, secret: 'mock-momo-relay-secret' }, models: [
    { id: model, api: 'anthropic-messages', reasoningEfforts, compat },
    { id: model, api: 'openai-completions', reasoningEfforts, compat },
    { id: model, api: 'openai-responses', reasoningEfforts, compat },
    { id: 'legacy-claude', api: 'anthropic-messages', compat: { forceAdaptiveThinking: 'true' } },
  ] })
  await f.start()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(LlmRuntime)
  ctx.provide('credentials', { resolve: async ref => f.keys[ref] === undefined ? undefined : { value: f.keys[ref] } })
  ctx.plugin(dshPiAi, { providers: structuredClone(f.routes) })
  await new Promise(resolve => setImmediate(resolve))
  const llm = ctx.get('llm')
  const messages = [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })]
  assert.deepEqual((await llm.resolveModelInfo(provider, model)).reasoning.efforts.map(effort => effort.id), levels)
  for (const level of [undefined, ...levels]) {
    const reply = new BlockAssembler()
    for await (const chunk of llm.stream({ provider, model, messages, tools: [], maxTokens: 8192, signal: AbortSignal.timeout(5000), ...(level ? { reasoningEffort: level } : {}) })) reply.push(chunk)
    assert.equal(reply.finish?.kind, 'stop')
    assert.deepEqual(requests.at(-1), {
      path: '/v1/messages', model,
      thinking: level ? { type: 'adaptive', display: 'summarized' } : undefined,
      output: level ? { effort: level } : undefined,
    })
  }
  assert.equal(requests.length, levels.length + 1)
  assert.deepEqual(f.routes[provider].models.map(entry => entry.compat), [{ forceAdaptiveThinking: true }, undefined])
  assert.equal(f.routes['momo-cloud'].models[0].compat, undefined)
  assert.equal(f.routes['momo-cloud-responses'].models[0].compat, undefined)
})

test('generic provider APIs cannot edit, remove or redirect managed cloud connections', async t => {
  const f = fixture(t); await f.start()
  for (const action of [() => f.rt.setProviderKey('momo-cloud', 'fake-new'), () => f.rt.clearProviderKey('momo-cloud'), () => f.rt.removeProvider('momo-cloud'), () => f.rt.discoverModels({ provider: 'momo-cloud', baseURL: 'https://elsewhere.example' }), () => f.rt.saveProviderModels({ provider: 'momo-cloud ', models: [{ id: 'bad' }] }), () => f.rt.saveProvider({ provider: 'momo-cloud', patch: { baseURL: 'https://elsewhere.example' } })]) await assert.rejects(action)
  assert.equal(f.routes['momo-cloud'].baseURL, 'http://127.0.0.1:34567/v1'); assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'fake-local-key')
})

test('account channels sanitize credentials and reject remote/non-local callers', async t => {
  const f = fixture(t); await f.start()
  const status = await f.post('momo-account-status'); assert.equal(status.value.account.username, 'demo'); assert.doesNotMatch(JSON.stringify(status), /never-show|fake-local-key/)
  const usage = await f.post('momo-account-usage', { page: 2, pageSize: 20 }); assert.equal(usage.value.items[0].requestId, 'request-example'); assert.doesNotMatch(JSON.stringify(usage), /never-show/)
  assert.deepEqual((await f.post('momo-account-open', { page: 'billing' })).value, { opened: true })
  assert.equal((await f.post('momo-account-route')).ok, false)
  for (const meta of [{ remote: true, localUI: true }, {}, false]) assert.equal((await f.post('momo-account-status', {}, meta)).ok, false)
})

test('usage channels normalize New API ledger summaries with legacy compatibility', async t => {
  for (const { summary, expected } of [
    { summary: { used_quota: 62500, request_count: 4 }, expected: { quota: 62500, requests: 4 } },
    { summary: { quota: 31250, requests: 2 }, expected: { quota: 31250, requests: 2 } },
    { summary: { used_quota: 0, request_count: 0, quota: 31250, requests: 2 }, expected: { quota: 0, requests: 0 } },
  ]) {
    const f = fixture(t, { usage: { items: [], total: 0, page: 1, page_size: 20, summary: { ...summary, token: 'never-show' }, updated_at: 12345 } })
    const result = await f.post('momo-account-usage', { page: 1, pageSize: 20 })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.summary, expected)
    assert.doesNotMatch(JSON.stringify(result), /never-show/)
  }
})

test('logout and expiry remove managed providers and leave BYOK providers alone', async t => {
  const f = fixture(t); await f.start(); await f.post('momo-account-sign-out')
  assert.equal(f.routes['momo-cloud'], undefined); assert.equal(f.keys.MOMO_CLOUD_API_KEY, undefined); assert.equal(f.routes.own.models[0].id, 'own-model')
  await f.post('momo-account-sign-in', { intent: 'register' }); assert.deepEqual(f.calls.find(item => item.method === 'momo-account:sign-in').body, { intent: 'register' })
  f.ipc.emit('message', { type: 'momo-account:changed', status: { state: 'expired', configured: true } }); await new Promise(resolve => setImmediate(resolve)); assert.equal(f.routes['momo-cloud'], undefined)
  const empty = fixture(t, { models: [] }); await empty.start(); assert.equal(empty.routes['momo-cloud'], undefined)
})

test('non-desktop installs are inert and unsafe website/relay addresses are rejected', async t => {
  const f = fixture(t, { app: false }); await f.start(); assert.equal((await f.post('momo-account-status')).value.state, 'unsupported'); assert.equal(f.calls.length, 0)
  const g = fixture(t); await g.start()
  for (const issuer of ['http://models.example', 'https://user:pass@models.example', 'https://models.example/path', 'https://models.example/?key=bad']) assert.equal((await g.post('momo-account-configure', { issuer })).ok, false)
  const bad = fixture(t, { route: { baseURL: 'https://elsewhere.example/v1', secret: 'fake-local-key' } }); await bad.start(); assert.equal(bad.routes['momo-cloud'], undefined)
})

test('balance-only status events avoid provider writes while explicit refresh updates the catalog', async t => {
  const f = fixture(t); await f.start()
  const before = f.calls.filter(item => item.method === 'momo-account:models').length
  f.ipc.emit('message', { type: 'momo-account:changed', status: { state: 'connected', configured: true, issuer: 'https://models.example.test', account: { id: 12, quota: 400 } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.filter(item => item.method === 'momo-account:models').length, before)
  assert.equal(f.rt.momoAccountStatus.account.quota, 400)
  await f.post('momo-account-refresh')
  assert.equal(f.calls.filter(item => item.method === 'momo-account:models').length, before + 1)
})

test('a connected desktop recovers its failed startup catalog with one due request and no repeat account lookup', async t => {
  let clock = 0
  let finish
  let attempts = 0
  const catalog = [{ id: 'recovered-model', api: 'openai-responses' }]
  const f = fixture(t, { now: () => clock, models: async () => {
    if (++attempts === 1) throw new Error('Temporary mock catalog failure')
    return new Promise(resolve => { finish = resolve })
  } })
  const connection = async () => (await f.post('momo-account-connection')).value
  await f.start()
  assert.deepEqual(await connection(), { state: 'connected', catalog: 'failed', hasModels: false })
  const failedLive = (await f.post('state')).value
  assert.deepEqual(failedLive.momoAccountConnection, await connection())
  for (const meta of [{ remote: true, localUI: true }, {}, false]) assert.equal((await f.post('momo-account-connection', {}, meta)).ok, false)
  assert.equal(attempts, 1)
  clock += 60_000
  await Promise.all([connection(), connection(), connection()])
  const remote = await f.post('state', {}, { remote: true, localUI: true })
  assert.equal(remote.ok, true)
  assert.equal(remote.value.momoAccountConnection, undefined)
  assert.equal(attempts, 1, 'cached reads and remote polls cannot cause any network request')
  await Promise.all([f.post('state'), f.post('state'), f.post('state')])
  await new Promise(setImmediate)
  assert.deepEqual(await connection(), { state: 'connected', catalog: 'syncing', hasModels: false })
  const syncingLive = (await f.post('state', { live: failedLive.liveKey })).value
  assert.notEqual(syncingLive.liveKey, failedLive.liveKey)
  assert.deepEqual(syncingLive.momoAccountConnection, await connection())
  assert.equal(attempts, 2)
  const raw = f.post('momo-account-models')
  finish(catalog)
  assert.deepEqual((await raw).value, catalog)
  assert.deepEqual(await connection(), { state: 'connected', catalog: 'ready', hasModels: true })
  const readyLive = (await f.post('state', { live: syncingLive.liveKey })).value
  assert.equal(readyLive.unchanged, true, 'no persisted revision change is needed to report the ready state')
  assert.notEqual(readyLive.liveKey, syncingLive.liveKey)
  assert.deepEqual(readyLive.momoAccountConnection, await connection())
  assert.deepEqual((await f.post('state', { live: remote.value.liveKey }, { remote: true })).value,
    { revision: undefined, unchanged: true, liveKey: remote.value.liveKey }, 'desktop account state does not alter the remote live key')
  assert.equal(f.routes['momo-cloud-responses'].models[0].id, 'recovered-model')
  assert.equal(attempts, 2)
  assert.equal(f.calls.filter(call => call.method === 'momo-account:status').length, 1)
})

test('an initially empty catalog is retried later and manual refresh can retry before the interval', async t => {
  let clock = 0
  let catalog = []
  const f = fixture(t, { now: () => clock, models: () => catalog })
  const connection = async () => (await f.post('momo-account-connection')).value
  const modelsCalls = () => f.calls.filter(call => call.method === 'momo-account:models').length
  await f.start()
  assert.deepEqual(await connection(), { state: 'connected', catalog: 'empty', hasModels: false })
  catalog = [{ id: 'newly-permitted-model', api: 'openai-completions' }]
  assert.deepEqual((await f.post('momo-account-models')).value, [], 'the account page shares the synchronized directory')
  assert.equal(modelsCalls(), 1)
  clock += 300_000
  await f.post('state')
  await new Promise(setImmediate)
  assert.deepEqual(await connection(), { state: 'connected', catalog: 'ready', hasModels: true })
  assert.equal(modelsCalls(), 2)
  assert.equal(f.routes['momo-cloud'].models[0].id, 'newly-permitted-model')
  catalog = [{ id: 'refreshed-model', api: 'openai-completions' }]
  const refreshed = await Promise.all([f.post('momo-account-refresh'), f.post('momo-account-refresh')])
  assert.ok(refreshed.every(result => result.ok))
  assert.deepEqual((await f.post('momo-account-models')).value, catalog)
  assert.equal(f.routes['momo-cloud'].models[0].id, 'refreshed-model')
  assert.equal(modelsCalls(), 3, 'manual refresh reloads once without a duplicate account-page request')
})

test('a queued catalog recovery never restores a desktop account that just signed out', async t => {
  let clock = 0
  const f = fixture(t, { models: [], now: () => clock })
  await f.start()
  clock += 300_000
  f.ipc.emit('message', { type: 'momo-account:changed', status: { state: 'signed-out', configured: true } })
  f.rt.recoverMoMoCatalog()
  await new Promise(setImmediate)
  assert.equal((await f.post('momo-account-connection')).value.state, 'signed-out')
  assert.equal(f.calls.filter(call => call.method === 'momo-account:models').length, 1)
})

test('first signed-out startup preserves same-named BYOK providers and credentials', async t => {
  const profile = { displayName: 'My provider', api: 'openai-completions', compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true }, baseURL: 'https://my.example/v1', apiKeyEnv: 'MOMO_CLOUD_API_KEY', models: [{ id: 'my-model' }] }
  const f = fixture(t, { state: 'signed-out', initialRoutes: { 'momo-cloud': profile }, initialKeys: { MOMO_CLOUD_API_KEY: 'synthetic-user-key', MOMO_CLOUD_RESPONSES_API_KEY: 'synthetic-unused-user-key' } })
  await f.start()
  assert.deepEqual(f.routes['momo-cloud'], profile)
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'synthetic-user-key')
  assert.equal(f.keys.MOMO_CLOUD_RESPONSES_API_KEY, 'synthetic-unused-user-key')
  const row = (await f.rt.providersView()).providers.find(item => item.id === 'momo-cloud')
  assert.equal(row.auth, undefined); assert.equal(row.key.writable, true); assert.equal(row.removable, true)
  await f.rt.setProviderKey('momo-cloud', 'synthetic-replacement-user-key')
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'synthetic-replacement-user-key')
})

test('connected startup refuses BYOK provider and credential collisions before any managed write', async t => {
  const profile = { api: 'openai-responses', compat: { supportsDeveloperRole: false }, baseURL: 'https://my.example/v1', apiKeyEnv: 'MY_USER_KEY', models: [{ id: 'mine' }] }
  for (const options of [
    { initialRoutes: { 'momo-cloud-responses': profile }, initialKeys: { MY_USER_KEY: 'synthetic-user-key' } },
    { initialKeys: { MOMO_CLOUD_API_KEY: 'synthetic-user-key' } },
  ]) {
    const f = fixture(t, { ...options, models: [{ id: 'cloud-a', api: 'openai-completions' }, { id: 'cloud-b', api: 'openai-responses' }] })
    await f.start()
    assert.equal(f.routes['momo-cloud'], undefined)
    if (options.initialRoutes) assert.deepEqual(f.routes['momo-cloud-responses'], profile)
    for (const [ref, value] of Object.entries(options.initialKeys)) assert.equal(f.keys[ref], value)
    const result = await f.post('momo-account-refresh')
    assert.equal(result.ok, false); assert.match(result.error.message, /conflicts with an existing provider or credential/)
    assert.equal(f.rt.state.momoAccountRoutes, undefined)
  }
})

test('saved provenance survives restart and only owned routes and credentials are cleaned up', async t => {
  const f = fixture(t); await f.start()
  const marker = f.rt.state.momoAccountRoutes['momo-cloud']
  assert.equal(marker.version, 1); assert.equal(marker.credentialRef, 'MOMO_CLOUD_API_KEY')
  assert.doesNotMatch(JSON.stringify(marker), /fake-local-key/)
  const g = fixture(t, { state: 'signed-out', initialRoutes: f.routes, initialKeys: f.keys, savedRoutes: f.rt.state.momoAccountRoutes })
  await g.start()
  assert.equal(g.routes['momo-cloud'], undefined); assert.equal(g.keys.MOMO_CLOUD_API_KEY, undefined)
  assert.equal(g.routes.own.models[0].id, 'own-model')
})

test('externally replaced managed credentials are preserved and release generic provider ownership', async t => {
  const f = fixture(t); await f.start()
  f.keys.MOMO_CLOUD_API_KEY = 'synthetic-user-replacement'
  await f.post('momo-account-sign-out')
  assert.ok(f.routes['momo-cloud'])
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'synthetic-user-replacement')
  assert.equal(f.rt.isMoMoProvider('momo-cloud'), false)
  assert.equal(f.rt.state.momoAccountRoutes['momo-cloud'], undefined)
})

test('connected refresh detaches an externally replaced credential and leaves the provider editable', async t => {
  const f = fixture(t); await f.start()
  f.keys.MOMO_CLOUD_API_KEY = 'synthetic-user-replacement'
  const result = await f.post('momo-account-refresh')
  assert.equal(result.ok, false); assert.match(result.error.message, /conflicts with an existing provider or credential/)
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'synthetic-user-replacement')
  assert.equal(f.rt.isMoMoProvider('momo-cloud'), false)
  assert.equal(f.rt.state.momoAccountRoutes['momo-cloud'], undefined)
  const row = (await f.rt.providersView()).providers.find(item => item.id === 'momo-cloud')
  assert.equal(row.auth, undefined); assert.equal(row.key.writable, true); assert.equal(row.removable, true)
  await f.rt.setProviderKey('momo-cloud', 'synthetic-user-edited-key')
  assert.equal(f.keys.MOMO_CLOUD_API_KEY, 'synthetic-user-edited-key')
})

test('catalog normalizer drops private fields and refuses conflicting thinking levels', () => {
  assert.deepEqual(accountModels([{ id: 'model', api: 'openai-completions', contextWindow: 5000, reasoningEfforts: { high: 'high' }, input: ['text', 'image', 'audio'], private_key: 'nope' }], ['high']), [{ id: 'model', api: 'openai-completions', contextWindow: 5000, input: ['text', 'image'], reasoningEfforts: { high: 'high' } }])
  assert.throws(() => accountModels([{ id: 'model', api: 'unsupported' }], [])); assert.throws(() => accountModels([{ id: 'model', api: 'openai-responses', reasoningEfforts: { max: 'xhigh', ultra: 'ultra' } }], ['max']))
  assert.doesNotMatch(JSON.stringify(accountStatus({ state: 'connected', account: { id: 1, password: 'secret' }, refresh_token: 'secret' })), /secret/)
})

test('IPC correlates responses, cleans listeners and redacts failures', async () => {
  const ipc = new EventEmitter()
  ipc.send = message => { ipc.emit('message', { type: 'ds-bot:momo-account-response', id: 'different', result: 'ignored' }); ipc.emit('message', { type: 'ds-bot:momo-account-response', id: message.id, result: { state: 'connected' } }) }
  assert.deepEqual(await appMoMoAccountRequest('momo-account:status', {}, ipc), { state: 'connected' }); assert.equal(ipc.listenerCount('message'), 0)
  ipc.send = message => ipc.emit('message', { type: 'ds-bot:momo-account-response', id: message.id, error: { message: 'secret-leak' } })
  await assert.rejects(appMoMoAccountRequest('momo-account:status', {}, ipc), error => !error.message.includes('secret-leak')); assert.equal(ipc.listenerCount('message'), 0)
})

test('local account endpoint preserves safe action codes and supplies fixed text, rejecting both private codes and payloads', async t => {
  const f = fixture(t, { useNativeIPC: true })
  for (const [code, expected, copy] of [
    ['network-error', 'network-error', /Check your network or proxy/],
    ['service-unavailable', 'service-unavailable', /temporarily unavailable/],
    ['authorization-expired', 'authorization-expired', /sign-in request expired/],
    ['secure-storage-unavailable', 'secure-storage-unavailable', /secure storage/],
    ['private-diagnostic', undefined, /could not complete/],
  ]) {
    f.ipc.send = message => f.ipc.emit('message', { type: 'ds-bot:momo-account-response', id: message.id, error: { code, message: 'Private upstream text', details: { access: 'Private credential' } } })
    const result = await f.post('momo-account-sign-in', { intent: 'login' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bot/refused')
    assert.equal(result.error.details.momoAccountCode, expected)
    assert.match(result.error.message, copy)
    assert.doesNotMatch(JSON.stringify(result), /private/i)
  }
})
