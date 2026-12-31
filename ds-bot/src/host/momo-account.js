import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { serviceOf } from './services.js'
import { reasoningLevelsOf } from './provider-schema.js'
import { accountRepairs } from './momo-account-repair.js'
import { effectiveModelPreferences, IMAGE_API, parseModelPreferences, preferenceKey, restrictModel } from './momo-model-preferences.js'

export const MOMO_PROVIDERS = Object.freeze({
  'openai-completions': 'momo-cloud',
  'openai-responses': 'momo-cloud-responses',
  'anthropic-messages': 'momo-cloud-anthropic',
})
const CATALOG_RETRY_MS = 15_000
const MAX_CATALOG_RETRY_MS = 300_000
const CATALOG_RECHECK_MS = 60_000
const TRANSIENT_CATALOG_ERRORS = new Set(['network-error', 'network-timeout', 'service-unavailable'])
const MAX_CATALOG_MODELS = 1500
const validModelId = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 500
const PUBLISHED_PREFIX = 'momo-catalog-'
const validPublishedId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)
const wireModelId = model => model.model === undefined ? model.id : `${PUBLISHED_PREFIX}${model.id}`
const catalogRef = model => `${MOMO_PROVIDERS[model.api]}/${wireModelId(model)}`
const legacyRef = model => `${MOMO_PROVIDERS[model.api]}/${model.model}`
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
  ['image-edit-unavailable', 'The selected MoMo Cloud image model does not support editing.'],
  ['image-model-unavailable', 'This MoMo Cloud image model is no longer available to your account.'],
  ['image-generation-failed', 'MoMo Cloud image generation failed.'],
  ['insufficient-balance', 'Your MoMo Cloud balance is too low for this image.'],
  ['device-limit', 'The MoMo website reached its device or sign-in limit. Review your devices on the website or try again later.'],
  ['invalid-issuer', 'Enter the HTTPS address of the MoMo model website, without a path or query.'],
  ['invalid-response', 'The website did not return a valid MoMo account response. Check the model website address and try again.'],
  ['needs-sign-in', 'Your MoMo sign-in is no longer valid. Sign in again.'],
  ['network-error', 'Could not reach the MoMo website. Check your network or proxy in Settings → General → Network, then try again.'],
  ['network-timeout', 'The MoMo website took too long to respond. Check your network or proxy and try again.'],
  ['model-preferences-stale', 'This MoMo Cloud model changed. Refresh the model list and try again.'],
  ['model-preferences-invalid', 'Choose settings within the limits and capabilities of this MoMo Cloud model.'],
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
  if (typeof raw?.profileIssuer === 'string') status.profileIssuer = clean(raw.profileIssuer, 2048)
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

export function appMoMoAccountRequest(method, body, ipc = process, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  if (typeof ipc.send !== 'function') return Promise.reject(refused('desktop-unavailable'))
  const id = randomUUID()
  const generation = method === 'momo-account:image-generate' || method === 'momo-account:image-edit'
  const timeout = method === 'momo-account:sign-in' ? 310_000 : generation ? 145_000 : 120_000
  return new Promise((resolve, reject) => {
    const cancelImage = () => {
      if (!generation) return
      try { ipc.send({ type: 'ds-bot:momo-account', id: randomUUID(), method: 'momo-account:image-cancel', body: { requestId: id } }, () => {}) } catch { /* The desktop process has exited. */ }
    }
    const cleanup = () => {
      clearTimeout(timer)
      ipc.off('message', receive)
      signal?.removeEventListener('abort', abort)
    }
    const abort = () => { cancelImage(); cleanup(); reject(signal.reason) }
    const timer = setTimeout(() => {
      cancelImage(); cleanup(); reject(refused(generation ? 'network-timeout' : 'desktop-unavailable'))
    }, timeout)
    const receive = message => {
      if (message?.type !== 'ds-bot:momo-account-response' || message.id !== id) return
      cleanup()
      if (message.error) reject(refused(message.error.code))
      else resolve(message.result)
    }
    ipc.on('message', receive)
    signal?.addEventListener('abort', abort, { once: true })
    const sendFailed = () => receive({ type: 'ds-bot:momo-account-response', id, error: { code: 'desktop-unavailable' } })
    try { ipc.send({ type: 'ds-bot:momo-account', id, method, body: generation ? { ...body, requestId: id } : body }, error => { if (error) sendFailed() }) }
    catch { sendFailed() }
  })
}

