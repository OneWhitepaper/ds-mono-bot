// Optional cross-repository driver for New API's TestDesktopNativeClientContract.
// The Go test supplies a disposable server and synthetic browser session on stdin.
import { createMoMoAccount } from '../../src/momo-account.mjs'
import { createMoMoAccountRelay } from '../../src/momo-account-relay.mjs'

const check = (value, message) => { if (!value) throw new Error(message) }
const input = []
for await (const chunk of process.stdin) input.push(chunk)
const config = JSON.parse(Buffer.concat(input))
const issuer = new URL(config.issuer)
const backend = new URL(config.backend)
check(issuer.origin === 'https://momo.example', 'Expected the synthetic issuer')
check(backend.protocol === 'http:' && backend.hostname === '127.0.0.1', 'Expected a local disposable backend')

let stored
let clock = Date.now()
let stage = 'setup'
let account
let relay
const calls = new Map()
// Keep the issuer and browser Origin intact while directing all issuer traffic
// to the Go test server. Loopback callbacks and the native relay use real HTTP.
const fetchBackend = async (input, options = {}) => {
  const url = new URL(input)
  check(url.origin === issuer.origin, 'Unexpected outbound origin')
  calls.set(url.pathname, (calls.get(url.pathname) ?? 0) + 1)
  const local = new URL(url.pathname + url.search, backend)
  return fetch(local, { ...options, redirect: 'error' })
}
const browserRequest = async (path, { method = 'GET', body, origin = issuer.origin } = {}) => {
  const response = await fetchBackend(new URL(path, issuer), { method,
    headers: { authorization: `Bearer ${config.browserAccess}`, ...(origin ? { origin } : {}), 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, payload: await response.json() }
}

try {
  account = await createMoMoAccount({
    store: { supported: () => true, read: async () => stored,
      write: async value => { stored = structuredClone(value) } },
    fetch: fetchBackend, now: () => clock, timeoutMs: 10_000, requestTimeoutMs: 10_000,
  })
  await account.configure({ issuer: issuer.origin })
  stage = 'PKCE sign-in and loopback callback'
  await account.signIn({ openExternal: async href => {
    const page = new URL(href)
    check(page.origin === issuer.origin && page.pathname === '/desktop/authorize', 'Unexpected consent page')
    const requestID = page.searchParams.get('request_id')
    check(Boolean(requestID), 'Missing authorization request')
    const info = await browserRequest(`/api/desktop/authorize/request?request_id=${encodeURIComponent(requestID)}`)
    check(info.status === 200 && info.payload.success && info.payload.data.billing_preference === 'wallet_only', 'Browser request did not load wallet consent')
    const approveBody = { request_id: requestID, approve: true }
    const denied = await browserRequest('/api/desktop/authorize/approve', { method: 'POST', body: approveBody, origin: 'https://untrusted.example' })
    check(denied.status === 403, 'Cross-origin approval was not blocked')
    const approved = await browserRequest('/api/desktop/authorize/approve', { method: 'POST', body: approveBody })
    check(approved.status === 200 && approved.payload.success, 'Browser approval failed')
    const callback = new URL(approved.payload.data.redirect_url)
    check(callback.protocol === 'http:' && callback.hostname === '127.0.0.1' && callback.pathname === '/momo/callback', 'Expected an ephemeral native loopback callback')
    check(callback.searchParams.get('iss') === issuer.origin, 'Callback issuer changed')
    const response = await fetch(callback, { redirect: 'error' })
    check(response.status === 200, 'Native listener rejected the actual backend callback')
  } })
  check(account.status().state === 'connected' && account.status().account.id === config.userID, 'Native identity did not connect')
  check(calls.get('/api/desktop/token') === 1, 'PKCE exchange did not happen exactly once')

  stage = 'account, authorized model catalog and empty ledger'
  const initial = await account.refresh()
  check(initial.account.quota === config.startQuota && initial.billing.preference === 'wallet_only', 'Initial wallet did not match the backend')
  const selectedModel = config.catalogID || config.model
  const catalog = await account.listModelCatalog()
  const models = Array.isArray(catalog) ? catalog : catalog.models
  check(models.some(model => model.id === selectedModel && model.api === 'openai-completions'
    && (!config.catalogID || model.model === config.model)), 'Native catalog omitted the authorized model')
  if (config.catalogID) {
    check(catalog.catalogVersion === 2 && catalog.defaultModelId === selectedModel, 'Published catalog lost its stable default')
  }
  check((await account.usage()).total === 0, 'Disposable ledger was not empty')

  stage = 'single-flight native refresh with real grant rotation'
  const previousRefresh = stored.tokens.refresh
  clock = stored.tokens.expiresAt - 20_000
  await Promise.all([account.refresh(), account.listModels()])
  check(calls.get('/api/desktop/token') === 2 && stored.tokens.refresh !== previousRefresh, 'Concurrent native reads did not rotate one refresh grant')
  const credentials = structuredClone(stored.tokens)
  const safeStatus = JSON.stringify(account.status())
  check(!Object.values(credentials).some(value => typeof value === 'string' && value.length >= 16 && safeStatus.includes(value)), 'Public status exposed a credential')

  stage = 'native relay and incremental upstream stream'
  relay = await createMoMoAccountRelay({ account, fetch: fetchBackend })
  const route = relay.route()
  check(route.secret !== credentials.relay && route.secret !== credentials.access, 'Local relay reused a cloud credential')
  const infer = () => fetch(`${route.baseURL}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${route.secret}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ model: config.catalogID ? `momo-catalog-${selectedModel}` : selectedModel, stream: true, messages: [{ role: 'user', content: 'Synthetic contract prompt' }] }),
  })
  const response = await infer()
  check(response.status === 200 && response.headers.get('x-request-id') === config.requestID, 'Native inference did not reach the authenticated backend')
  check(response.headers.get('content-type')?.includes('text/event-stream'), 'Native relay lost the streaming type')
  const reader = response.body.getReader()
  const first = await reader.read()
  let stream = new TextDecoder().decode(first.value)
  check(!first.done && stream.includes('Synthetic streamed reply') && !stream.includes('[DONE]'), 'Native relay buffered the upstream stream')
  const released = await fetch(new URL('/__contract/release', backend), { method: 'POST' })
  check(released.status === 204, 'Could not finish the controlled upstream stream')
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    stream += new TextDecoder().decode(part.value)
  }
  check(stream.includes('[DONE]'), 'Native relay lost stream completion')
  check(calls.get('/v1/chat/completions') === 1, 'Native relay replayed inference')

  stage = 'wallet debit and actual usage ledger'
  const final = await account.refresh()
  check(final.account.quota === config.startQuota - config.charge, 'Wallet did not deduct the settled quota exactly once')
  const usage = await account.usage()
  check(usage.total === 1 && usage.items.length === 1, 'Usage ledger did not contain exactly one inference')
  const item = usage.items[0]
  check(item.model === config.model && item.quota === config.charge && item.request_id === config.requestID && item.is_stream === true, 'Usage ledger did not match the stream')
  check(usage.summary.used_quota === config.charge && usage.summary.request_count === 1, 'Usage summary did not match the settled request')

  stage = 'native logout and remote grant revocation'
  const signedOut = await account.signOut()
  check(signedOut.state === 'signed-out' && signedOut.remoteRevocationConfirmed === true && !stored.tokens, 'Native logout did not revoke and clear its grant')
  check((await infer()).status === 401, 'Signed-out native relay still accepted inference')
  const accessDenied = await fetchBackend(new URL('/api/desktop/account', issuer), { headers: { authorization: `Bearer ${credentials.access}` } })
  check(accessDenied.status === 401, 'Backend accepted a revoked desktop access grant')
  const relayDenied = await fetchBackend(new URL('/v1/chat/completions', issuer), { method: 'POST',
    headers: { authorization: `Bearer ${credentials.relay}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: config.model, stream: true, messages: [] }) })
  check(relayDenied.status === 401, 'Backend accepted a revoked relay grant')
  const refreshDenied = await fetchBackend(new URL('/api/desktop/token', issuer), { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'momo-desktop', grant_type: 'refresh_token', refresh_token: credentials.refresh }) })
  check(refreshDenied.status === 400 && (await refreshDenied.json()).success === false, 'Backend accepted a revoked refresh grant')
  process.stdout.write(JSON.stringify({ passed: true, nativeSignIn: true, grantRefresh: true, incrementalStream: true,
    walletCharge: config.charge, usageRows: 1, logoutRevoked: true }) + '\n')
} catch {
  // Native and HTTP assertion objects can contain synthetic credentials. Keep
  // subprocess output restricted to the stage and an ordinary failure marker.
  process.stderr.write(`Native contract failed during ${stage}.\n`)
  process.exitCode = 1
} finally {
  await relay?.close()
  account?.close()
}
