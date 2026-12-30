import assert from 'node:assert/strict'
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import Anthropic from '@anthropic-ai/sdk'
import { MOMO_ACCOUNT_ISSUER, createMoMoAccount, momoIssuer } from '../src/momo-account.mjs'
import { createMoMoAccountStore } from '../src/momo-account-store.mjs'
import { createMoMoAccountRelay } from '../src/momo-account-relay.mjs'
import { createMoMoAccountBridge } from '../src/momo-account-bridge.mjs'
import { createProxyBridge } from '../src/proxy-bridge.mjs'
import { momoAccountKey, momoAccountPlaces, momoAccountShellData } from '../src/momo-account-profile.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const access = 'synthetic-access-credential'
const refresh = 'synthetic-refresh-credential'
const relayToken = 'synthetic-relay-credential'
const user = { id: 7, username: 'test-user', display_name: 'Test user', group: 'default', quota: 500000, used_quota: 12 }
const legacyIssuer = 'https://39.107.37.149'

async function fixture(t, options = {}) {
  let saved = options.saved
  let clock = Date.now()
  let start
  let refreshCount = 0
  let revoked = 0
  const changes = []
  const identities = []
  const requests = []
  const behavior = { ...options }
  const store = { supported: () => behavior.storageSupported !== false,
    read: async () => saved ? structuredClone(saved) : undefined,
    write: async value => { if (behavior.failWrite) throw Object.assign(new Error('Synthetic storage failure'), { code: 'secure-storage-unavailable' }); saved = structuredClone(value) } }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks)
    const contentType = req.headers['content-type']
    const body = !rawBody.length ? undefined : contentType?.startsWith('multipart/form-data;')
      ? await new Response(rawBody, { headers: { 'content-type': contentType } }).formData()
      : contentType?.startsWith('application/json') ? JSON.parse(rawBody) : rawBody.toString('utf8')
    const url = new URL(req.url, 'http://127.0.0.1')
    const gatewayPath = url.pathname.startsWith('/v1/') ? url.pathname : req.url
    requests.push({ path: gatewayPath, body, authorization: req.headers.authorization, contentType,
      catalogId: req.headers['x-momo-catalog-id'], catalogMarker: url.searchParams.get('momo_catalog'), beta: url.searchParams.get('beta') })
    const send = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: status === 200, data })) }
    const sendFailure = ({ status, body }) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    if (req.url === '/api/desktop/authorize/start') {
      start = body
      if (behavior.startFailure) return sendFailure(behavior.startFailure)
      return send({ request_id: 'test-authorization', authorization_url: behavior.authorizationUrl ?? `${base}/desktop/authorize?request_id=test-authorization`, expires_in: 300 })
    }
    if (req.url === '/api/desktop/token') {
      if (body.grant_type === 'refresh_token') {
        refreshCount++
        if (behavior.refreshResponse) return sendFailure(behavior.refreshResponse)
        if (behavior.refreshFailure) return send({}, behavior.refreshFailure)
        await behavior.refreshGate?.()
      } else {
        assert.equal(body.code, 'synthetic-one-time-code')
        assert.equal(body.redirect_uri, start.redirect_uri)
        assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), start.code_challenge)
        assert.equal(start.code_challenge_method, 'S256')
        assert.equal(start.client_id, 'momo-desktop')
        if (behavior.exchangeFailure) return sendFailure(behavior.exchangeFailure)
      }
      return send({ token_type: 'Bearer', access_token: access, refresh_token: refresh, relay_token: relayToken,
        issuer: behavior.tokenIssuer ?? base, expires_in: 900, session_id: 'test-session', user: behavior.user ?? user })
    }
    if (req.url === '/api/desktop/revoke') { revoked++; return send({}) }
    if (req.url === '/api/desktop/account') return send({ user: behavior.accountUser ?? user, billing: { preference: 'wallet_only', quota_per_unit: 500000, currency: 'USD' } }, behavior.accountStatus ?? 200)
    if (req.url === '/api/desktop/models' || req.url === '/api/desktop/models?catalog=2') return send(behavior.catalog ?? { models: behavior.models ?? [
      { id: 'configured-chat', name: 'Configured chat', api: 'openai-completions' },
      { id: 'configured-response', name: 'Configured response', api: 'openai-responses', contextWindow: 128000, reasoningEfforts: { high: 'high' } },
      { id: 'configured-claude', api: 'anthropic-messages' },
    ], ...(behavior.imageModels === undefined ? {} : { image_models: behavior.imageModels }) })
    if (req.url.startsWith('/api/desktop/usage')) return send({ items: [{ model: 'configured-chat', quota: 12, request_id: 'request-1' }], total: 1 })
    if (gatewayPath === '/v1/images/generations' || gatewayPath === '/v1/images/edits') {
      assert.equal(req.method, 'POST')
      assert.equal(req.headers.authorization, `Bearer ${relayToken}`)
      assert.equal(req.headers.cookie, undefined)
      assert.equal(req.headers['x-api-key'], undefined)
      if (behavior.imageResponse) return behavior.imageResponse(req, res, sendFailure)
      return sendFailure({ status: 200, body: { data: [{ b64_json: imageData }], private: 'private-provider-debug' } })
    }
    if (req.url.startsWith('/v1/')) {
      assert.equal(req.headers.authorization, `Bearer ${relayToken}`)
      assert.equal(req.headers.cookie, undefined)
      assert.equal(req.headers['x-api-key'], undefined)
      for (const [name, value] of Object.entries(behavior.relayHeaders ?? {})) res.setHeader(name, value)
      if (behavior.relayStatus) return send({}, behavior.relayStatus)
      if (behavior.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'test-stream' })
        res.write('data: {"delta":"first"}\n\n')
        await behavior.stream()
        if (!res.destroyed) res.end('data: [DONE]\n\n')
        return
      }
      return send({ choices: [{ message: { content: 'test reply' } }] })
    }
    return send({}, 404)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const local = `http://127.0.0.1:${server.address().port}`
  const base = behavior.issuer ?? local
  const fetchUpstream = behavior.issuer ? (input, init) => {
    const url = new URL(input)
    assert.equal(url.origin, base)
    return fetch(`${local}${url.pathname}${url.search}`, init)
  } : behavior.fetch
  const client = await createMoMoAccount({ store, allowLoopbackHTTP: true, now: () => clock, timeoutMs: behavior.timeoutMs ?? 2000,
    defaultIssuer: behavior.useDefaultIssuer ? base : behavior.defaultIssuer,
    fetch: fetchUpstream, canUseIdentity: behavior.canUseIdentity, onChange: value => changes.push(value), onIdentityChange: identity => identities.push(identity), requestTimeoutMs: 2000 })
  const callback = async (changes = {}) => {
    const url = new URL(start.redirect_uri)
    url.search = new URLSearchParams({ code: 'synthetic-one-time-code', state: start.state, iss: base, ...changes }).toString()
    return fetch(url)
  }
  const rawCallback = target => new Promise((resolve, reject) => {
    const destination = new URL(start.redirect_uri)
    const req = httpRequest({ host: destination.hostname, port: destination.port, path: target }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject); req.end()
  })
  const login = async (settings = {}) => {
    await client.configure({ issuer: base })
    return client.signIn({ openExternal: async url => {
      assert.equal(new URL(url).origin, base)
      if (settings.before) await settings.before()
      if (!settings.noCallback) await callback(settings.callback)
    } })
  }
  t.after(async () => { client.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return { client, base, login, callback, rawCallback, store, changes, identities, requests, behavior, fetchUpstream,
    advance: value => { clock += value }, read: () => saved, refreshed: () => refreshCount, revoked: () => revoked }
}

test('issuer accepts only a clean HTTPS origin outside explicit loopback test injection', () => {
  assert.equal(momoIssuer('https://models.example.test/'), 'https://models.example.test')
  for (const value of ['http://models.example.test', 'http://127.0.0.1:1234', 'https://user:pass@models.example.test', 'https://models.example.test/path', 'https://models.example.test/?token=x']) {
    assert.throws(() => momoIssuer(value), { code: 'invalid-issuer' })
  }
})

test('a fresh native account can sign in using its trusted default without manual issuer configuration', async t => {
  const f = await fixture(t, { useDefaultIssuer: true })
  assert.equal(f.client.status().state, 'signed-out')
  assert.equal(f.client.status().issuer, f.base)
  assert.equal(f.read(), undefined, 'boot does not overwrite secure storage with an unsigned default')
  await f.client.signIn({ openExternal: async () => { await f.callback() } })
  assert.equal(f.client.status().state, 'connected')
  assert.equal(f.read().issuer, f.base)
})

test('a trusted default preserves a saved issuer and never masks unavailable or corrupt storage', async t => {
  const defaultIssuer = MOMO_ACCOUNT_ISSUER
  const retained = { version: 1, issuer: 'https://retained.example.test' }
  const customPort = { version: 1, issuer: `${legacyIssuer}:9443` }
  for (const [read, expected] of [
    [async () => retained, { state: 'signed-out', issuer: retained.issuer }],
    [async () => customPort, { state: 'signed-out', issuer: customPort.issuer }],
    [async () => { throw new Error('Unavailable storage') }, { state: 'unavailable', issuer: undefined }],
    [async () => ({ version: 1, issuer: 'https://retained.example.test/invalid' }), { state: 'unavailable', issuer: undefined }],
  ]) {
    let writes = 0
    const client = await createMoMoAccount({ defaultIssuer, store: { supported: () => true, read, write: async () => { writes++ } } })
    t.after(() => client.close())
    assert.equal(client.status().state, expected.state)
    assert.equal(client.status().issuer, expected.issuer)
    assert.equal(writes, 0)
    if (expected.state === 'unavailable') assert.equal(client.status().code, 'secure-storage-unavailable')
  }
})

test('a saved legacy account uses the new site and requires fresh same-user authorization', async t => {
  const oldIdentity = { issuer: legacyIssuer, id: user.id }
  const saved = { version: 1, issuer: legacyIssuer, identity: user,
    tokens: { access: 'legacy-synthetic-access', refresh: 'legacy-synthetic-refresh', relay: 'legacy-synthetic-relay', expiresAt: Date.now() + 600_000 } }
  const f = await fixture(t, { saved, issuer: MOMO_ACCOUNT_ISSUER, user: { ...user, id: 8 },
    canUseIdentity: identity => momoAccountKey(identity) === momoAccountKey(oldIdentity) })
  assert.equal(f.client.status().state, 'expired')
  assert.equal(f.client.status().issuer, MOMO_ACCOUNT_ISSUER)
  assert.equal(f.read().issuer, MOMO_ACCOUNT_ISSUER)
  assert.equal(f.read().tokens, undefined)
  assert.equal(momoAccountKey(f.client.identity()), momoAccountKey(oldIdentity))
  await assert.rejects(f.client.relayCredentials(), { code: 'needs-sign-in' })
  await assert.rejects(f.client.listModels(), { code: 'needs-sign-in' })
  assert.equal(f.requests.length, 0)

  const authorize = () => f.client.signIn({ openExternal: async href => {
    assert.equal(new URL(href).origin, MOMO_ACCOUNT_ISSUER)
    assert.equal((await f.callback({ iss: legacyIssuer })).status, 400)
    assert.equal((await f.callback()).status, 200)
  } })
  await assert.rejects(authorize(), { code: 'sign-out-required' })
  assert.equal(f.revoked(), 1)
  assert.equal(f.read().identity.id, user.id)
  assert.equal(f.read().tokens, undefined)

  f.behavior.user = user
  assert.equal((await authorize()).state, 'connected')
  assert.deepEqual(f.identities, [], 'reauthorization keeps the running account profile')
  f.advance(880_000)
  assert.equal((await f.client.relayCredentials()).issuer, MOMO_ACCOUNT_ISSUER)
  assert.equal(f.refreshed(), 1)
  const reopened = await createMoMoAccount({ store: f.store, fetch: f.fetchUpstream })
  t.after(() => reopened.close())
  assert.equal(momoAccountKey(reopened.identity()), momoAccountKey(oldIdentity))
  assert.equal((await reopened.refresh()).account.id, user.id)
  assert.equal((await reopened.listModels()).length, 3)
  assert.equal((await reopened.usage()).total, 1)
  await reopened.open({ page: 'topup' }, href => assert.equal(href, `${MOMO_ACCOUNT_ISSUER}/wallet`))
  const relay = await createMoMoAccountRelay({ account: reopened, fetch: f.fetchUpstream })
  t.after(() => relay.close())
  const { baseURL, secret } = relay.route()
  const reply = await fetch(`${baseURL}/chat/completions`, { method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'configured-chat', messages: [] }) })
  assert.equal(reply.status, 200)
  await reply.json()
  assert.ok(f.requests.some(request => request.path === '/v1/chat/completions'))
})

