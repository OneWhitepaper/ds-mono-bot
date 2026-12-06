import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { createMoMoAccountStore } from './momo-account-store.mjs'

const CLIENT = 'momo-desktop'
const random = () => randomBytes(32).toString('base64url')
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
  && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const fail = code => Object.assign(new Error('MoMo account request could not complete. Check the connection and sign-in status.'), { code })
const text = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) : ''

export function momoIssuer(value, { allowLoopbackHTTP = false } = {}) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw fail('invalid-issuer')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || (url.protocol !== 'https:' && !(allowLoopbackHTTP && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw fail('invalid-issuer')
  return url.origin
}

function safeUser(user) {
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw fail('invalid-response')
  return { id: user.id, username: text(user.username), displayName: text(user.display_name ?? user.displayName), group: text(user.group),
    quota: Number.isFinite(user.quota) ? user.quota : 0, usedQuota: Number.isFinite(user.used_quota ?? user.usedQuota) ? (user.used_quota ?? user.usedQuota) : 0 }
}

export async function createMoMoAccount({ userData, safeStorage, store: suppliedStore, platform, mockKeychain,
  defaultIssuer,
  fetch: fetcher = globalThis.fetch, now = Date.now, timeoutMs = 300_000, requestTimeoutMs = 30_000,
  allowLoopbackHTTP = false, onChange = () => {}, onIdentityChange = async () => {},
  canUseIdentity = () => true,
}) {
  const store = suppliedStore ?? createMoMoAccountStore({ userData, safeStorage, platform, mockKeychain })
  const issuerOf = value => momoIssuer(value, { allowLoopbackHTTP })
  let record
  let storageError = false
  try {
    record = await store.read()
    if (record) {
      record.issuer = issuerOf(record.issuer)
      if (record.identity) record.identity = safeUser(record.identity)
      if (record.tokens && (!record.identity || !['access', 'refresh', 'relay'].every(k => typeof record.tokens[k] === 'string' && record.tokens[k])
        || !Number.isFinite(record.tokens.expiresAt))) throw fail('invalid-response')
    }
  } catch { record = undefined; storageError = true }
  if (!record && !storageError && defaultIssuer !== undefined) record = { version: 1, issuer: issuerOf(defaultIssuer) }
  let state = storageError ? 'unavailable' : record?.tokens ? (record.tokens.expiresAt > now() ? 'connected' : 'expired')
    : record?.identity ? 'expired' : record?.issuer ? 'signed-out' : 'unconfigured'
  let generation = 0
  let pendingRefresh
  let activeLogin
  let signingOut = false
  let accountInfo
  let remoteRevocationConfirmed
  let closed = false
  const listeners = new Set()
  const status = () => ({ state, configured: Boolean(record?.issuer), issuer: record?.issuer,
    ...(record?.identity ? { account: { ...record.identity } } : {}), ...(accountInfo?.billing ? { billing: { ...accountInfo.billing } } : {}),
    ...(typeof remoteRevocationConfirmed === 'boolean' ? { remoteRevocationConfirmed } : {}),
    ...(storageError ? { code: 'secure-storage-unavailable' } : {}) })
  const publish = () => { const value = status(); onChange(value); for (const listener of listeners) listener(value) }
  const invalidate = () => { generation++; for (const listener of listeners) listener({ state: 'invalidating' }) }
  let writes = Promise.resolve()
  const save = (next, mine = generation) => {
    const result = writes.then(async () => {
      if (mine !== generation || closed) throw fail('cancelled')
      await store.write(next)
      if (mine !== generation || closed) throw fail('cancelled')
      record = next
    })
    writes = result.catch(() => {})
    return result
  }
  const request = async (issuer, path, { method = 'GET', body, token, signal } = {}) => {
    const timeout = AbortSignal.timeout(requestTimeoutMs)
    const connectionFailure = () => fail(signal?.aborted ? 'cancelled' : timeout.aborted ? 'network-timeout' : 'network-error')
    let response
    try {
      response = await fetcher(`${issuer}${path}`, { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    } catch { throw connectionFailure() }
    if (response.status >= 500) {
      void response.body?.cancel().catch(() => {})
      throw fail('service-unavailable')
    }
    let envelope
    try { envelope = await response.json() } catch (error) {
      if (response.status === 429) throw fail('rate-limited')
      throw error?.name === 'SyntaxError' ? fail('invalid-response') : connectionFailure()
    }
    if (!response.ok || envelope?.success !== true) {
      if (response.status === 429) throw fail(envelope?.code === 'DESKTOP_SESSION_LIMIT' ? 'device-limit' : 'rate-limited')
      const unauthorized = response.status === 401 || response.status === 403
      const invalidGrant = response.status === 400 && ['invalid_grant', 'refresh_token_reused'].includes(envelope?.error)
      const error = fail(unauthorized || (invalidGrant && body?.grant_type === 'refresh_token') ? 'needs-sign-in'
        : invalidGrant ? (envelope.code === 'DESKTOP_AUTH_EXPIRED' ? 'authorization-expired' : 'authorization-failed') : 'request-failed')
      error.terminal = unauthorized || invalidGrant
      throw error
    }
    if (envelope.data === undefined) throw fail('invalid-response')
    return envelope.data
  }
  const tokenRecord = (data, issuer) => {
    if (data?.issuer !== issuer || !['access_token', 'refresh_token', 'relay_token'].every(k => typeof data[k] === 'string' && data[k].length >= 16)
      || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || data.expires_in > 86400 || data.token_type?.toLowerCase() !== 'bearer') throw fail('invalid-response')
    return { version: 1, issuer, identity: safeUser(data.user), tokens: { access: data.access_token, refresh: data.refresh_token, relay: data.relay_token,
      expiresAt: now() + data.expires_in * 1000, sessionId: text(data.session_id) } }
  }
  const expire = async () => {
    invalidate()
    state = 'expired'
    if (record) {
      record = { ...record, tokens: undefined }
      await save(record).catch(() => { storageError = true })
    }
    publish()
  }
  const credentials = async () => {
    if (closed || signingOut || activeLogin || !record?.tokens) throw fail('needs-sign-in')
    if (record.tokens.expiresAt > now() + 30_000) return { ...record.tokens, issuer: record.issuer, generation }
    if (!pendingRefresh) {
      const mine = generation
      const previous = record
      pendingRefresh = (async () => {
        try {
          const data = await request(previous.issuer, '/api/desktop/token', { method: 'POST', body: { client_id: CLIENT, grant_type: 'refresh_token', refresh_token: previous.tokens.refresh } })
          if (mine !== generation || signingOut || closed) throw fail('cancelled')
          const next = tokenRecord(data, previous.issuer)
          if (next.identity.id !== previous.identity.id) throw fail('invalid-response')
          try { await save(next, mine) } catch (error) {
            await request(next.issuer, '/api/desktop/revoke', { method: 'POST', token: next.tokens.access,
              body: { client_id: CLIENT, refresh_token: next.tokens.refresh } }).catch(() => {})
            throw error
          }
          state = 'connected'
          publish()
        } catch (error) {
          if (mine === generation) {
            if (error.terminal || error.code === 'invalid-response' || error.code === 'secure-storage-unavailable') await expire()
            else { state = 'unavailable'; publish() }
          }
          throw error
        } finally { pendingRefresh = undefined }
      })()
    }
    await pendingRefresh
    return credentials()
  }
  const authorized = async (path, options) => {
    const auth = await credentials()
    try {
      const data = await request(auth.issuer, path, { ...options, token: auth.access })
      if (generation !== auth.generation || closed) throw fail('cancelled')
      return data
    } catch (error) { if (error.terminal && generation === auth.generation) await expire(); throw error }
  }
  return {
    status,
    identity: () => record?.identity ? { issuer: record.issuer, id: record.identity.id } : undefined,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async configure({ issuer }) {
      if (activeLogin || record?.identity || signingOut || closed) throw fail('sign-out-required')
      const canonical = issuerOf(issuer)
      await save({ version: 1, issuer: canonical })
      storageError = false; remoteRevocationConfirmed = undefined; state = 'signed-out'; accountInfo = undefined; publish()
      return status()
    },
    async signIn({ openExternal, signal, intent = 'login' }) {
      if (!record?.issuer) throw fail('unconfigured')
      if (activeLogin || record.tokens || signingOut || closed) throw fail('sign-out-required')
      if (!store.supported()) throw fail('secure-storage-unavailable')
      const issuer = record.issuer
      const previousIdentity = record.identity
      const mine = generation
      const controller = new AbortController()
      activeLogin = controller
      const deadline = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])])
      let server
      let finish
      let rejectCallback
      const callback = new Promise((resolve, reject) => { finish = resolve; rejectCallback = reject })
      callback.catch(() => {})
      const stateValue = random()
      const verifier = random()
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const abortProblem = () => fail(deadline.aborted && !controller.signal.aborted && !signal?.aborted ? 'authorization-expired' : 'cancelled')
      const aborted = () => rejectCallback(abortProblem())
      combined.addEventListener('abort', aborted, { once: true })
      try {
        state = 'authorizing'; publish()
        server = createServer((req, res) => {
          res.setHeader('cache-control', 'no-store')
          res.setHeader('referrer-policy', 'no-referrer')
          res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
          const host = `127.0.0.1:${server.address().port}`
          let url
          try { url = new URL(req.url ?? '/', `http://${host}`) }
          catch { res.writeHead(400); res.end('Invalid sign-in callback.'); return }
          const params = url.searchParams
          if (req.method !== 'GET' || req.headers.host !== host || url.pathname !== '/momo/callback'
            || !same(params.get('state'), stateValue) || params.getAll('state').length !== 1 || params.getAll('iss').length !== 1
            || params.get('iss') !== issuer || params.getAll('code').length > 1 || params.getAll('error').length > 1) {
            res.writeHead(400); res.end('Invalid sign-in callback.'); return
          }
          if (params.has('error')) { res.end('Sign-in cancelled. You can return to MoMo.'); rejectCallback(fail('cancelled')); return }
          const code = params.get('code')
          if (!code || code.length > 1024) { res.writeHead(400); res.end('Invalid sign-in callback.'); return }
          res.end('Sign-in received. You can return to MoMo.')
          finish(code)
        })
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
        const redirect = `http://127.0.0.1:${server.address().port}/momo/callback`
        const start = await request(issuer, '/api/desktop/authorize/start', { method: 'POST', signal: combined, body: {
          client_id: CLIENT, redirect_uri: redirect, state: stateValue, code_challenge: challenge, code_challenge_method: 'S256', device_name: 'MoMo desktop',
        } })
        if (combined.aborted) throw fail('cancelled')
        let page
        if (typeof start?.authorization_url !== 'string') throw fail('invalid-response')
        try { page = new URL(start.authorization_url, issuer) } catch { throw fail('invalid-response') }
        if (page.origin !== issuer || page.pathname !== '/desktop/authorize' || page.username || page.password
          || page.hash || !page.searchParams.get('request_id')) throw fail('invalid-response')
        page.searchParams.set('intent', intent === 'register' ? 'register' : 'login')
        try { await openExternal(page.href) } catch { throw fail('browser-unavailable') }
        const code = await callback
        const data = await request(issuer, '/api/desktop/token', { method: 'POST', signal: combined,
          body: { client_id: CLIENT, grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect } })
        if (generation !== mine || combined.aborted || closed) throw fail('cancelled')
        const next = tokenRecord(data, issuer)
        if (previousIdentity && previousIdentity.id !== next.identity.id) {
          await request(issuer, '/api/desktop/revoke', { method: 'POST', token: next.tokens.access,
            body: { client_id: CLIENT, refresh_token: next.tokens.refresh } }).catch(() => {})
          throw fail('sign-out-required')
        }
        try { await save(next, mine) } catch (error) {
          await request(issuer, '/api/desktop/revoke', { method: 'POST', token: next.tokens.access,
            body: { client_id: CLIENT, refresh_token: next.tokens.refresh } }).catch(() => {})
          throw error
        }
        remoteRevocationConfirmed = undefined
        invalidate(); state = 'connected'; publish()
        if (!previousIdentity) await onIdentityChange({ issuer, id: next.identity.id })
        return status()
      } catch (error) {
        if (!record?.tokens) { state = record?.identity ? 'expired' : 'signed-out'; publish() }
        if (combined.aborted) throw abortProblem()
        throw error?.code ? error : fail('request-failed')
      } finally {
        activeLogin = undefined
        combined.removeEventListener('abort', aborted)
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
      }
    },
    cancel() { activeLogin?.abort(); return status() },
    async signOut() {
      if (signingOut) throw fail('busy')
      signingOut = true
      activeLogin?.abort()
      invalidate()
      const previous = record
      try {
        remoteRevocationConfirmed = !previous?.tokens
        if (previous?.tokens) {
          try {
            await request(previous.issuer, '/api/desktop/revoke', { method: 'POST', token: previous.tokens.access,
              body: { client_id: CLIENT, refresh_token: previous.tokens.refresh } })
            remoteRevocationConfirmed = true
          } catch { remoteRevocationConfirmed = false }
        }
        if (previous?.issuer) {
          const next = { version: 1, issuer: previous.issuer }
          try { await save(next) } catch (error) {
            // Never leave an in-memory grant usable when clearing disk credentials fails.
            record = next; storageError = true; state = 'unavailable'; publish(); throw error
          }
        }
        state = previous?.issuer ? 'signed-out' : 'unconfigured'; accountInfo = undefined; publish()
        if (previous?.identity) await onIdentityChange(undefined)
        return status()
      } finally { signingOut = false }
    },
    async refresh() {
      const data = await authorized('/api/desktop/account')
      const user = safeUser(data.user)
      if (user.id !== record.identity.id) { await expire(); throw fail('invalid-response') }
      record = { ...record, identity: user }
      const billing = data.billing ?? {}
      accountInfo = { billing: { preference: 'wallet_only',
        quotaPerUnit: Number.isFinite(billing.quota_per_unit) && billing.quota_per_unit > 0 ? billing.quota_per_unit : undefined,
        exchangeRate: Number.isFinite(billing.exchange_rate) && billing.exchange_rate > 0 ? billing.exchange_rate : 1,
        currency: text(billing.currency), currencySymbol: text(billing.currency_symbol) }, links: data.links }
      state = 'connected'; publish()
      return status()
    },
    async listModels() {
      const data = await authorized('/api/desktop/models')
      if (!Array.isArray(data?.models)) throw fail('invalid-response')
      return data.models.filter(m => typeof m?.id === 'string' && m.id && ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(m.api))
        .map(m => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id, api: m.api,
          ...(Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
          ...(Number.isSafeInteger(m.maxTokens) && m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {}),
          ...(Array.isArray(m.inputModalities) ? { inputModalities: m.inputModalities.filter(v => ['text', 'image'].includes(v)) } : {}),
          ...(m.reasoningEfforts === false || (m.reasoningEfforts && typeof m.reasoningEfforts === 'object') ? { reasoningEfforts: m.reasoningEfforts } : {}),
          ...(m.api === 'anthropic-messages' && m.compat?.forceAdaptiveThinking === true ? { compat: { forceAdaptiveThinking: true } } : {}) }))
    },
    async usage({ page = 1, pageSize = 20 } = {}) {
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) throw fail('invalid-request')
      return authorized(`/api/desktop/usage?page=${page}&page_size=${pageSize}`)
    },
    async open({ page }, openExternal) {
      if (!record?.issuer || !['topup', 'billing', 'security'].includes(page)) throw fail('invalid-request')
      const path = accountInfo?.links?.[page] ?? { topup: '/wallet', billing: '/usage-logs', security: '/profile' }[page]
      const url = new URL(path, record.issuer)
      if (url.origin !== record.issuer || url.username || url.password) throw fail('invalid-response')
      try { await openExternal(url.href) } catch { throw fail('browser-unavailable') }
      return status()
    },
    async relayCredentials() {
      if (!record?.identity || !canUseIdentity({ issuer: record.issuer, id: record.identity.id })) throw fail('needs-sign-in')
      const auth = await credentials()
      if (!canUseIdentity({ issuer: record.issuer, id: record.identity.id })) throw fail('needs-sign-in')
      return { issuer: auth.issuer, token: auth.relay, generation: auth.generation }
    },
    async checkRelayDenial(mine) {
      if (mine !== generation || closed) return
      try { await authorized('/api/desktop/account') } catch { /* authorized expires a proven invalid session. */ }
    },
    currentGeneration: () => generation,
    close() { closed = true; activeLogin?.abort(); invalidate(); listeners.clear() },
  }
}