// Metadata comes from the authorized site catalog; local provider-name heuristics
// must not grant capabilities or thinking levels the site did not advertise.
export function accountModels(raw, levels, published = false) {
  if (!Array.isArray(raw) || raw.length > MAX_CATALOG_MODELS) throw refused()
  const seen = new Set()
  return raw.map(model => {
    if (!model || !validModelId(model.id) || !Object.hasOwn(MOMO_PROVIDERS, model.api)) throw refused()
    if (published && (!validPublishedId(model.id) || !validModelId(model.model))) throw refused()
    const identity = published ? model.id : `${model.api}/${model.id}`
    if (seen.has(identity)) throw refused()
    seen.add(identity)
    const out = { id: model.id, api: model.api, ...(published ? { model: model.model, ...(model.group ? { group: clean(model.group, 120) } : {}),
      ...(model.legacy === true ? { legacy: true } : {}) } : {}) }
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

function accountCatalog(raw, levels) {
  if (Array.isArray(raw)) return { models: accountModels(raw, levels) }
  if (raw?.catalogVersion !== 2 || !Number.isSafeInteger(raw.revision) || raw.revision < 0) throw refused()
  if (raw.revision === 0 && (raw.models?.length !== 0 || raw.imageModels?.length !== 0 || raw.defaultModelId != null || raw.defaultImageModelId != null)) throw refused()
  const models = accountModels(raw.models, levels, true)
  let imageModels
  if (raw.imageModels !== undefined) {
    if (!Array.isArray(raw.imageModels) || raw.imageModels.length > MAX_CATALOG_MODELS) throw refused()
    const seen = new Set(models.map(model => model.id))
    imageModels = raw.imageModels.map(model => {
      if (!validPublishedId(model?.id) || !validModelId(model.model) || seen.has(model.id) || (model.api !== undefined && model.api !== IMAGE_API)) throw refused()
      seen.add(model.id)
      return { id: model.id, model: model.model, api: IMAGE_API,
        ...(typeof model.name === 'string' && model.name.trim() ? { name: clean(model.name, 120) } : {}),
        ...(typeof model.group === 'string' && model.group.trim() ? { group: clean(model.group, 120) } : {}),
        ...(typeof model.supportsEdits === 'boolean' ? { supportsEdits: model.supportsEdits } : {}),
        ...(model.legacy === true ? { legacy: true } : {}),
      }
    })
  }
  return { version: 2, revision: raw.revision, models, ...(imageModels ? { imageModels } : {}), defaultModel: models.find(model => model.id === raw.defaultModelId),
    defaultImageModelId: validPublishedId(raw.defaultImageModelId) ? raw.defaultImageModelId : undefined }
}

function legacyModels(models) {
  const routes = new Map()
  for (const model of models) {
    if (!model.legacy || model.model.startsWith(PUBLISHED_PREFIX)) continue
    const ref = legacyRef(model)
    routes.set(ref, routes.has(ref) ? undefined : model)
  }
  return new Map([...routes].filter(([, model]) => model))
}

const identityOf = status => {
  const id = status.account?.id
  if (status.state === 'connected' && status.issuer && id !== undefined && id !== '') return JSON.stringify([status.profileIssuer || status.issuer, String(id)])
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
  let modelCatalog
  let preferenceScope
  let liveModelRefs = new Map()
  let imageModelIds = new Map()
  let publishedModels = new Map()
  let compatibilityModels = new Map()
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
  const previousMarker = marker => {
    const previous = marker?.previous
    return previous?.version === 1 && previous.credentialRef === marker.credentialRef
      && typeof previous.connection === 'string' && /^[a-f0-9]{64}$/.test(previous.credentialHash ?? '') ? previous : undefined
  }
  const ownsProfile = (marker, current, effective) => {
    if (!marker || !current || !effective || connectionIdentity(current) !== connectionIdentity(effective)) return false
    const identity = connectionIdentity(current)
    return identity === marker.connection || identity === previousMarker(marker)?.connection
  }
  // Fixed display IDs are not provenance: a preexisting BYOK provider or key can
  // legitimately use the same name. Only records this plugin saved establish ownership.
  rt.isMoMoProvider = provider => {
    const marker = markerOf(provider)
    const settings = serviceOf(rt.ctx, 'settings')
    const current = settings && section(settings)?.user?.providers?.[provider]
    const effective = settings && section(settings)?.value?.providers?.[provider]
    return verifiedProviders.has(provider) && ownsProfile(marker, current, effective)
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
  const call = (method, body, signal) => enabled ? request(`momo-account:${method}`, body, ipc, signal) : Promise.resolve({ state: 'unsupported', configured: false })
  rt.momoImageRequest = (method, body, signal) => {
    if (!['image-models', 'image-generate', 'image-edit'].includes(method)) throw refused('invalid-request')
    return call(method, body, signal)
  }
  const savedSelection = () => {
    const saved = rt.state.momoAccountModelSelection
    return catalogIdentity !== undefined && saved?.identity === catalogIdentity && Array.isArray(saved.modelIds) ? saved : undefined
  }
  const availableModels = () => {
    if (catalogError) throw catalogError
    if (!catalogModels) throw refused('needs-sign-in')
    return catalogModels
  }
  const selectedModels = () => {
    const saved = savedSelection()
    if (!saved) return null
    if (saved.catalogVersion !== 2 && modelCatalog?.version === 2) {
      const selected = new Set(saved.modelIds)
      return (catalogModels ?? []).filter(row => selected.has(row.model)).map(row => row.id).sort()
    }
    if (saved.catalogVersion === 2 && modelCatalog?.version !== 2) return null
    return saved.modelIds
  }
  const savedPreferences = () => {
    const saved = rt.state.momoAccountModelPreferences
    return saved?.version === 1 && saved.accounts && typeof saved.accounts === 'object' && !Array.isArray(saved.accounts) ? saved.accounts : {}
  }
  const preferencesOf = (model, catalog = modelCatalog, entries = savedPreferences()[catalogIdentity]) =>
    model && catalog && entries ? effectiveModelPreferences(entries[preferenceKey(model, catalog)], model) : undefined
  const profileModels = (api, catalog, compatibility, entries) => {
    const profileModel = (model, id) => {
      const { api: _api, model: _wire, group: _group, legacy: _legacy, ...options } = model
      return restrictModel({ ...options, id }, preferencesOf(model, catalog, entries))
    }
    const list = catalog.models.filter(model => model.api === api).map(model => profileModel(model, wireModelId(model)))
    for (const model of compatibility.values()) if (model.api === api) list.push(profileModel(model, model.model))
    return list
  }
  const modelSelection = () => {
    const project = model => {
      const preferences = preferencesOf(model)
      return preferences ? { ...model, preferences } : model
    }
    const models = availableModels().map(project)
    const selected = selectedModels()
    const available = new Set(models.map(model => model.id))
    return { models, modelIds: selected === null ? null : selected.filter(id => available.has(id)), preferenceScope,
      ...(modelCatalog?.revision !== undefined ? { revision: modelCatalog.revision } : {}),
      ...(modelCatalog?.imageModels ? { imageModels: modelCatalog.imageModels.map(project) } : {}),
    }
  }
  const setModelPreferences = body => {
    const identity = catalogIdentity, scope = preferenceScope
    const result = pending.then(async () => {
      if (stopped || identity === undefined || identity !== catalogIdentity || rt.momoAccountStatus?.state !== 'connected') throw refused('needs-sign-in')
      availableModels()
      const catalog = modelCatalog
      if (!scope || preferenceScope !== scope || body?.preferenceScope !== scope || (body.revision !== undefined && body.revision !== catalog.revision)) throw refused('model-preferences-stale')
      if (rt.readOnly?.() !== undefined) throw refused()
      if (!validModelId(body?.id) || typeof body.api !== 'string') throw refused('model-preferences-invalid')
      const image = body.api === IMAGE_API
      const model = image ? imageModelIds.get(body.id) : catalog.models.find(row => row.id === body.id && row.api === body.api)
      const provider = MOMO_PROVIDERS[body.api]
      if (!model || (!image && !rt.isMoMoProvider(provider))) throw refused('model-preferences-stale')
      const parsed = parseModelPreferences(body.preferences, model)
      if (parsed === false) throw refused('model-preferences-invalid')
      const key = preferenceKey(model, catalog)
      const all = savedPreferences(), before = rt.state.momoAccountModelPreferences
      const previous = all[identity] ?? {}
      if (isDeepStrictEqual(previous[key] ?? null, parsed)) return modelSelection()
      const entries = { ...previous }
      if (parsed === null) delete entries[key]
      else entries[key] = parsed
      const accounts = { ...all }
      delete accounts[identity]
      if (Object.keys(entries).length) accounts[identity] = entries
      const next = Object.keys(accounts).length ? { version: 1, accounts } : undefined
      const assign = value => {
        if (value === undefined) delete rt.state.momoAccountModelPreferences
        else rt.state.momoAccountModelPreferences = value
      }
      const settings = serviceOf(rt.ctx, 'settings')
      const current = settings && section(settings)
      const previousProfile = current?.user?.providers?.[provider]
      const models = image ? undefined : profileModels(body.api, catalog, compatibilityModels, entries)
      const update = models && !sameModels(previousProfile?.models, models)
      const setModels = value => [{ op: 'set', path: ['providers', provider, 'models'], value }]
      if (update) await settings.mutate('llm-pi-ai', setModels(models), current.revision)
      try {
        await rt.save({ required: true, stage: () => { assign(next); return () => assign(before) }, commit: () => assign(next) })
      } catch (error) {
        const latest = update && section(settings)
        if (latest && isDeepStrictEqual(latest.user?.providers?.[provider], { ...previousProfile, models })) {
          try { await settings.mutate('llm-pi-ai', setModels(previousProfile.models), latest.revision) }
          catch { nextCatalogCheck = 0; report() }
        }
        if (update) rt.dropCatalog()
        throw error
      }
      rt.dropCatalog()
      return modelSelection()
    })
    pending = result.catch(() => {})
    return result
  }
  const setModelSelection = modelIds => {
    const identity = catalogIdentity
    const result = pending.then(async () => {
      if (stopped || identity === undefined || identity !== catalogIdentity) throw refused('needs-sign-in')
      if (rt.readOnly?.() !== undefined) throw refused()
      if (modelIds !== null && (!Array.isArray(modelIds) || modelIds.length > MAX_CATALOG_MODELS || !modelIds.every(validModelId))) throw refused()
      const allowed = new Set(availableModels().map(model => model.id))
      const normalized = modelIds === null ? null : [...new Set(modelIds.filter(id => allowed.has(id)))].sort()
      if (isDeepStrictEqual(selectedModels(), normalized) && savedSelection()?.catalogVersion === modelCatalog?.version) return modelSelection()
      const next = normalized === null ? undefined : { identity, modelIds: normalized, ...(modelCatalog?.version === 2 ? { catalogVersion: 2 } : {}) }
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
  const scheduleCatalogRetry = () => {
    catalogState = 'failed'
    nextCatalogCheck = now() + retryDelay
    retryDelay = Math.min(retryDelay * 2, MAX_CATALOG_RETRY_MS)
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
        modelCatalog = undefined
        preferenceScope = undefined
        liveModelRefs = new Map()
        imageModelIds = new Map()
        publishedModels = new Map()
        compatibilityModels = new Map()
        nextCatalogCheck = 0
        retryDelay = CATALOG_RETRY_MS
      }
      const force = afterAttempt !== undefined && (catalogAttempt <= afterAttempt || catalogState === 'failed')
      const readCatalog = identity !== undefined && (force || catalogState === 'checking' || now() >= nextCatalogCheck)
      if (readCatalog) { catalogState = 'syncing'; catalogAttempt++ }
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials || rt.readOnly?.() !== undefined) throw refused()
      const ownedCredentialHash = async marker => {
        if (typeof credentials.resolve !== 'function') throw refused()
        const info = await credentials.describe(marker.credentialRef)
        if (info?.source === 'env' || info?.writable === false) return
        const resolved = await credentials.resolve(marker.credentialRef)
        if (typeof resolved?.value !== 'string') return
        const hash = credentialHash(resolved.value)
        return hash === marker.credentialHash || hash === previousMarker(marker)?.credentialHash ? hash : undefined
      }
      const credentialOwned = async marker => (await ownedCredentialHash(marker)) !== undefined
      const sharedCredential = (provider, ref) => Object.entries(section(settings)?.value?.providers ?? {}).some(([id, profile]) => id !== provider && profile?.apiKeyEnv === ref)
      const verified = new Set()
      for (const provider of Object.values(MOMO_PROVIDERS)) {
        const marker = markerOf(provider)
        if (!marker) continue
        const current = section(settings)
        const profile = current?.value?.providers?.[provider]
        const user = current?.user?.providers?.[provider]
        const own = ownsProfile(marker, user, profile)
        if (!(await credentialOwned(marker))) {
          const next = { ...records() }; delete next[provider]; await saveRecords(next)
        } else if (own) verified.add(provider)
      }
      let catalogChanged = !isDeepStrictEqual(verifiedProviders, verified)
      verifiedProviders = verified
      const remove = async provider => {
        const marker = markerOf(provider)
        if (!marker) return
        const current = section(settings)
        const profile = current?.value?.providers?.[provider]
        const user = current?.user?.providers?.[provider]
        const own = ownsProfile(marker, user, profile)
        const ownsKey = await credentialOwned(marker)
        // An externally replaced route or credential is detached, never adopted or deleted.
        if (profile && (!own || !ownsKey)) {
          if (!ownsKey) { const next = { ...records() }; delete next[provider]; await saveRecords(next) }
          verifiedProviders.delete(provider)
          return
        }
        if (own) {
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
      let response
      try { response = await call('models') }
      catch (error) {
        // Only a failed read can reuse the last verified directory. An identity
        // change clears it above, and a successful empty response supersedes it.
        const code = error?.details?.momoAccountCode
        const hasCache = catalogModels?.length || modelCatalog?.imageModels?.length
        if (!hasCache || catalogError || catalogChanged || !TRANSIENT_CATALOG_ERRORS.has(code)) throw error
        const firstFailure = retryDelay === CATALOG_RETRY_MS
        scheduleCatalogRetry()
        if (!firstFailure || afterAttempt !== undefined) throw error
        rt.ctx.logger?.info?.(`MoMo account model refresh failed (${code}). Keeping previous catalog until retry.`)
        return status
      }
      const nextCatalog = accountCatalog(response, reasoningLevelsOf(section(settings)))
      const { models } = nextCatalog
      const compatibility = legacyModels(models)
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
        const list = profileModels(api, nextCatalog, compatibility)
        if (list.length === 0) { await remove(provider); continue }
        const current = section(settings)
        const previous = current?.user?.providers?.[provider]
        const profile = {
          displayName: 'MoMo Cloud', api, baseURL: api === 'anthropic-messages' ? url.origin : route.baseURL, apiKeyEnv: keyRef(provider), models: list,
          retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['EMPTY_RESPONSE'] },
          ...(api === 'openai-completions' ? { compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true } } : {}),
        }
        const marker = { version: 1, credentialRef: keyRef(provider), credentialHash: credentialHash(route.secret), connection: connectionIdentity(profile) }
        const before = markerOf(provider)
        // The marker, key and DSH settings have separate durable stores. Keep the
        // verified predecessor until all three agree so a failed write or restart
        // cannot detach a managed route as a second, permanently stale provider.
        const previousHash = before && await ownedCredentialHash(before)
        if (before && previousHash === undefined) throw collision()
        const predecessor = before && previous && rt.isMoMoProvider(provider) ? {
          version: 1, credentialRef: before.credentialRef,
          credentialHash: previousHash,
          connection: connectionIdentity(previous),
        } : undefined
        const checkpoint = predecessor && !isDeepStrictEqual(before, marker) ? { ...marker, previous: predecessor } : marker
        if (!isDeepStrictEqual(before, checkpoint)) await saveRecords({ ...records(), [provider]: checkpoint })
        const keyInfo = await credentials.describe(marker.credentialRef), key = await credentials.resolve(marker.credentialRef)
        const currentHash = typeof key?.value === 'string' ? credentialHash(key.value) : undefined
        const latest = section(settings)
        if (keyInfo?.source === 'env' || keyInfo?.writable === false || currentHash !== previousHash
          || latest?.revision !== current?.revision || !isDeepStrictEqual(latest?.user?.providers?.[provider], previous)) throw collision()
        if (before?.credentialHash !== marker.credentialHash || before?.previous !== undefined) {
          await credentials.set(marker.credentialRef, route.secret)
          catalogChanged = true
        }
        if (!sameModels(previous?.models, list) || !isDeepStrictEqual({ ...previous, models: list }, profile)) {
          await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', provider], value: profile }], current?.revision)
          catalogChanged = true
        }
        if (checkpoint.previous !== undefined) await saveRecords({ ...records(), [provider]: marker })
        verifiedProviders.add(provider)
      }
      // Keep the wire values for each exact route, including routes without adjustable levels.
      const previousReasoning = modelReasoning
      const catalogEntries = models.map(model => [catalogRef(model), model]).concat([...compatibility])
      const nextReasoning = new Map(catalogEntries.map(([ref, model]) => [
        ref,
        { key: model.reasoningEfforts ? effortKey(model.reasoningEfforts) : undefined, efforts: model.reasoningEfforts || {} },
      ]))
      const changedEfforts = new Set()
      for (const [ref, { key }] of nextReasoning) {
        if (previousReasoning?.has(ref) && previousReasoning.get(ref).key !== key) changedEfforts.add(ref)
      }
      modelReasoning = nextReasoning
      if (!isDeepStrictEqual(modelCatalog, nextCatalog)) {
        catalogChanged = true
        preferenceScope = randomUUID()
      }
      modelCatalog = nextCatalog
      liveModelRefs = new Map(catalogEntries)
      imageModelIds = new Map((nextCatalog.imageModels ?? []).map(model => [model.id, model]))
      publishedModels = nextCatalog.version === 2 ? new Map(catalogEntries) : new Map()
      compatibilityModels = compatibility
      catalogModels = models
      if (catalogChanged) rt.dropCatalog()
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
      catalogError = undefined
      catalogState = models.length > 0 ? 'ready' : 'empty'
      nextCatalogCheck = now() + CATALOG_RECHECK_MS
      retryDelay = CATALOG_RETRY_MS
      return status
    }
    const result = pending.then(task).catch(error => {
      if (catalogState === 'syncing') {
        catalogError = error?.code === 'bot/refused' ? error : refused()
        scheduleCatalogRetry()
      }
      throw error
    })
    pending = result.catch(() => {})
    return result
  }
  const report = error => {
    const code = error?.details?.momoAccountCode
    const reason = ACCOUNT_FAILURES.has(code) ? ` (${code})` : ''
    rt.warn?.(`MoMo account models could not be refreshed${reason}.`)
  }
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
  const repairs = accountRepairs(rt, MOMO_PROVIDERS)
  const repairOperation = (method, body) => {
    const result = pending.then(() => {
      if (method === 'repair' && rt.momoAccountStatus?.state !== 'connected') throw refused('needs-sign-in')
      return repairs[method](body)
    })
    pending = result.catch(() => {})
    return result.catch(error => { throw error?.code === 'bot/refused' ? error : refused() })
  }
  if (enabled) {
    rt.momoAccountConnection = connection
    rt.recoverMoMoCatalog = recover
    rt.isMoMoModelHidden = id => !stopped && selectedModels()?.includes(id) === false
    rt.momoModelPreferences = ref => {
      const model = !stopped && rt.momoAccountStatus?.state === 'connected' && !catalogError && liveModelRefs.get(ref)
      if (model && rt.isMoMoProvider(MOMO_PROVIDERS[model.api])) return preferencesOf(model)
    }
    rt.momoImagePreferences = id => !stopped && rt.momoAccountStatus?.state === 'connected' && !catalogError ? preferencesOf(imageModelIds.get(id)) : undefined
    rt.momoCloudReasoningKey = ref => modelReasoning?.get(ref)?.key
    rt.momoCloudModelInfo = ref => publishedModels.get(ref)
    rt.isLegacyMoMoReference = ref => compatibilityModels.has(ref)
    rt.momoCloudDefaultRef = () => modelCatalog?.defaultModel ? catalogRef(modelCatalog.defaultModel) : undefined
    rt.momoCloudImageDefault = () => modelCatalog?.defaultImageModelId
    // Account synchronization and Harness adapter registration finish independently.
    // A missing local listing cannot retire a saved selection on its own.
    rt.unlistedMoMoModelState = ref => {
      const delimiter = ref.indexOf('/')
      const provider = ref.slice(0, delimiter)
      if (!Object.values(MOMO_PROVIDERS).includes(provider)) return
      const service = serviceOf(rt.ctx, 'settings')
      const settings = service && section(service)
      const profile = settings?.value?.providers?.[provider]
      const marker = markerOf(provider)
      if (profile && !ownsProfile(marker, settings?.user?.providers?.[provider], profile)) return
      if (liveModelRefs.has(ref)) return 'pending'
      const alias = ref.slice(delimiter + 1).startsWith(PUBLISHED_PREFIX)
      if (!modelCatalog && (alias || marker) && !['signed-out', 'expired', 'unconfigured', 'unsupported'].includes(rt.momoAccountStatus?.state)) return 'pending'
      if (alias || modelCatalog?.version === 2) return 'retired'
    }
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
      case 'route-repairs':
        await pending
        return repairs.view()
      case 'repair-route': {
        if (rt.momoAccountStatus?.state !== 'connected') throw refused('needs-sign-in')
        await repairOperation('repair', body)
        return forceCatalog('refresh')
      }
      case 'restore-route':
        await repairOperation('restore', body)
        return rt.momoAccountStatus
      case 'models':
        await pending
        return availableModels()
      case 'model-selection':
        await pending
        return modelSelection()
      case 'model-selection-set': return setModelSelection(body?.modelIds)
      case 'model-preferences-set': return setModelPreferences(body)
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