test('a failed legacy issuer write still blocks stale grants and can be retried', async t => {
  const saved = { version: 1, issuer: legacyIssuer, identity: user,
    tokens: { access, refresh, relay: relayToken, expiresAt: Date.now() + 600_000 } }
  const f = await fixture(t, { saved, issuer: MOMO_ACCOUNT_ISSUER, failWrite: true })
  assert.equal(f.client.status().issuer, MOMO_ACCOUNT_ISSUER)
  assert.equal(f.client.status().state, 'expired')
  assert.equal(f.client.status().code, 'secure-storage-unavailable')
  await assert.rejects(f.client.relayCredentials(), { code: 'needs-sign-in' })
  assert.equal(f.read().issuer, legacyIssuer)
  f.behavior.failWrite = false
  await f.client.signIn({ openExternal: async () => { await f.callback() } })
  assert.equal(f.client.status().state, 'connected')
  assert.equal(f.client.status().code, undefined)
  assert.equal(f.read().issuer, MOMO_ACCOUNT_ISSUER)
})

test('a signed-out legacy site is updated and retains its original local account scope', async t => {
  const f = await fixture(t, { saved: { version: 1, issuer: legacyIssuer }, issuer: MOMO_ACCOUNT_ISSUER })
  assert.equal(f.client.status().state, 'signed-out')
  assert.equal(f.read().issuer, MOMO_ACCOUNT_ISSUER)
  await f.client.signIn({ openExternal: async () => { await f.callback() } })
  assert.equal(momoAccountKey(f.client.identity()), momoAccountKey({ issuer: legacyIssuer, id: user.id }))
  await f.client.signOut()
  assert.deepEqual(f.read(), { version: 1, issuer: MOMO_ACCOUNT_ISSUER, migratedOfficialIssuer: true })
})

