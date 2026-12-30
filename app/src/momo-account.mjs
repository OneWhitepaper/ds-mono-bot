import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { createMoMoAccountStore } from './momo-account-store.mjs'

export const MOMO_ACCOUNT_ISSUER = 'https://momo.agentera.com.cn'
const RETIRED_ISSUER = 'https://39.107.37.149'
const CLIENT = 'momo-desktop'
const random = () => randomBytes(32).toString('base64url')
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
  && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const fail = code => Object.assign(new Error('MoMo account request could not complete. Check the connection and sign-in status.'), { code })
const text = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) : ''
const validImageModelId = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 500
const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages']
const PUBLISHED_PREFIX = 'momo-catalog-'
const validPublishedId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
const validWireModel = value => validImageModelId(value) && !/[\u0000-\u001f\u007f]/.test(value)
const IMAGE_MODEL_LIMIT = 1500
const IMAGE_RESPONSE_LIMIT = 15 * 1024 * 1024
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
const IMAGE_DATA_LIMIT = Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 8
const IMAGE_INPUT_LIMIT = 4
const IMAGE_INPUT_BYTES_LIMIT = 10 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])
const imageFailure = code => Object.assign(new Error('MoMo image generation could not complete. Check the selected model, account balance, and network, then try again.'), { code })

async function boundedJson(response, limit = IMAGE_RESPONSE_LIMIT) {
  if (!response.body) throw imageFailure('invalid-response')
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) throw imageFailure('invalid-response')
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { await reader.cancel() } catch { /* The response is already complete or aborted. */ }
    reader.releaseLock()
  }
  try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) }
  catch { throw imageFailure('invalid-response') }
}

function cleanImageModels(raw) {
  if (!Array.isArray(raw) || raw.length > IMAGE_MODEL_LIMIT) throw imageFailure('invalid-response')
  const seen = new Set()
  const models = []
  for (const model of raw) {
    if (!validImageModelId(model?.id)) continue
    if (seen.has(model.id)) continue
    seen.add(model.id)
    models.push({ id: model.id, name: text(model.name) || model.id,
      ...(model.supports_edits === true && { supportsEdits: true }) })
  }
  return models
}

