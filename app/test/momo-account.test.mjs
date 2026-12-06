import assert from 'node:assert/strict'
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import Anthropic from '@anthropic-ai/sdk'
import { createMoMoAccount, momoIssuer } from '../src/momo-account.mjs'
import { createMoMoAccountStore } from '../src/momo-account-store.mjs'
import { createMoMoAccountRelay } from '../src/momo-account-relay.mjs'
import { createMoMoAccountBridge } from '../src/momo-account-bridge.mjs'
import { momoAccountKey, momoAccountPlaces, momoAccountShellData } from '../src/momo-account-profile.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const access = 'synthetic-access-credential'
const refresh = 'synthetic-refresh-credential'
const relayToken = 'synthetic-relay-credential'
const user = { id: 7, username: 'test-user', display_name: 'Test user', group: 'default', quota: 500000, used_quota: 12 }

async function fixture(t, options = {}) {
  let saved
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
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
    requests.push({ path: req.url, body, authorization: req.headers.authorization })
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
    if (req.url === '/api/desktop/account') return send({ user, billing: { preference: 'wallet_only', quota_per_unit: 500000, currency: 'USD' } }, behavior.accountStatus ?? 200)
    if (req.url === '/api/desktop/models') return send({ models: behavior.models ?? [
      { id: 'configured-chat', name: 'Configured chat', api: 'openai-completions' },
      { id: 'configured-response', name: 'Configured response', api: 'openai-responses', contextWindow: 128000, reasoningEfforts: { high: 'high' } },
      { id: 'configured-claude', api: 'anthropic-messages' },
    ] })
    if (req.url.startsWith('/api/desktop/usage')) return send({ items: [{ model: 'configured-chat', quota: 12, request_id: 'request-1' }], total: 1 })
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
  const base = `http://127.0.0.1:${server.address().port}`
  const client = await createMoMoAccount({ store, allowLoopbackHTTP: true, now: () => clock, timeoutMs: behavior.timeoutMs ?? 2000,
    defaultIssuer: behavior.useDefaultIssuer ? base : behavior.defaultIssuer,
    fetch: behavior.fetch, onChange: value => changes.push(value), onIdentityChange: identity => identities.push(identity), requestTimeoutMs: 2000 })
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
  return { client, base, login, callback, rawCallback, store, changes, identities, requests, behavior,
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
  const defaultIssuer = 'https://models.example.test'
  const retained = { version: 1, issuer: 'https://retained.example.test' }
  for (const [read, expected] of [
    [async () => retained, { state: 'signed-out', issuer: retained.issuer }],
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
  assert.equal(f.requests.filter(row => row.path === '/v1/messages?beta=true').length, 2)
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