test('browser PKCE sign-in yields safe account status, available model protocols and own wallet usage', async t => {
  const f = await fixture(t)
  assert.equal(f.client.status().state, 'unconfigured')
  await f.login()
  assert.equal(f.client.status().state, 'connected')
  assert.equal(f.client.status().account.id, 7)
  assert.deepEqual(f.identities, [{ issuer: f.base, id: 7 }])
  assert.equal((await f.client.listModels()).length, 3)
  assert.equal((await f.client.refresh()).billing.quotaPerUnit, 500000)
  assert.equal((await f.client.usage()).total, 1)
  assert.doesNotMatch(JSON.stringify(f.changes), /synthetic-(access|refresh|relay)|tokens|code_verifier/)
  assert.equal(f.read().tokens.refresh, refresh)
})

function bridgeRequest(bridge, method, body, id = method) {
  return new Promise((resolve, reject) => {
    const requestBody = ['image-generate', 'image-edit'].includes(method) ? { ...body, requestId: id } : body
    if (!bridge.handle({ type: 'ds-bot:momo-account', id, method: `momo-account:${method}`, body: requestBody }, resolve)) {
      reject(new Error(`Image feature bridge did not accept ${method}`))
    }
  })
}

const imageAlias = { id: 'configured-image', name: 'Configured image' }
const imageRequest = { model: imageAlias.id, prompt: 'A yellow flower on paper' }
const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('native cloud image support keeps chat selection separate and confines paid requests to the verified image catalog', async t => {
  const f = await fixture(t, { imageModels: [{ ...imageAlias, key: 'private-provider-debug' }, imageAlias] })
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'signed-out', models: [] })
  await f.login()
  assert.equal((await f.client.listModels()).some(model => model.id === imageAlias.id), false)
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'ready', models: [imageAlias] })
  assert.ok(f.requests.filter(row => row.path.startsWith('/api/desktop/models')).every(row => row.authorization === `Bearer ${access}`))
  const wrong = await bridgeRequest(bridge, 'image-generate', { ...imageRequest, model: 'configured-chat' })
  assert.equal(wrong.error?.code, 'image-model-unavailable')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 0)
  const response = await bridgeRequest(bridge, 'image-generate', { ...imageRequest, n: 100, endpoint: 'https://other.example.test' })
  assert.deepEqual(response.result, { data: imageData })
  assert.doesNotMatch(JSON.stringify(response), /synthetic|private/)
  const paid = f.requests.filter(row => row.path === '/v1/images/generations')
  assert.equal(paid.length, 1)
  assert.deepEqual(paid[0].body, { ...imageRequest, n: 1, response_format: 'b64_json' })
  assert.equal(paid[0].catalogId, undefined)
  assert.equal(paid[0].catalogMarker, null)
  const relay = await createMoMoAccountRelay({ account: f.client })
  t.after(() => relay.close())
  const route = relay.route()
  const responseFromChatRelay = await fetch(`${route.baseURL}/images/generations`, { method: 'POST', headers: { authorization: `Bearer ${route.secret}` }, body: '{}' })
  assert.equal(responseFromChatRelay.status, 404)
  await responseFromChatRelay.body?.cancel()
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 1)
})

test('before first publication the native catalog is empty and cannot resolve a chat or image route', async t => {
  const empty = { catalog_version: 2, revision: 0, models: [], image_models: [] }
  const f = await fixture(t, { catalog: empty })
  await f.login()
  const catalog = await f.client.listModelCatalog()
  assert.equal(catalog.revision, 0)
  assert.deepEqual(catalog.models, [])
  assert.deepEqual(catalog.imageModels, [])
  await assert.rejects(f.client.resolveChatCatalogModel('openai-completions', 'raw-model', f.client.currentGeneration()), { code: 'catalog-model-unavailable' })
  await assert.rejects(f.client.generateImage(imageRequest), { code: 'image-model-unavailable' })
  assert.equal(f.requests.some(row => row.path.startsWith('/v1/')), false)
  for (const extra of [{ default_model_id: 'dangling' }, { models: [{ id: 'route', model: 'raw-model', api: 'openai-completions' }] }]) {
    f.behavior.catalog = { ...empty, ...extra }
    await assert.rejects(f.client.listModels(), { code: 'invalid-response' })
  }
})

test('published cloud selections bind distinct same-model routes without trusting caller header data', async t => {
  const catalog = { catalog_version: 2, revision: 4, default_model_id: 'selected-b', models: [
    { id: 'selected-a', model: 'same-wire-model', name: 'Shared model', api: 'openai-responses', group: 'First' },
    { id: 'selected-b', model: 'same-wire-model', name: 'Shared model', api: 'openai-responses', group: 'Second' },
    { id: 'selected-claude', model: 'anthropic-wire', name: 'Claude', api: 'anthropic-messages' },
  ], image_models: [] }
  const f = await fixture(t, { catalog })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const list = await bridgeRequest(bridge, 'models')
  assert.equal(list.result?.catalogVersion, 2)
  assert.equal(list.result.defaultModelId, 'selected-b')
  assert.deepEqual(list.result.models.map(row => [row.id, row.group]), [['selected-a', 'First'], ['selected-b', 'Second'], ['selected-claude', undefined]])
  assert.ok(f.requests.some(row => row.path === '/api/desktop/models?catalog=2'))
  const local = (await bridgeRequest(bridge, 'route')).result
  const post = (path, model) => fetch(`${local.baseURL}/${path}`, { method: 'POST', body: JSON.stringify({ model, stream: true }),
    headers: { authorization: `Bearer ${local.secret}`, 'content-type': 'application/json', 'x-momo-catalog-id': 'selected-a' } })
  assert.equal((await post('responses', 'momo-catalog-selected-b')).status, 200)
  assert.equal((await post('chat/completions', 'momo-catalog-selected-b')).status, 403)
  assert.equal((await post('responses?momo_catalog=2', 'momo-catalog-selected-b')).status, 404)
  assert.equal((await post('messages?beta=true', 'momo-catalog-selected-claude')).status, 200)
  f.behavior.catalog = { ...catalog, revision: 5, models: [], default_model_id: null }
  assert.deepEqual((await bridgeRequest(bridge, 'models')).result.models, [])
  assert.equal((await post('responses', 'momo-catalog-selected-b')).status, 403)
  assert.deepEqual(f.requests.filter(row => row.path.startsWith('/v1/')).map(row => [row.path, row.catalogId, row.catalogMarker, row.beta, row.body.model, row.body.stream]), [
    ['/v1/responses', 'selected-b', '2', null, 'same-wire-model', true],
    ['/v1/messages', 'selected-claude', '2', 'true', 'anthropic-wire', true],
  ])
})