function cleanChatModel(m) {
  const declared = m.inputModalities ?? m.input_modalities ?? m.input
  const inputModalities = Array.isArray(declared) ? ['text', 'image'].filter(value => declared.includes(value)) : []
  return { id: m.id, name: typeof m.name === 'string' ? text(m.name) || m.id : m.id, api: m.api,
    ...(Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
    ...(Number.isSafeInteger(m.maxTokens) && m.maxTokens > 0 ? { maxTokens: m.maxTokens } : {}),
    ...(inputModalities.length ? { inputModalities } : {}),
    ...(m.reasoningEfforts === false || (m.reasoningEfforts && typeof m.reasoningEfforts === 'object') ? { reasoningEfforts: m.reasoningEfforts } : {}),
    ...(m.api === 'anthropic-messages' && m.compat?.forceAdaptiveThinking === true ? { compat: { forceAdaptiveThinking: true } } : {}) }
}

function legacyCatalogRow(rows, matches) {
  const eligible = rows.filter(row => row.legacy === true && matches(row))
  return eligible.length === 1 ? eligible[0] : undefined
}

function cleanModelCatalog(data) {
  if (!Array.isArray(data?.models)) throw fail('invalid-response')
  if (!Object.hasOwn(data, 'catalog_version')) return {
    models: data.models.filter(m => typeof m?.id === 'string' && m.id && CHAT_APIS.includes(m.api)).map(cleanChatModel),
    imageModels: Object.hasOwn(data, 'image_models') ? cleanImageModels(data.image_models) : undefined,
  }
  if (data.catalog_version !== 2 || !Number.isSafeInteger(data.revision) || data.revision < 0
      || !Array.isArray(data.image_models) || data.models.length + data.image_models.length > IMAGE_MODEL_LIMIT) throw fail('invalid-response')
  if (data.revision === 0 && (data.models.length || data.image_models.length || data.default_model_id != null || data.default_image_model_id != null)) throw fail('invalid-response')
  const seen = new Set()
  const identity = (row, image) => {
    if (!validPublishedId(row?.id) || !validWireModel(row.model) || seen.has(row.id)
        || !(image ? row.api === 'image-generation' : CHAT_APIS.includes(row.api))) throw fail('invalid-response')
    seen.add(row.id)
    const group = text(row.group)
    return { id: row.id, model: row.model, ...(group ? { group } : {}), ...(row.legacy === true ? { legacy: true } : {}) }
  }
  const models = data.models.map(row => ({ ...identity(row, false), ...cleanChatModel(row) }))
  const imageModels = data.image_models.map(row => ({ ...identity(row, true), name: text(row.name) || row.model,
    ...(row.supports_edits === true ? { supportsEdits: true } : {}) }))
  const defaultModelId = models.find(row => row.id === data.default_model_id)?.id
  const defaultImageModelId = imageModels.find(row => row.id === data.default_image_model_id)?.id
  return { catalogVersion: 2, revision: data.revision, models, imageModels, defaultModelId, defaultImageModelId }
}

function editImageParts(images) {
  if (!Array.isArray(images) || images.length === 0 || images.length > IMAGE_INPUT_LIMIT) throw imageFailure('invalid-request')
  let total = 0
  const parts = []
  for (const image of images) {
    const { data, mediaType } = image ?? {}
    // Base64 IPC is validated again in the desktop process before the relay grant can be used.
    const remaining = Math.min(IMAGE_MAX_BYTES, IMAGE_INPUT_BYTES_LIMIT - total)
    if (typeof data !== 'string' || !data.length || data.length > Math.ceil(remaining / 3) * 4
      || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw imageFailure('invalid-request')
    const length = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (length > remaining) throw imageFailure('invalid-request')
    total += length
    const bytes = Buffer.from(data, 'base64')
    let extension
    if (mediaType === 'image/png' && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) extension = 'png'
    if (mediaType === 'image/jpeg' && bytes.subarray(0, 3).equals(JPEG_SIGNATURE)) extension = 'jpg'
    if (mediaType === 'image/webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') extension = 'webp'
    if (!extension) throw imageFailure('invalid-request')
    parts.push({ bytes, mediaType, extension })
  }
  return parts
}

function editImageForm(fields, images) {
  const form = new FormData()
  const field = images.length === 1 ? 'image' : 'image[]'
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value))
  for (const [index, { bytes, mediaType, extension }] of images.entries()) {
    form.append(field, new Blob([bytes], { type: mediaType }), `reference-${index + 1}.${extension}`)
  }
  return form
}

