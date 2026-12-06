import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { serviceOf } from './services.js'
import { reasoningLevelsOf } from './provider-schema.js'

export const MOMO_PROVIDERS = Object.freeze({
  'openai-completions': 'momo-cloud',
  'openai-responses': 'momo-cloud-responses',
  'anthropic-messages': 'momo-cloud-anthropic',
})
const CATALOG_RETRY_MS = 15_000
const MAX_CATALOG_RETRY_MS = 300_000
const CATALOG_RECHECK_MS = 60_000
const MAX_CATALOG_MODELS = 1500
const validModelId = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 500
const keyRef = provider => `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
const collision = () => Object.assign(new Error('MoMo cloud conflicts with an existing provider or credential. Rename that provider or remove its unused credential, then refresh your MoMo account.'), { code: 'bot/refused' })
const credentialHash = secret => createHash('sha256').update(secret).digest('hex')
const connectionIdentity = profile => JSON.stringify({ api: profile?.api, baseURL: profile?.baseURL, apiKeyEnv: profile?.apiKeyEnv })
const effortKey = efforts => createHash('sha256').update(JSON.stringify(Object.keys(efforts).sort().map(level => [level, efforts[level]]))).digest('base64url')
const ACCOUNT_FAILURES = new Map([
  ['authorization-expired', 'The MoMo sign-in request expired. Start sign-in again.'],
  ['authorization-failed', 'The MoMo website rejected the desktop authorization. Start sign-in again.'],
  ['browser-unavailable', 'MoMo could not open your browser. Check your default browser and try again.'],
  ['busy', 'Another MoMo account action is still running. Wait and try again.'],
  ['cancelled', 'MoMo sign-in was cancelled.'],
  ['desktop-unavailable', 'The desktop account service did not respond. Restart MoMo and try again.'],
  ['device-limit', 'The MoMo website reached its device or sign-in limit. Review your devices on the website or try again later.'],
  ['invalid-issuer', 'Enter the HTTPS address of the MoMo model website, without a path or query.'],
  ['invalid-response', 'The website did not return a valid MoMo account response. Check the model website address and try again.'],
  ['needs-sign-in', 'Your MoMo sign-in is no longer valid. Sign in again.'],
  ['network-error', 'Could not reach the MoMo website. Check your network or proxy in Settings → General → Network, then try again.'],
  ['network-timeout', 'The MoMo website took too long to respond. Check your network or proxy and try again.'],
  ['rate-limited', 'Too many MoMo account requests. Wait a moment and try again.'],
  ['secure-storage-unavailable', 'MoMo could not access secure storage. Unlock your system keychain and try again.'],
  ['service-unavailable', 'The MoMo account service is temporarily unavailable. Try again in a moment.'],
  ['sign-out-required', 'Sign out of the current MoMo account before connecting a different one.'],
  ['unconfigured', 'Set the HTTPS address of your MoMo model website to continue.'],
])
const refused = accountCode => {
  const message = ACCOUNT_FAILURES.get(accountCode)
  return Object.assign(new Error(message ?? 'The MoMo account request could not complete. Check the connection and retry.'),
    { code: 'bot/refused', ...(message ? { details: { momoAccountCode: accountCode } } : {}) })
}
const clean = (value, max = 200) => typeof value === 'string' ? value.slice(0, max) : undefined
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const STATES = new Set(['unsupported', 'unconfigured', 'signed-out', 'authorizing', 'connected', 'expired', 'unavailable'])

export function accountStatus(raw) {
  const status = { state: STATES.has(raw?.state) ? raw.state : 'unavailable', configured: raw?.configured === true }
  if (typeof raw?.issuer === 'string') status.issuer = clean(raw.issuer, 2048)
  if (raw?.account && typeof raw.account === 'object') status.account = {
    id: typeof raw.account.id === 'string' ? clean(raw.account.id) : number(raw.account.id),
    username: clean(raw.account.username), displayName: clean(raw.account.displayName), group: clean(raw.account.group),
    quota: number(raw.account.quota), usedQuota: number(raw.account.usedQuota),
  }
  if (raw?.billing && typeof raw.billing === 'object') status.billing = {
    preference: raw.billing.preference === 'wallet_only' ? 'wallet_only' : undefined,
    quotaPerUnit: number(raw.billing.quotaPerUnit), currency: clean(raw.billing.currency, 12),
    currencySymbol: clean(raw.billing.currencySymbol, 12), exchangeRate: number(raw.billing.exchangeRate),
  }
  if (typeof raw?.remoteRevocationConfirmed === 'boolean') status.remoteRevocationConfirmed = raw.remoteRevocationConfirmed
  if (raw?.code === 'secure-storage-unavailable') status.code = raw.code
  return status
}

export function appMoMoAccountRequest(method, body, ipc = process) {
  if (typeof ipc.send !== 'function') return Promise.reject(refused('desktop-unavailable'))
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ipc.off('message', receive); reject(refused('desktop-unavailable')) }, method === 'momo-account:sign-in' ? 310_000 : 120_000)
    const receive = message => {
      if (message?.type !== 'ds-bot:momo-account-response' || message.id !== id) return
      clearTimeout(timer)
      ipc.off('message', receive)
      if (message.error) reject(refused(message.error.code))
      else resolve(message.result)
    }
    ipc.on('message', receive)
    const sendFailed = () => receive({ type: 'ds-bot:momo-account-response', id, error: { code: 'desktop-unavailable' } })
    try { ipc.send({ type: 'ds-bot:momo-account', id, method, body }, error => { if (error) sendFailed() }) }
    catch { sendFailed() }
  })
}

// Metadata comes from the authorized site catalog; local provider-name heuristics
// must not grant capabilities or thinking levels the site did not advertise.
export function accountModels(raw, levels) {
  if (!Array.isArray(raw) || raw.length > MAX_CATALOG_MODELS) throw refused()
  const seen = new Set()
  return raw.map(model => {
    if (!model || !validModelId(model.id) || !Object.hasOwn(MOMO_PROVIDERS, model.api)) throw refused()
    const identity = `${model.api}/${model.id}`
    if (seen.has(identity)) throw refused()
    seen.add(identity)
    const out = { id: model.id, api: model.api }
    if (typeof model.name === 'string' && model.name.trim()) out.name = clean(model.name, 120)
    for (const field of ['contextWindow', 'maxTokens']) if (Number.isSafeInteger(model[field]) && model[field] > 0) out[field] = model[field]
    const input = model.inputModalities ?? model.input
    if (Array.isArray(input) && input.length) out.input = ['text', 'image'].filter(kind => input.includes(kind))
    if (model.api === 'anthropic-messages' && model.compat?.forceAdaptiveThinking === true) out.compat = { forceAdaptiveThinking: true }
    if (model.reasoningEfforts === false) out.reasoningEfforts = false
    else if (model.reasoningEfforts && typeof model.reasoningEfforts === 'object' && !Array.isArray(model.reasoningEfforts)) {
      const efforts = Object.fromEntries(Object.entries(model.reasoningEfforts).filter(([key, value]) => levels.includes(key) && ((key === 'off' && value === null) || (typeof value === 'string' && value.length > 0 && value.length <= 100))))
      if (!levels.includes('ultra') && levels.includes('max') && typeof model.reasoningEfforts.ultra === 'string') {
        if (efforts.max !== undefined && efforts.max !== model.reasoningEfforts.ultra) throw refused()
        efforts.max = model.reasoningEfforts.ultra
      }
      if (Object.keys(efforts).some(key => key !== 'off')) out.reasoningEfforts = efforts
    }
    return out
  })
}

const identityOf = status => {
  const id = status.account?.id
  if (status.state === 'connected' && status.issuer && id !== undefined && id !== '') return JSON.stringify([status.issuer, String(id)])
}

function sameModels(previous, next) {
  if (!Array.isArray(previous) || previous.length !== next.length) return false
  const byId = new Map(previous.map(model => [model?.id, model]))
  return next.every(model => isDeepStrictEqual(byId.get(model.id), model))
}

function usageView(raw) {
  const items = Array.isArray(raw?.items) ? raw.items.slice(0, 100).map(row => ({
    id: clean(String(row.id ?? ''), 100),
    timestamp: number(row.timestamp ?? row.created_at), model: clean(row.model ?? row.model_name),
    inputTokens: number(row.inputTokens ?? row.prompt_tokens), outputTokens: number(row.outputTokens ?? row.completion_tokens),
    quota: number(row.quota), requestId: clean(row.requestId ?? row.request_id), status: clean(row.status, 80),
  })) : []
  return { items, total: Math.max(0, number(raw?.total) ?? 0), summary: {
    quota: number(raw?.summary?.used_quota ?? raw?.summary?.quota), requests: number(raw?.summary?.request_count ?? raw?.summary?.requests),
  } }
}

export function install(rt, { env = process.env, request = appMoMoAccountRequest, ipc = process, now = Date.now } = {}) {
  const enabled = env.DS_BOT_APP === '1'
  let pending = Promise.resolve()
  let stopped = false
  let recovering
  let refreshing
  let catalogIdentity
  let catalogState = 'checking'
  let catalogModels
  let modelReasoning
  let catalogError
  let nextCatalogCheck = 0
  let retryDelay = CATALOG_RETRY_MS
  let catalogAttempt = 0
  let verifiedProviders = new Set()
  const section = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')
  const records = () => {
    const saved = rt.state.momoAccountRoutes
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  }
  const markerOf = provider => {
    if (!Object.values(MOMO_PROVIDERS).includes(provider)) return undefined
    const saved = records()[provider]
    return saved?.version === 1 && saved.credentialRef === keyRef(provider)
      && typeof saved.connection === 'string' && /^[a-f0-9]{64}$/.test(saved.credentialHash ?? '') ? saved : undefined
  }
  // Fixed display IDs are not provenance: a preexisting BYOK provider or key can
  // legitimately use the same name. Only records this plugin saved establish ownership.
  rt.isMoMoProvider = provider => {
    const marker = markerOf(provider)
    const settings = serviceOf(rt.ctx, 'settings')
    const current = settings && section(settings)?.user?.providers?.[provider]
    const effective = settings && section(settings)?.value?.providers?.[provider]
    return !!(verifiedProviders.has(provider) && marker && current && effective && connectionIdentity(current) === marker.connection && connectionIdentity(effective) === marker.connection)
  }
  function reconcileModelEffort(agent, previousReasoning) {
    const selected = agent?.model?.current?.()
    if (!selected?.reasoningEffort) return
    const { provider, model, reasoningEffort } = selected
    const ref = `${provider}/${model}`
    const current = modelReasoning?.get(ref)
    if (!current) return
    const value = Object.hasOwn(current.efforts, reasoningEffort) ? current.efforts[reasoningEffort] : undefined
    const previous = previousReasoning?.get(ref)?.efforts[reasoningEffort]
    if (value !== undefined && (previous === undefined || value === previous)) return
    if (rt.readOnly?.() !== undefined || !rt.isMoMoProvider(provider)) return
    try { agent.model.select({ provider, model }) }
    catch { rt.warn?.('MoMo cloud thinking level could not be reset for the session.') }
  }
  const saveRecords = async next => {
    const previous = rt.state.momoAccountRoutes
    rt.state.momoAccountRoutes = next
    try { await rt.save({ required: true }) }
    catch (error) {
      if (previous === undefined) delete rt.state.momoAccountRoutes
      else rt.state.momoAccountRoutes = previous
      throw error
    }
  }
  const call = (method, body) => enabled ? request(`momo-account:${method}`, body) : Promise.resolve({ state: 'unsupported', configured: false })
  const selectedModels = () => {
    const saved = rt.state.momoAccountModelSelection
    return catalogIdentity !== undefined && saved?.identity === catalogIdentity && Array.isArray(saved.modelIds) ? saved.modelIds : null
  }
  const availableModels = () => {
    if (catalogError) throw catalogError
    if (!catalogModels) throw refused('needs-sign-in')
    return catalogModels
  }
  const modelSelection = () => {
    const models = availableModels()
    const selected = selectedModels()
    if (selected === null) return { models, modelIds: null }
    const available = new Set(models.map(model => model.id))
    return { models, modelIds: selected.filter(id => available.has(id)) }
  }
  const setModelSelection = modelIds => {
    const identity = catalogIdentity
    const result = pending.then(async () => {
      if (stopped || identity === undefined || identity !== catalogIdentity) throw refused('needs-sign-in')
      if (rt.readOnly?.() !== undefined) throw refused()
      if (modelIds !== null && (!Array.isArray(modelIds) || modelIds.length > MAX_CATALOG_MODELS || !modelIds.every(validModelId))) throw refused()
      const allowed = new Set(availableModels().map(model => model.id))
      const normalized = modelIds === null ? null : [...new Set(modelIds.filter(id => allowed.has(id)))].sort()
      if (isDeepStrictEqual(selectedModels(), normalized)) return modelSelection()
      const next = normalized === null ? undefined : { identity, modelIds: normalized }
      const assign = value => {
        if (value === undefined) delete rt.state.momoAccountModelSelection
        else rt.state.momoAccountModelSelection = value
      }
      await rt.save({ required: true, stage: () => {
        const previous = rt.state.momoAccountModelSelection
        assign(next)
        return () => assign(previous)
      }, commit: () => assign(next) })
      rt.dropCatalog()
      return modelSelection()
    })
    pending = result.catch(() => {})
    return result
  }
  const synchronize = (raw, afterAttempt) => {
    const task = async () => {
      await rt.load()
      const status = accountStatus(typeof raw === 'function' ? raw() : raw)
      if (stopped || !enabled) return status
      rt.momoAccountStatus = status
      const identity = identityOf(status)
      if (identity !== catalogIdentity) {
        catalogIdentity = identity
        catalogState = 'checking'
        catalogModels = catalogError = modelReasoning = undefined
        nextCatalogCheck = 0
        retryDelay = CATALOG_RETRY_MS
      }
      const force = afterAttempt !== undefined && (catalogAttempt <= afterAttempt || catalogState === 'failed')
      const readCatalog = identity !== undefined && (force || catalogState === 'checking' || now() >= nextCatalogCheck)
      if (readCatalog) { catalogState = 'syncing'; catalogAttempt++ }
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials || rt.readOnly?.() !== undefined) throw refused()
      const credentialOwned = async marker => {
        if (typeof credentials.resolve !== 'function') throw refused()
        const info = await credentials.describe(marker.credentialRef)
        if (info?.source === 'env' || info?.writable === false) return false
        const resolved = await credentials.resolve(marker.credentialRef)
        return typeof resolved?.value === 'string' && credentialHash(resolved.value) === marker.credentialHash
      }
      const sharedCredential = (provider, ref) => Object.entries(section(settings)?.value?.providers ?? {}).some(([id, profile]) => id !== provider && profile?.apiKeyEnv === ref)
      const verified = new Set()
      for (const provider of Object.values(MOMO_PROVIDERS)) {
        const marker = markerOf(provider)
        if (!marker) continue
        const current = section(settings)
        const profile = current?.value?.providers?.[provider]
        const user = current?.user?.providers?.[provider]
        const ownsProfile = profile && user && connectionIdentity(profile) === marker.connection && connectionIdentity(user) === marker.connection
        if ((profile && !ownsProfile) || !(await credentialOwned(marker))) {
          const next = { ...records() }; delete next[provider]; await saveRecords(next)
        } else if (ownsProfile) verified.add(provider)
      }
      let catalogChanged = !isDeepStrictEqual(verifiedProviders, verified)
      verifiedProviders = verified
      const remove = async provider => {
        const marker = markerOf(provider)
        if (!marker) return
        const current = section(settings)
        const profile = current?.value?.providers?.[provider]
        const user = current?.user?.providers?.[provider]
        const ownsProfile = profile && user && connectionIdentity(profile) === marker.connection && connectionIdentity(user) === marker.connection
        const ownsKey = await credentialOwned(marker)
        // An externally replaced route or credential is detached, never adopted or deleted.
        if (profile && (!ownsProfile || !ownsKey)) {
          const next = { ...records() }; delete next[provider]; await saveRecords(next)
          verifiedProviders.delete(provider)
          return
        }
        if (ownsProfile) {
          await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', provider] }], current.revision)
          catalogChanged = true
        }
        if (ownsKey && !sharedCredential(provider, marker.credentialRef)) await credentials.unset(marker.credentialRef)
        const next = { ...records() }; delete next[provider]; await saveRecords(next)
        verifiedProviders.delete(provider)
      }
      if (['unconfigured', 'signed-out', 'expired', 'unsupported'].includes(status.state)) {
        for (const provider of Object.values(MOMO_PROVIDERS)) await remove(provider)
        rt.dropCatalog()
        return status
      }
      if (!readCatalog) {
        if (catalogChanged) rt.dropCatalog()
        return status
      }
      const models = accountModels(await call('models'), reasoningLevelsOf(section(settings)))
      if (stopped) return status
      let route, url
      if (models.length) {
        route = await call('route')
        if (stopped) return status
        try { url = new URL(route.baseURL) } catch { throw refused() }
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash || !url.port || typeof route.secret !== 'string' || !route.secret) throw refused()
      }
      // Check every route first so a later protocol collision does not leave a
      // partially refreshed catalog, and never overwrite a similarly named user's key.
      for (const [api, provider] of Object.entries(MOMO_PROVIDERS)) {
        if (!models.some(model => model.api === api)) continue
        const current = section(settings)
        const profile = current?.value?.providers?.[provider]
        const marker = markerOf(provider)
        if (marker) {
          if ((profile && !rt.isMoMoProvider(provider)) || !(await credentialOwned(marker)) || sharedCredential(provider, marker.credentialRef)) throw collision()
        } else if (profile || (await credentials.describe(keyRef(provider))).configured === true) throw collision()
      }
      for (const [api, provider] of Object.entries(MOMO_PROVIDERS)) {
        const list = models.filter(model => model.api === api).map(({ api: _api, ...model }) => model)
        if (list.length === 0) { await remove(provider); continue }
        const current = section(settings)
        const previous = current?.user?.providers?.[provider]
        const profile = {
          displayName: 'MoMo Cloud', api, baseURL: api === 'anthropic-messages' ? url.origin : route.baseURL, apiKeyEnv: keyRef(provider), models: list,
          retryPolicy: { mode: 'normal', maxRetries: 0 },
          ...(api === 'openai-completions' ? { compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true } } : {}),
        }
        const marker = { version: 1, credentialRef: keyRef(provider), credentialHash: credentialHash(route.secret), connection: connectionIdentity(profile) }
        const previousMarker = markerOf(provider)
        if (!isDeepStrictEqual(previousMarker, marker)) await saveRecords({ ...records(), [provider]: marker })
        if (previousMarker?.credentialHash !== marker.credentialHash) {
          await credentials.set(marker.credentialRef, route.secret)
          catalogChanged = true
        }
        if (!sameModels(previous?.models, list) || !isDeepStrictEqual({ ...previous, models: list }, profile)) {
          await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', provider], value: profile }], current?.revision)
          catalogChanged = true
        }
        verifiedProviders.add(provider)
      }
      // Keep the wire values for each exact route, including routes without adjustable levels.
      const previousReasoning = modelReasoning
      const nextReasoning = new Map(models.map(model => [
        `${MOMO_PROVIDERS[model.api]}/${model.id}`,
        { key: model.reasoningEfforts ? effortKey(model.reasoningEfforts) : undefined, efforts: model.reasoningEfforts || {} },
      ]))
      const changedEfforts = new Set()
      for (const [ref, { key }] of nextReasoning) {
        if (previousReasoning?.has(ref) && previousReasoning.get(ref).key !== key) changedEfforts.add(ref)
      }
      modelReasoning = nextReasoning
      if (catalogChanged || catalogModels === undefined) rt.dropCatalog()
      if (changedEfforts.size > 0) {
        const repurposed = (ref, level) => {
          const before = previousReasoning?.get(ref)?.efforts
          const after = nextReasoning.get(ref)?.efforts
          return !!(before && after && Object.hasOwn(before, level) && Object.hasOwn(after, level) && before[level] !== after[level])
        }
        const agents = serviceOf(rt.ctx, 'agents')?.list?.() ?? []
        for (const agent of agents) reconcileModelEffort(agent, previousReasoning)
        await rt.syncMoMoBotEfforts?.(changedEfforts, repurposed)
      }
      catalogModels = models
      catalogError = undefined
      catalogState = models.length > 0 ? 'ready' : 'empty'
      nextCatalogCheck = now() + CATALOG_RECHECK_MS
      retryDelay = CATALOG_RETRY_MS
      return status
    }
    const result = pending.then(task).catch(error => {
      if (catalogState === 'syncing') {
        catalogState = 'failed'
        catalogError = error?.code === 'bot/refused' ? error : refused()
        nextCatalogCheck = now() + retryDelay
        retryDelay = Math.min(retryDelay * 2, MAX_CATALOG_RETRY_MS)
      }
      throw error
    })
    pending = result.catch(() => {})
    return result
  }
  const report = () => rt.warn?.('MoMo account models could not be refreshed.')
  const observe = status => { void synchronize(status).catch(report) }
  const recover = () => {
    // Reuse local state reads; a single request is enough for all open windows.
    if (stopped || recovering || refreshing || rt.readOnly?.() !== undefined || rt.momoAccountStatus?.state !== 'connected' ||
      !['ready', 'empty', 'failed'].includes(catalogState) || now() < nextCatalogCheck) return
    recovering = synchronize(() => rt.momoAccountStatus).catch(report).finally(() => { recovering = undefined })
  }
  const connection = () => {
    const state = rt.momoAccountStatus?.state ?? (enabled ? 'unknown' : 'unsupported')
    const hasModels = state === 'connected' && Boolean(catalogModels?.length) && verifiedProviders.size > 0
    return { state, catalog: catalogState === 'ready' && !hasModels ? 'failed' : catalogState, hasModels }
  }
  const forceCatalog = async (method, body) => {
    // A successful sync started for the native account change also fulfills this refresh.
    const afterAttempt = catalogAttempt - (catalogState === 'syncing' ? 1 : 0)
    return synchronize(await call(method, body), afterAttempt)
  }
  if (enabled) {
    rt.momoAccountConnection = connection
    rt.recoverMoMoCatalog = recover
    rt.isMoMoModelHidden = id => !stopped && selectedModels()?.includes(id) === false
    rt.momoCloudReasoningKey = ref => modelReasoning?.get(ref)?.key
  }
  rt.momoAccountEndpoint = async (name, body = {}) => {
    if (name === 'connection') return connection()
    if (!enabled) return accountStatus({ state: 'unsupported' })
    switch (name) {
      case 'status': {
        const status = accountStatus(await call('status'))
        observe(status)
        return status
      }
      case 'configure': {
        let url
        try { url = new URL(body.issuer) } catch { throw refused('invalid-issuer') }
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw refused('invalid-issuer')
        return synchronize(await call('configure', { issuer: url.origin }))
      }
      case 'sign-in': return forceCatalog('sign-in', { intent: body.intent === 'register' ? 'register' : 'login' })
      case 'sign-out': return synchronize(await call('sign-out'))
      case 'cancel': return accountStatus(await call('cancel'))
      case 'refresh':
        refreshing ??= forceCatalog('refresh').finally(() => { refreshing = undefined })
        return refreshing
      case 'models':
        await pending
        return availableModels()
      case 'model-selection':
        await pending
        return modelSelection()
      case 'model-selection-set': return setModelSelection(body?.modelIds)
      case 'usage': return usageView(await call('usage', { page: Math.max(1, Math.min(10000, Math.trunc(Number(body.page) || 1))), pageSize: Math.max(1, Math.min(100, Math.trunc(Number(body.pageSize) || 20))) }))
      case 'open':
        if (!['topup', 'billing', 'security'].includes(body.page)) throw refused()
        await call('open', { page: body.page })
        return { opened: true }
      default: throw refused()
    }
  }
  if (enabled) rt.ctx.effect(() => {
    stopped = false
    // Harness claims inbox messages before it freezes the next step's model choice.
    const offClaim = rt.ctx.on?.('agent/inbox/claimed', ({ agent } = {}) => reconcileModelEffort(agent))
    const changed = message => {
      if (message?.type === 'momo-account:changed') observe(message.status)
    }
    ipc.on('message', changed)
    void call('status').then(observe, () => {
      rt.momoAccountStatus ??= accountStatus()
      rt.warn?.('MoMo account connection could not be refreshed.')
    })
    return () => { stopped = true; offClaim?.(); ipc.off('message', changed) }
  }, 'MoMo account connection')
}