test('published image selections use their managed route in generation and multipart edits', async t => {
  const f = await fixture(t, { catalog: { catalog_version: 2, revision: 7, models: [], default_image_model_id: 'image-route', image_models: [
    { id: 'image-route', model: 'wire-image', name: 'Published image', group: 'Studio', api: 'image-generation', supports_edits: true },
  ] } })
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  await f.login()
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'ready', catalogVersion: 2, defaultModelId: 'image-route',
    models: [{ id: 'image-route', model: 'wire-image', group: 'Studio', name: 'Published image', supportsEdits: true }] })
  assert.deepEqual((await bridgeRequest(bridge, 'models')).result.imageModels,
    [{ id: 'image-route', model: 'wire-image', group: 'Studio', name: 'Published image', supportsEdits: true }])
  const generate = { ...imageRequest, model: 'image-route', catalogId: true }
  assert.deepEqual((await bridgeRequest(bridge, 'image-generate', generate)).result, { data: imageData })
  assert.deepEqual((await bridgeRequest(bridge, 'image-edit', { ...generate, images: [{ data: imageData, mediaType: 'image/png' }] })).result, { data: imageData })
  const paid = f.requests.filter(row => row.path.startsWith('/v1/images/'))
  assert.deepEqual(paid.map(row => [row.path, row.catalogId, row.catalogMarker, row.body instanceof FormData ? row.body.get('model') : row.body.model]), [
    ['/v1/images/generations', 'image-route', '2', 'wire-image'], ['/v1/images/edits', 'image-route', '2', 'wire-image'],
  ])
})

test('only explicitly marked older cloud references can continue through a curated catalog', async t => {
  const catalog = { catalog_version: 2, revision: 3, models: [
    { id: 'legacy-chat-route', model: 'older-model', name: 'Older Model', api: 'openai-responses', legacy: true },
    { id: 'premium-route', model: 'older-model', name: 'Premium Model', api: 'openai-responses' },
  ], image_models: [
    { id: 'legacy-image-route', model: 'older-image', name: 'Older Image', api: 'image-generation', legacy: true },
    { id: 'older-image', model: 'different-wire', name: 'Premium Image', api: 'image-generation' },
  ] }
  const f = await fixture(t, { catalog })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  await bridgeRequest(bridge, 'models')
  const local = (await bridgeRequest(bridge, 'route')).result
  const callChat = () => fetch(`${local.baseURL}/responses`, { method: 'POST', body: JSON.stringify({ model: 'older-model' }),
    headers: { authorization: `Bearer ${local.secret}`, 'content-type': 'application/json' } })
  const callImage = () => bridgeRequest(bridge, 'image-generate', { ...imageRequest, model: 'older-image' })
  assert.equal((await callChat()).status, 200)
  assert.deepEqual((await callImage()).result, { data: imageData })
  assert.deepEqual((await bridgeRequest(bridge, 'image-generate', { ...imageRequest, model: 'older-image', catalogId: true })).result, { data: imageData })
  f.behavior.catalog = { ...catalog, revision: 4, models: catalog.models.slice(1), image_models: catalog.image_models.slice(1) }
  await bridgeRequest(bridge, 'models')
  assert.equal((await callChat()).status, 403)
  assert.equal((await callImage()).error?.code, 'image-model-unavailable')
  assert.deepEqual(f.requests.filter(row => row.path.startsWith('/v1/')).map(row => row.catalogId),
    ['legacy-chat-route', 'legacy-image-route', 'older-image'])
})

test('cloud edits require the catalog capability and send only bounded multipart image bytes over the relay grant', async t => {
  const generateOnly = { id: 'gpt-image-edit-lookalike', name: 'No edits', supports_edits: 'true' }
  const proxy = await createProxyBridge({ allowLoopbackTargets: true, getPrefs: () => ({ mode: 'direct' }) })
  t.after(() => proxy.close())
  const f = await fixture(t, { fetch: proxy.createFetch(), imageModels: [{ ...imageAlias, supports_edits: true, rawCapability: 'private-debug' }, generateOnly] })
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  await f.login()
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'ready',
    models: [{ ...imageAlias, supportsEdits: true }, { id: generateOnly.id, name: generateOnly.name }] })
  const reference = { data: imageData, mediaType: 'image/png' }
  const request = { ...imageRequest, images: [reference, reference], endpoint: 'https://other.example.test', n: 100 }
  const paid = () => f.requests.filter(row => row.path.startsWith('/v1/images/'))
  assert.equal((await bridgeRequest(bridge, 'image-edit', { ...request, model: generateOnly.id })).error?.code, 'image-edit-unavailable')
  const oversized = size => ({ data: Buffer.concat([Buffer.from(imageData, 'base64'), Buffer.alloc(size * 1024 * 1024)]).toString('base64'), mediaType: 'image/png' })
  const overHalf = oversized(9)
  assert.equal((await bridgeRequest(bridge, 'image-generate', request)).error?.code, 'invalid-request')
  for (const images of [undefined, [], null, {}, Array(5).fill(reference), [oversized(11)], [overHalf, overHalf], [{ ...reference, mediaType: 'image/webp' }], [{ ...reference, data: 'https://example.test/file.png' }]]) {
    assert.equal((await bridgeRequest(bridge, 'image-edit', { ...request, images })).error?.code, 'invalid-request')
  }
  assert.equal(paid().length, 0)
  assert.deepEqual((await bridgeRequest(bridge, 'image-edit', request)).result, { data: imageData })
  assert.equal(paid().length, 1)
  assert.equal(paid()[0].path, '/v1/images/edits')
  assert.match(paid()[0].contentType, /^multipart\/form-data;\s*boundary=/i)
  assert.deepEqual([...new Set(paid()[0].body.keys())].sort(), ['image[]', 'model', 'n', 'prompt', 'response_format'])
  assert.equal(paid()[0].body.get('model'), imageRequest.model)
  assert.equal(paid()[0].body.get('prompt'), imageRequest.prompt)
  assert.equal(paid()[0].body.get('n'), '1')
  assert.equal(paid()[0].body.get('response_format'), 'b64_json')
  const files = paid()[0].body.getAll('image[]')
  assert.equal(files.length, 2)
  for (const file of files) {
    assert.equal(file.type, 'image/png')
    assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), imageData)
  }
  f.behavior.imageResponse = (_req, _res, reply) => reply({ status: 400, body: { error: 'synthetic-provider-debug' } })
  const denied = await bridgeRequest(bridge, 'image-edit', { ...request, images: [reference] })
  assert.equal(denied.error?.code, 'image-generation-failed')
  assert.doesNotMatch(JSON.stringify(denied), /synthetic-provider-debug/)
  assert.equal(paid().length, 2)
  assert.equal(paid()[1].path, '/v1/images/edits')
  assert.equal(paid()[1].body.get('image').type, 'image/png')
})