export function momoIssuer(value, { allowLoopbackHTTP = false } = {}) {
  if (typeof value !== 'string' || !URL.canParse(value)) throw fail('invalid-issuer')
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || (url.protocol !== 'https:' && !(allowLoopbackHTTP && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw fail('invalid-issuer')
  return url.origin
}

function issuerRecord(issuer, previous) {
  return { version: 1, issuer: issuer === RETIRED_ISSUER ? MOMO_ACCOUNT_ISSUER : issuer,
    ...(previous?.migratedOfficialIssuer === true ? { migratedOfficialIssuer: true } : {}) }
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
  if (record?.issuer === RETIRED_ISSUER) {
    // Grants are issuer-bound. Keep the saved user and local profile while asking for a new grant.
    record = { ...issuerRecord(record.issuer), migratedOfficialIssuer: true, ...(record.identity ? { identity: record.identity } : {}) }
    try { await store.write(record) } catch { storageError = true }
  }
  if (!record && !storageError && defaultIssuer !== undefined) record = issuerRecord(issuerOf(defaultIssuer))
  let state = storageError && !record ? 'unavailable' : record?.tokens ? (record.tokens.expiresAt > now() ? 'connected' : 'expired')
    : record?.identity ? 'expired' : record?.issuer ? 'signed-out' : 'unconfigured'
  let generation = 0
  let pendingRefresh
  let activeLogin
  let signingOut = false
  let accountInfo
  let liveCatalog
  let catalogRead = 0
  let catalogApplied = 0
  let remoteRevocationConfirmed
  let closed = false
  const listeners = new Set()
  const profile = () => record?.issuer === MOMO_ACCOUNT_ISSUER && record.migratedOfficialIssuer === true ? { profileIssuer: RETIRED_ISSUER } : {}
  const identity = () => record?.identity ? { issuer: record.issuer, id: record.identity.id, ...profile() } : undefined
  const status = () => ({ state, configured: Boolean(record?.issuer), issuer: record?.issuer,
    ...(record?.identity ? { account: { ...record.identity }, ...profile() } : {}), ...(accountInfo?.billing ? { billing: { ...accountInfo.billing } } : {}),
    ...(typeof remoteRevocationConfirmed === 'boolean' ? { remoteRevocationConfirmed } : {}),
    ...(storageError ? { code: 'secure-storage-unavailable' } : {}) })
  const publish = () => { const value = status(); onChange(value); for (const listener of listeners) listener(value) }
  const invalidate = () => { generation++; liveCatalog = undefined; for (const listener of listeners) listener({ state: 'invalidating' }) }
  let writes = Promise.resolve()
  const save = (next, mine = generation) => {
    const result = writes.then(async () => {
      if (mine !== generation || closed) throw fail('cancelled')
      await store.write(next)
      if (mine !== generation || closed) throw fail('cancelled')
      record = next
      storageError = false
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
  const tokenRecord = (data, previous) => {
    const { issuer } = previous
    if (data?.issuer !== issuer || !['access_token', 'refresh_token', 'relay_token'].every(k => typeof data[k] === 'string' && data[k].length >= 16)
      || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || data.expires_in > 86400 || data.token_type?.toLowerCase() !== 'bearer') throw fail('invalid-response')
    return { ...issuerRecord(issuer, previous), identity: safeUser(data.user), tokens: { access: data.access_token, refresh: data.refresh_token, relay: data.relay_token,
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
          const next = tokenRecord(data, previous)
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
  const refreshCatalog = async signal => {
    const read = ++catalogRead
    const mine = generation
    const catalog = cleanModelCatalog(await authorized('/api/desktop/models?catalog=2', { signal }))
    if (mine !== generation) throw fail('cancelled')
    if (read >= catalogApplied) { liveCatalog = catalog; catalogApplied = read }
    return liveCatalog
  }
  const checkProfileIdentity = () => {
    const current = identity()
    if (closed || signingOut || !current || !canUseIdentity(current)) throw fail('needs-sign-in')
  }
  return {
    status,
    identity,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async configure({ issuer }) {
      if (activeLogin || record?.identity || signingOut || closed) throw fail('sign-out-required')
      const canonical = issuerOf(issuer)
      await save(issuerRecord(canonical, record))
      remoteRevocationConfirmed = undefined; state = 'signed-out'; accountInfo = undefined; publish()
      return status()
    },
    async signIn({ openExternal, signal, intent = 'login' }) {
      if (!record?.issuer) throw fail('unconfigured')
      if (activeLogin || record.tokens || signingOut || closed) throw fail('sign-out-required')
      if (!store.supported()) throw fail('secure-storage-unavailable')
      const previous = record
      const { issuer, identity: previousIdentity } = previous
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
        const next = tokenRecord(data, previous)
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
        if (!previousIdentity) await onIdentityChange(identity())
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
          const next = issuerRecord(previous.issuer, previous)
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
      return structuredClone((await refreshCatalog()).models)
    },
    async listModelCatalog() {
      const { models, imageModels, catalogVersion, revision, defaultModelId, defaultImageModelId } = await refreshCatalog()
      return structuredClone(catalogVersion === 2 ? { catalogVersion, revision, defaultModelId, defaultImageModelId, models, imageModels } : models)
    },
    async listImageCatalog() {
      checkProfileIdentity()
      const { imageModels, catalogVersion, defaultImageModelId } = await refreshCatalog()
      return structuredClone({ status: imageModels === undefined ? 'unsupported' : 'ready', models: imageModels ?? [],
        ...(catalogVersion === 2 ? { catalogVersion, ...(defaultImageModelId ? { defaultModelId: defaultImageModelId } : {}) } : {}) })
    },
    async resolveChatCatalogModel(api, alias, mine, signal) {
      const catalog = liveCatalog ?? await refreshCatalog(signal)
      if (mine !== generation) throw fail('needs-sign-in')
      const isAlias = typeof alias === 'string' && alias.startsWith(PUBLISHED_PREFIX)
      if (!isAlias && catalog.catalogVersion !== 2) return undefined
      const selected = catalog.catalogVersion !== 2 ? undefined : isAlias
        ? catalog.models.find(row => row.id === alias.slice(PUBLISHED_PREFIX.length) && row.api === api)
        : legacyCatalogRow(catalog.models, row => row.model === alias && row.api === api)
      if (!selected) throw fail('catalog-model-unavailable')
      return { id: selected.id, model: selected.model }
    },
    async generateImage({ model, catalogId, prompt, images } = {}, { signal, edit = false } = {}) {
      if (!validImageModelId(model) || (catalogId !== undefined && catalogId !== true)
        || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) throw imageFailure('invalid-request')
      if (signal?.aborted) throw imageFailure('cancelled')
      if (!edit && images !== undefined) throw imageFailure('invalid-request')
      const parts = edit ? editImageParts(images) : undefined
      const timeout = AbortSignal.timeout(120_000)
      const revoked = new AbortController()
      const combined = AbortSignal.any(signal ? [signal, timeout, revoked.signal] : [timeout, revoked.signal])
      const checkImageRequest = () => {
        if (signal?.aborted) throw imageFailure('cancelled')
        if (revoked.signal.aborted) throw imageFailure('authorization-expired')
        if (timeout.aborted) throw imageFailure('network-timeout')
      }
      const onStatus = ({ state }) => { if (state === 'invalidating') revoked.abort() }
      listeners.add(onStatus)
      let response
      try {
        checkImageRequest()
        checkProfileIdentity()
        const catalog = await refreshCatalog(combined)
        const rows = catalog.imageModels ?? []
        const selected = catalog.catalogVersion === 2
          ? catalogId === true ? rows.find(entry => entry.id === model) : legacyCatalogRow(rows, entry => entry.model === model)
          : catalogId === true ? undefined : rows.find(entry => entry.id === model)
        if (!selected) throw imageFailure('image-model-unavailable')
        if (edit && selected.supportsEdits !== true) throw imageFailure('image-edit-unavailable')
        const auth = await credentials()
        checkImageRequest()
        checkProfileIdentity()
        const fields = { model: selected.model ?? model, prompt, n: 1, response_format: 'b64_json' }
        let body
        let contentType
        if (edit) {
          // The proxy fetch and Electron's built-in FormData come from different runtimes.
          const multipart = new Response(editImageForm(fields, parts))
          contentType = multipart.headers.get('content-type')
          body = await multipart.arrayBuffer()
          checkImageRequest()
          checkProfileIdentity()
        } else {
          contentType = 'application/json'
          body = JSON.stringify(fields)
        }
        const published = catalog.catalogVersion === 2
        const endpoint = `/v1/images/${edit ? 'edits' : 'generations'}${published ? '?momo_catalog=2' : ''}`
        response = await fetcher(`${auth.issuer}${endpoint}`, {
          method: 'POST', redirect: 'error', signal: combined,
          headers: { authorization: `Bearer ${auth.relay}`, accept: 'application/json', 'content-type': contentType,
            ...(published ? { 'x-momo-catalog-id': selected.id } : {}) },
          body,
        })
        checkImageRequest()
        if (!response.ok) {
          if (response.status === 402) throw imageFailure('insufficient-balance')
          if (response.status === 403) {
            const denial = await boundedJson(response, 32 * 1024).catch(() => undefined)
            checkImageRequest()
            if (denial?.error?.code === 'insufficient_user_quota') throw imageFailure('insufficient-balance')
          }
          if (response.status === 401 || response.status === 403) void this.checkRelayDenial(auth.generation)
          if (response.status === 429) throw imageFailure('rate-limited')
          throw imageFailure('image-generation-failed')
        }
        const answer = await boundedJson(response)
        checkImageRequest()
        const data = Array.isArray(answer?.data) ? answer.data[0]?.b64_json : answer?.data?.b64_json
        if (typeof data !== 'string' || data.length > IMAGE_DATA_LIMIT || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw imageFailure('invalid-response')
        return { data }
      } catch (error) {
        checkImageRequest()
        if (error?.code) throw error
        throw imageFailure('image-generation-failed')
      } finally {
        listeners.delete(onStatus)
        void response?.body?.cancel().catch(() => {})
        if (response?.ok && !revoked.signal.aborted) void this.refresh().catch(() => {})
      }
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
      checkProfileIdentity()
      const auth = await credentials()
      checkProfileIdentity()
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