test('a cancelled paid edit uses only the edit endpoint and cannot be replayed as a generation', { timeout: 3000 }, async t => {
  const f = await fixture(t, { imageModels: [{ ...imageAlias, supports_edits: true }],
    imageResponse: async (_req, res) => new Promise(resolve => res.once('close', resolve)) })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const pending = bridgeRequest(bridge, 'image-edit', { ...imageRequest, images: [{ data: imageData, mediaType: 'image/png' }] }, 'cancel_edit')
  const editCalls = () => f.requests.filter(row => row.path.startsWith('/v1/images/')).map(row => row.path)
  for (let i = 0; i < 100 && editCalls().length === 0; i++) await tick()
  assert.deepEqual(editCalls(), ['/v1/images/edits'])
  assert.deepEqual((await bridgeRequest(bridge, 'image-cancel', { requestId: 'cancel_edit' })).result, { cancelled: true })
  assert.equal((await pending).error?.code, 'cancelled')
  assert.deepEqual(editCalls(), ['/v1/images/edits'])
})

test('cloud image generation refreshes the desktop wallet after the relay settles', { timeout: 3000 }, async t => {
  const f = await fixture(t, { imageModels: [imageAlias] })
  await f.login()
  f.behavior.accountUser = { ...user, quota: user.quota - 12, used_quota: user.used_quota + 12 }
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  assert.deepEqual((await bridgeRequest(bridge, 'image-generate', imageRequest)).result, { data: imageData })
  for (let i = 0; i < 100 && f.client.status().account.usedQuota === user.used_quota; i++) await tick()
  assert.equal(f.client.status().account.quota, user.quota - 12)
  assert.equal(f.client.status().account.usedQuota, user.used_quota + 12)
})

test('an in-flight cloud image call can be cancelled without replay', async t => {
  const f = await fixture(t, { imageModels: [imageAlias], imageResponse: async (_req, res) => new Promise(resolve => res.once('close', resolve)) })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const pending = bridgeRequest(bridge, 'image-generate', imageRequest, 'cancel_me')
  for (let i = 0; i < 100 && !f.requests.some(row => row.path === '/v1/images/generations'); i++) await tick()
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 1)
  assert.equal((await bridgeRequest(bridge, 'image-cancel', { requestId: 'cancel_me' })).result.cancelled, true)
  assert.equal((await pending).error.code, 'cancelled')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 1)
})

test('cloud image cancellation works before account initialization and refuses duplicate requests', { timeout: 3000 }, async t => {
  const f = await fixture(t, { imageModels: [imageAlias] })
  await f.login()
  const account = Promise.withResolvers()
  const bridge = createMoMoAccountBridge({ getAccount: () => account.promise })
  t.after(() => bridge.close())
  const id = 'waiting_for_account'
  const pending = bridgeRequest(bridge, 'image-generate', imageRequest, id)
  assert.equal(bridge.handle({ type: 'ds-bot:momo-account', id, method: 'momo-account:image-generate', body: { ...imageRequest, requestId: id } }, () => {}), false)
  const stopped = await bridgeRequest(bridge, 'image-cancel', { requestId: id })
  assert.deepEqual(stopped.result, { cancelled: true })
  account.resolve(f.client)
  assert.equal((await pending).error.code, 'cancelled')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 0)
})

test('cloud image cancellation stays actionable while reading its inline response', { timeout: 3000 }, async t => {
  const headers = Promise.withResolvers()
  const f = await fixture(t, {
    imageModels: [imageAlias],
    async fetch(url, options) {
      const response = await fetch(url, options)
      if (new URL(url).pathname === '/v1/images/generations') headers.resolve()
      return response
    },
    async imageResponse(_req, res) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"data":[')
      await new Promise(resolve => res.once('close', resolve))
    },
  })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const pending = bridgeRequest(bridge, 'image-generate', imageRequest, 'receiving_image')
  await headers.promise
  await tick()
  assert.deepEqual((await bridgeRequest(bridge, 'image-cancel', { requestId: 'receiving_image' })).result, { cancelled: true })
  assert.equal((await pending).error.code, 'cancelled')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 1)
})

test('signing out interrupts a pending cloud image and revokes the generation grant', { timeout: 3000 }, async t => {
  const started = Promise.withResolvers()
  const f = await fixture(t, {
    imageModels: [imageAlias],
    async imageResponse(_req, res) {
      started.resolve()
      await new Promise(resolve => res.once('close', resolve))
    },
  })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const pending = bridgeRequest(bridge, 'image-generate', imageRequest, 'signed_out')
  await started.promise
  assert.equal((await bridgeRequest(bridge, 'sign-out')).result.state, 'signed-out')
  assert.equal((await pending).error.code, 'authorization-expired')
  assert.equal(f.revoked(), 1)
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 1)
})

test('the desktop reports a gateway without an image catalog separately from one with no image models', async t => {
  const f = await fixture(t)
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'unsupported', models: [] })
  assert.equal((await bridgeRequest(bridge, 'image-generate', imageRequest)).error.code, 'image-model-unavailable')
  f.behavior.imageModels = []
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result, { status: 'ready', models: [] })
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 0)
})

test('cloud image generation reports wallet denials without replay, expiring sign-in, or exposing provider errors', async t => {
  const f = await fixture(t, { imageModels: [imageAlias] })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  for (const status of [402, 403]) {
    f.behavior.imageResponse = (_req, _res, send) => send({ status, body: { error: { code: 'insufficient_user_quota', message: 'private-provider-debug' } } })
    const response = await bridgeRequest(bridge, 'image-generate', imageRequest)
    assert.equal(response.error?.code, 'insufficient-balance')
    assert.doesNotMatch(JSON.stringify(response), /private-provider-debug/)
  }
  assert.equal(f.client.status().state, 'connected')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 2)
})

test('a revoked image model cannot be billed even after appearing in the catalog', async t => {
  const f = await fixture(t, { imageModels: [imageAlias] })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  assert.deepEqual((await bridgeRequest(bridge, 'image-models')).result?.models, [imageAlias])
  f.behavior.imageModels = []
  const response = await bridgeRequest(bridge, 'image-generate', imageRequest)
  assert.equal(response.error?.code, 'image-model-unavailable')
  assert.equal(f.requests.filter(row => row.path === '/v1/images/generations').length, 0)
})

test('the desktop keeps image input declarations specific to each authorized chat route', async t => {
  const models = [
    { id: 'gpt-6.2-sol', api: 'openai-completions', inputModalities: ['image', 'audio', 'text', 'image'] },
    { id: 'gpt-6.2-sol', api: 'openai-responses', inputModalities: ['text'], input_modalities: ['text', 'image'] },
    { id: 'future-vision-alias', api: 'anthropic-messages', input_modalities: ['text', 'image'] },
    { id: 'gpt-image-input-unknown', api: 'openai-completions' },
    { id: 'audio-only', api: 'openai-responses', inputModalities: ['audio'] },
  ]
  const f = await fixture(t, { models })
  await f.login()
  const bridge = createMoMoAccountBridge({ getAccount: async () => f.client })
  t.after(() => bridge.close())
  const { result } = await bridgeRequest(bridge, 'models')
  assert.deepEqual(result.map(({ id, api, inputModalities }) => [id, api, inputModalities]), [
    ['gpt-6.2-sol', 'openai-completions', ['text', 'image']],
    ['gpt-6.2-sol', 'openai-responses', ['text']],
    ['future-vision-alias', 'anthropic-messages', ['text', 'image']],
    ['gpt-image-input-unknown', 'openai-completions', undefined],
    ['audio-only', 'openai-responses', undefined],
  ])
})

test('the desktop catalog passes only the announced Anthropic adaptive thinking flag', async t => {
  const reasoningEfforts = { low: 'low', xhigh: 'xhigh', max: 'max' }
  const compat = { forceAdaptiveThinking: true, supportsTemperature: false }
  const models = [
    { id: 'claude-fable-5-2', api: 'anthropic-messages', reasoningEfforts, compat },
    { id: 'claude-fable-5-2', api: 'openai-completions', reasoningEfforts, compat },
    { id: 'claude-fable-5-2', api: 'openai-responses', reasoningEfforts, compat },
    { id: 'legacy-claude', api: 'anthropic-messages', compat: { forceAdaptiveThinking: 'true' } },
    { id: 'manual-claude', api: 'anthropic-messages', compat: { forceAdaptiveThinking: false } },
  ]
  const f = await fixture(t, { models })
  await f.login()
  const catalog = await f.client.listModels()
  assert.deepEqual(catalog.map(model => model.compat), [{ forceAdaptiveThinking: true }, undefined, undefined, undefined, undefined])
  assert.deepEqual(catalog.slice(0, 3).map(model => model.reasoningEfforts), [reasoningEfforts, reasoningEfforts, reasoningEfforts])
})

test('callback rejects wrong state or issuer without consuming the valid attempt', async t => {
  const f = await fixture(t)
  await f.login({ before: async () => {
    assert.equal(await f.rawCallback('//['), 400)
    assert.equal((await f.callback({ state: 'wrong-state' })).status, 400)
    assert.equal((await f.callback({ iss: 'https://other.example.test' })).status, 400)
  } })
  assert.equal(f.client.status().state, 'connected')
})

test('cancel, deadline, malicious authorization URL and token issuer cannot establish an account', async t => {
  for (const options of [{ authorizationUrl: 'https://evil.example.test/desktop/authorize?request_id=x' }, { tokenIssuer: 'https://other.example.test' }, { timeoutMs: 30 }]) {
    await t.test(JSON.stringify(options), async t => {
      const f = await fixture(t, options)
      await assert.rejects(f.login(options.timeoutMs ? { noCallback: true } : {}))
      assert.equal(f.client.status().state, 'signed-out')
      assert.equal(f.read().tokens, undefined)
    })
  }
  const f = await fixture(t)
  await f.client.configure({ issuer: f.base })
  const task = f.client.signIn({ openExternal: async () => { f.client.cancel() } })
  await assert.rejects(task, { code: 'cancelled' })
})

test('concurrent expired calls rotate once; failed credentials expire and logout revokes the device', async t => {
  const f = await fixture(t)
  await f.login()
  f.advance(900000)
  await Promise.all([f.client.listModels(), f.client.refresh(), f.client.usage()])
  assert.equal(f.refreshed(), 1)
  await f.client.signOut()
  assert.equal(f.revoked(), 1)
  assert.equal(f.read().tokens, undefined)
  assert.equal(f.client.identity(), undefined)
  assert.deepEqual(f.identities.at(-1), undefined)
  await assert.rejects(f.client.relayCredentials(), { code: 'needs-sign-in' })
  const g = await fixture(t, { refreshFailure: 401 })
  await g.login(); g.advance(900000)
  await assert.rejects(g.client.listModels())
  assert.equal(g.client.status().state, 'expired')
  assert.equal(g.client.identity().id, 7)
})

test('sign-in distinguishes an upstream outage, rate limit and rejected or expired authorization', async t => {
  const cases = [
    { stage: 'startFailure', response: { status: 502, body: '<html>Private gateway details</html>' }, code: 'service-unavailable' },
    { stage: 'startFailure', response: { status: 429, body: 'Too many requests' }, code: 'rate-limited' },
    { stage: 'exchangeFailure', response: { status: 400, body: { success: false, code: 'DESKTOP_AUTH_INVALID', error: 'invalid_grant', message: 'Private grant details' } }, code: 'authorization-failed' },
    { stage: 'exchangeFailure', response: { status: 400, body: { success: false, code: 'DESKTOP_AUTH_EXPIRED', error: 'invalid_grant' } }, code: 'authorization-expired' },
    { stage: 'exchangeFailure', response: { status: 429, body: { success: false, code: 'DESKTOP_SESSION_LIMIT', error: 'invalid_grant' } }, code: 'device-limit' },
  ]
  for (const { stage, response, code } of cases) await t.test(code, async t => {
    const f = await fixture(t, { [stage]: response })
    await assert.rejects(f.login(), error => error.code === code && !error.message.includes('Private'))
    assert.equal(f.client.status().state, 'signed-out')
    assert.equal(f.requests.filter(r => r.path === '/api/desktop/authorize/start').length, 1)
    assert.equal(f.requests.filter(r => r.path === '/api/desktop/token').length, stage === 'exchangeFailure' ? 1 : 0)
  })
})

test('a transient gateway or response-stream failure does not clear an expired access session before retry', async t => {
  const cases = [
    { code: 'service-unavailable', behavior: { refreshResponse: { status: 503, body: '<html>Service unavailable</html>' } } },
    { code: 'network-error', behavior: {} },
  ]
  for (const { code, behavior } of cases) await t.test(code, async t => {
    let disconnect = false
    const f = await fixture(t, { ...behavior, fetch: (url, init) => {
      if (!disconnect || !url.endsWith('/api/desktop/token')) return fetch(url, init)
      return new Response(new ReadableStream({ start(stream) { stream.error(new TypeError('Private connection detail')) } }))
    } })
    await f.login(); f.advance(900000)
    disconnect = code === 'network-error'
    await assert.rejects(f.client.refresh(), error => error.code === code && !error.message.includes('Private'))
    assert.equal(f.client.status().state, 'unavailable')
    assert.equal(f.read().tokens.refresh, refresh)
    disconnect = false
    delete f.behavior.refreshResponse
    assert.equal((await f.client.refresh()).state, 'connected')
  })
})

test('transport errors, browser failure, expired sign-in and explicit cancel remain distinct', async t => {
  const offline = await fixture(t, { fetch: async () => { throw new TypeError('Private proxy URL') } })
  await assert.rejects(offline.login(), { code: 'network-error' })
  const browser = await fixture(t)
  await assert.rejects(browser.login({ before: () => { throw new Error('Private browser detail') } }), { code: 'browser-unavailable' })
  const expired = await fixture(t, { timeoutMs: 30 })
  await assert.rejects(expired.login({ noCallback: true }), { code: 'authorization-expired' })
  const cancelled = await fixture(t)
  await assert.rejects(cancelled.login({ before: () => cancelled.client.cancel(), noCallback: true }), { code: 'cancelled' })
})

test('revoked account remains expired in its own identity after restart until explicit sign-out', async t => {
  const f = await fixture(t, { accountStatus: 401 })
  await f.login()
  await assert.rejects(f.client.refresh(), { code: 'needs-sign-in' })
  assert.equal(f.client.status().state, 'expired')
  assert.equal(f.read().tokens, undefined)
  f.client.close()

  const restarted = await createMoMoAccount({ store: f.store, allowLoopbackHTTP: true })
  t.after(() => restarted.close())
  assert.equal(restarted.status().state, 'expired')
  assert.deepEqual(restarted.identity(), { issuer: f.base, id: 7 })
  const requests = f.requests.length
  await assert.rejects(restarted.relayCredentials(), { code: 'needs-sign-in' })
  await assert.rejects(restarted.listModels(), { code: 'needs-sign-in' })
  assert.equal(f.requests.length, requests)

  await restarted.signOut()
  const signedOut = await createMoMoAccount({ store: f.store, allowLoopbackHTTP: true })
  t.after(() => signedOut.close())
  assert.equal(signedOut.status().state, 'signed-out')
  assert.equal(signedOut.identity(), undefined)
})

test('refresh that arrives after logout cannot restore revoked credentials', async t => {
  let release
  let reached
  const entered = new Promise(resolve => { reached = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const f = await fixture(t, { refreshGate: async () => { reached(); await gate } })
  await f.login(); f.advance(900000)
  const pending = f.client.listModels()
  await entered
  await f.client.signOut()
  release()
  await assert.rejects(pending)
  assert.equal(f.read().tokens, undefined)
})

test('local relay enforces host, origin, key and path; preserves streamed bytes without replay', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = await fixture(t, { stream: () => gate })
  await f.login()
  const relay = await createMoMoAccountRelay({ account: f.client })
  t.after(() => relay.close())
  const route = relay.route()
  const headers = { authorization: `Bearer ${route.secret}`, 'content-type': 'application/json' }
  assert.equal((await fetch(`${route.baseURL}/responses`, { method: 'POST', body: '{}', headers: { ...headers, origin: 'https://evil.example.test' } })).status, 401)
  assert.equal((await fetch(`${route.baseURL}/responses`, { method: 'POST', body: '{}', headers: { ...headers, authorization: 'Bearer wrong' } })).status, 401)
  assert.equal((await fetch(`${route.baseURL}/admin`, { headers })).status, 404)
  const response = await fetch(`${route.baseURL}/responses`, { method: 'POST', headers: { ...headers, cookie: 'private=must-not-forward' }, body: '{"model":"configured-response","stream":true}' })
  const reader = response.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/)
  release()
  assert.match(new TextDecoder().decode((await reader.read()).value), /DONE/)
  assert.equal(f.requests.filter(r => r.path === '/v1/responses').length, 1)
  assert.equal(response.headers.get('x-request-id'), 'test-stream')
})

test('logout aborts active relay streams and no subsequent request uses new credentials', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = await fixture(t, { stream: () => gate })
  await f.login()
  const relay = await createMoMoAccountRelay({ account: f.client })
  t.after(async () => { release(); await relay.close() })
  const route = relay.route()
  const headers = { authorization: `Bearer ${route.secret}`, 'content-type': 'application/json' }
  const response = await fetch(`${route.baseURL}/chat/completions`, { method: 'POST', headers, body: '{}' })
  const reader = response.body.getReader()
  await reader.read()
  await f.client.signOut()
  await assert.rejects(reader.read())
  assert.equal((await fetch(`${route.baseURL}/responses`, { method: 'POST', headers, body: '{}' })).status, 401)
})

test('relay normalizes New API request IDs and only exposes valid diagnostic headers', async t => {
  const cases = [
    { name: 'production header', headers: { 'x-oneapi-request-id': 'newapi-ledger-request' }, expected: 'newapi-ledger-request' },
    { name: 'standard header', headers: { 'x-request-id': 'standard-request' }, expected: 'standard-request' },
    { name: 'standard header takes precedence', headers: { 'x-request-id': 'standard-request', 'x-oneapi-request-id': 'newapi-ledger-request' }, expected: 'standard-request' },
    { name: 'invalid standard header falls back', headers: { 'x-request-id': 'invalid request', 'x-oneapi-request-id': 'newapi-ledger-request' }, expected: 'newapi-ledger-request' },
    { name: 'spaces are refused', headers: { 'x-oneapi-request-id': 'invalid request' }, expected: null },
    { name: 'non-ASCII is refused', headers: { 'x-oneapi-request-id': '\u00e9' }, expected: null },
    { name: 'long values are refused', headers: { 'x-oneapi-request-id': 'x'.repeat(201) }, expected: null },
    { name: 'maximum valid length', headers: { 'x-oneapi-request-id': 'x'.repeat(200) }, expected: 'x'.repeat(200) },
  ]
  for (const row of cases) await t.test(row.name, async subtest => {
    const f = await fixture(subtest, { relayHeaders: { ...row.headers, 'x-private-diagnostic': 'not-forwarded' } })
    await f.login()
    const relay = await createMoMoAccountRelay({ account: f.client })
    subtest.after(() => relay.close())
    const route = relay.route()
    const response = await fetch(`${route.baseURL}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${route.secret}` }, body: '{}' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-request-id'), row.expected)
    assert.equal(response.headers.get('x-private-diagnostic'), null)
    await response.text()
  })
})

test('Anthropic local API-key authentication is scoped to messages and replaced before forwarding', async t => {
  const f = await fixture(t)
  await f.login()
  const relay = await createMoMoAccountRelay({ account: f.client })
  t.after(() => relay.close())
  const route = relay.route()
  const call = (path, extra = {}) => fetch(`${route.baseURL}/${path}`, { method: 'POST', headers: { 'x-api-key': route.secret, 'anthropic-version': '2023-06-01', ...extra }, body: '{}' })
  assert.equal((await call('messages?beta=true')).status, 200)
  assert.equal((await call('messages', { authorization: 'Bearer conflicting' })).status, 401)
  assert.equal((await call('responses')).status, 401)
  assert.equal((await call('messages?beta=true&beta=true')).status, 404)
  const sdk = new Anthropic({ apiKey: route.secret, authToken: null, baseURL: new URL(route.baseURL).origin, maxRetries: 0 })
  await sdk.beta.messages.create({ model: 'configured-claude', max_tokens: 30, messages: [{ role: 'user', content: 'Synthetic test' }] })
  const forwarded = f.requests.filter(row => row.path === '/v1/messages')
  assert.equal(forwarded.length, 2)
  assert.ok(forwarded.every(row => row.beta === 'true' && row.catalogMarker === null && row.catalogId === undefined))
})

test('wallet or model denial preserves authentication, while proven remote session revocation expires it', async t => {
  const f = await fixture(t, { relayStatus: 403 })
  await f.login()
  const relay = await createMoMoAccountRelay({ account: f.client })
  t.after(() => relay.close())
  const route = relay.route()
  const invoke = () => fetch(`${route.baseURL}/responses`, { method: 'POST', headers: { authorization: `Bearer ${route.secret}` }, body: '{}' })
  const denied = await invoke()
  assert.equal(denied.status, 403)
  await denied.text()
  for (let i = 0; i < 100 && !f.requests.some(row => row.path === '/api/desktop/account'); i++) await tick()
  assert.equal(f.client.status().state, 'connected')
  assert.equal(f.read().tokens.refresh, refresh)
  assert.equal(f.requests.filter(row => row.path === '/v1/responses').length, 1)
  f.behavior.accountStatus = 401
  const revoked = await invoke()
  assert.equal(revoked.status, 403)
  await revoked.text()
  for (let i = 0; i < 100 && f.client.status().state !== 'expired'; i++) await tick()
  assert.equal(f.client.status().state, 'expired')
  assert.equal(f.read().tokens, undefined)
})

test('failed secure persistence revokes a newly issued grant rather than leaving an orphan device', async t => {
  const f = await fixture(t)
  await assert.rejects(f.login({ before: () => { f.behavior.failWrite = true } }), { code: 'secure-storage-unavailable' })
  assert.equal(f.revoked(), 1)
  assert.equal(f.read().tokens, undefined)
  assert.equal(f.client.status().state, 'signed-out')
})

test('native bridge only accepts allowlisted methods and redacts exception data', async () => {
  let code = 'private-diagnostic'
  const bridge = createMoMoAccountBridge({ getAccount: async () => ({ status: () => ({ state: 'signed-out' }), close() {},
    refresh() { throw Object.assign(new Error(`private ${access}`), { code }) } }) })
  assert.equal(bridge.handle({ type: 'ds-bot:momo-account', id: '1', method: 'momo-account:admin' }, () => {}), false)
  const invoke = id => new Promise(resolve => bridge.handle({ type: 'ds-bot:momo-account', id, method: 'momo-account:refresh' }, resolve))
  const response = await invoke('2')
  assert.equal(response.error.code, 'request-failed')
  assert.equal(response.error.state, 'signed-out')
  assert.doesNotMatch(JSON.stringify(response), /synthetic|private/)
  code = 'network-error'
  const network = await invoke('3')
  assert.equal(network.error.code, 'network-error')
  assert.doesNotMatch(JSON.stringify(network), /synthetic|private/)
  await bridge.close()
})

test('issuer and stable ID isolate local profiles, workspaces and credential stores', () => {
  const base = { dataDir: '/local/data', workspace: '/local/work' }
  const a = { issuer: 'https://one.example.test', id: 7 }
  const b = { issuer: 'https://two.example.test', id: 7 }
  assert.deepEqual(momoAccountPlaces(base), base)
  assert.notEqual(momoAccountKey(a), momoAccountKey(b))
  assert.notEqual(momoAccountPlaces(base, a).dataDir, momoAccountPlaces(base, b).dataDir)
  assert.ok(relative(base.workspace, momoAccountPlaces(base, a).workspace).startsWith('..'), 'cloud files are outside the restored guest workspace')
  assert.notEqual(momoAccountShellData('/shell', a), momoAccountShellData('/shell', { ...a, id: 8 }))
})

test('account store encrypts, writes atomically and refuses insecure storage or damaged records', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'momo-account-store-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const key = randomBytes(32)
  const storage = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString(value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
      const data = Buffer.concat([cipher.update(value), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), data])
    }, decryptString(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12)); cipher.setAuthTag(value.subarray(12, 28))
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString()
    } }
  const store = createMoMoAccountStore({ userData: dir, safeStorage: storage })
  assert.equal(await store.read(), undefined)
  const value = { version: 1, issuer: 'https://example.test', tokens: { refresh } }
  await store.write(value)
  assert.deepEqual(await store.read(), value)
  const file = join(dir, 'momo-account.enc')
  assert.doesNotMatch((await fs.readFile(file)).toString(), /synthetic-refresh/)
  assert.equal((await fs.readdir(dir)).length, 1)
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
  const insecure = createMoMoAccountStore({ userData: dir, safeStorage: { ...storage, getSelectedStorageBackend: () => 'basic_text' }, platform: 'linux' })
  await assert.rejects(insecure.write(value), { code: 'secure-storage-unavailable' })
  await fs.writeFile(file, 'damaged')
  await assert.rejects(store.read(), { code: 'secure-storage-unavailable' })
})
