// Computer-only engine settings and MoMo agent metadata bridge (`engine-*` endpoints).
// Keeps the desktop window talking solely to `api/bot`, never calling DSH services directly.
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { gitMarketIndexSource, isGitMarketIndexSourceAddress } from '@deepseek-ai/dsh-plugin-market-index/source'
import { MOMO_AGENT_NAME } from '../shared/brand.js'

const MAX_OPS = 64
const MAX_PATH_DEPTH = 16
const MAX_SPEC_LENGTH = 500
const AUTO_REVIEW_BUNDLE = '@deepseek-ai/dsh-experimental-auto-review'
const BUILD_APPROVAL_TTL_MS = 10 * 60_000
const AGENT_PRESET_SETTINGS_NS = 'agent-preset-registry'
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })

function marketText(value, max) {
  return typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value.trim() : ''
}

function marketUrl(value, configured = []) {
  const clean = marketText(value, 2048)
  let address
  // Keep a direct HTTP source saved before repository links were recognized.
  if ((clean.startsWith('git+') || !configured.includes(clean)) && isGitMarketIndexSourceAddress(clean)) {
    try { address = gitMarketIndexSource(clean) }
    catch { throw invalid('Check the Git repository address, index file path, and branch or commit.') }
  } else {
    const url = URL.parse(clean)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.password || url.username || url.href.includes('#')) {
      throw invalid('Use an HTTP, HTTPS, or Git index address without credentials or a URL fragment.')
    }
    address = url.href
  }
  if (address.length > 2048) throw invalid('Use a shorter plugin index address.')
  return address
}

function configuredMarketUrl(market, value) {
  const urls = market.listIndexes().map(index => index.url)
  const url = marketUrl(value, urls)
  if (!urls.includes(url)) throw refused('Choose a configured plugin index.')
  return url
}

function installRegistry(value) {
  if (value === undefined || value === null || value === '') return undefined
  const url = URL.parse(marketText(value, 500))
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw invalid('Use an HTTP or HTTPS registry URL without credentials.')
  }
  return url.href
}

function marketEntryView(entry) {
  const { name, title, description, author, defaultVersion, installation } = entry
  return { name, title, description, author, defaultVersion, installation, versions: entry.versions.map(version => ({
    version: version.version, compatibility: version.compatibility, update: version.update === true,
  })) }
}

function plainSchema(schema) {
  if (schema !== null && (typeof schema === 'object' || typeof schema === 'function') && typeof schema.toJSON === 'function') {
    try { return schema.toJSON() } catch { /* fall through */ }
  }
  return schema ?? null
}

function namespaceView(descriptor) {
  return {
    ns: String(descriptor.ns),
    autoGenerate: descriptor.autoGenerate !== false,
    schema: plainSchema(descriptor.schema),
    value: descriptor.value ?? null,
    ...(descriptor.base === undefined ? {} : { base: descriptor.base }),
    ...(descriptor.user === undefined ? {} : { user: descriptor.user }),
    applies: descriptor.applies ?? 'live',
    secrets: Array.isArray(descriptor.secrets)
      ? descriptor.secrets.map(secret => ({
        path: Array.isArray(secret.path) ? secret.path.map(String) : [],
        set: Boolean(secret.set),
      }))
      : [],
    revision: Number.isInteger(descriptor.revision) ? descriptor.revision : 0,
  }
}

function validateOps(rawOps) {
  if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > MAX_OPS) {
    throw invalid('Settings mutation requires 1 to 64 operations')
  }
  return rawOps.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalid('Invalid settings operation')
    }
    const op = raw.op
    if (op !== 'set' && op !== 'unset') throw invalid(`Unsupported settings operation: ${String(op)}`)
    if (!Array.isArray(raw.path) || raw.path.length === 0 || raw.path.length > MAX_PATH_DEPTH) {
      throw invalid('Settings operation path must be a non-empty array of keys')
    }
    const path = raw.path.map((segment) => {
      if (typeof segment !== 'string' || segment === '' || segment.length > 128 || FORBIDDEN_SEGMENTS.has(segment)) {
        throw invalid('Invalid settings path segment')
      }
      return segment
    })
    if (op === 'set' && raw.value === undefined) throw invalid('Settings set operation requires a value')
    return op === 'set' ? { op: 'set', path, value: raw.value } : { op: 'unset', path }
  })
}

function validateCallbackOrigin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw invalid('A loopback callback origin is required')
  let parsed
  try { parsed = new URL(raw) } catch { throw invalid('Invalid callback origin') }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username !== '' || parsed.password !== '') {
    throw refused('Sign-in callback must use a local loopback HTTP origin')
  }
  return parsed.origin
}

function accountClientOf(body, rt) {
  const locale = typeof body?.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)
    ? body.locale
    : 'en-US'
  const offset = Number.isFinite(body?.timezoneOffsetSeconds)
    ? Math.trunc(body.timezoneOffsetSeconds)
    : -new Date().getTimezoneOffset() * 60
  const version = typeof rt.config?.version === 'string' && rt.config.version !== ''
    ? rt.config.version
    : '0.4.0'
  return { version, locale, timezoneOffsetSeconds: offset }
}

function titleFromItem(item) {
  const projected = item?.projections?.values?.title
  if (typeof projected === 'string') return projected
  if (typeof projected?.title === 'string') return projected.title
  if (typeof item?.displayTitle === 'string') return item.displayTitle
  if (typeof item?.title === 'string') return item.title
  return ''
}

function cleanBundle(bundle) {
  return {
    name: String(bundle.name ?? ''),
    official: Boolean(bundle.official),
    availability: bundle.availability ?? 'missing',
    ...(bundle.version === undefined ? {} : { version: String(bundle.version) }),
    ...(bundle.description === undefined ? {} : { description: String(bundle.description) }),
    ...(bundle.meta === undefined ? {} : { meta: bundle.meta }),
    enabled: Boolean(bundle.enabled),
    installed: Boolean(bundle.installed),
    optional: Boolean(bundle.optional),
    removable: Boolean(bundle.removable),
    updatable: Boolean(bundle.updatable),
    ...(bundle.listedByDefault === undefined ? {} : { listedByDefault: Boolean(bundle.listedByDefault) }),
    ...(bundle.readOnlyReason === undefined ? {} : { readOnlyReason: bundle.readOnlyReason }),
    ...(bundle.error === undefined ? {} : { error: bundle.error }),
    rows: Array.isArray(bundle.rows)
      ? bundle.rows.map(row => ({
        rowId: String(row.rowId ?? ''),
        moduleName: String(row.moduleName ?? ''),
        ...(row.entryId === undefined ? {} : { entryId: String(row.entryId) }),
        ...(row.meta === undefined ? {} : { meta: row.meta }),
      }))
      : [],
  }
}

function cleanPlugin(plugin) {
  return {
    id: String(plugin.id ?? ''),
    moduleName: String(plugin.moduleName ?? ''),
    ...(plugin.name === undefined ? {} : { name: String(plugin.name) }),
    enabled: plugin.enabled !== false,
    status: plugin.status ?? 'active',
    ...(plugin.patchId === undefined ? {} : { patchId: String(plugin.patchId) }),
    ...(plugin.readOnlyReason === undefined ? {} : { readOnlyReason: plugin.readOnlyReason }),
    ...(plugin.meta === undefined ? {} : { meta: plugin.meta }),
    ...(plugin.error === undefined ? {} : { error: plugin.error }),
  }
}

function cleanPresetRow(row) {
  return {
    id: String(row.id ?? ''),
    isDefault: Boolean(row.isDefault),
    ...(row.name === undefined ? {} : { name: String(row.name) }),
    ...(row.description === undefined ? {} : { description: String(row.description) }),
    ...(row.broken === undefined ? {} : { broken: String(row.broken) }),
  }
}

export function install(rt) {
  const { ctx, state } = rt

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }

  async function passiveSessionMap(signal) {
    const byId = new Map()
    if (typeof ctx.sessionController?.list === 'function') {
      try {
        const listed = await ctx.sessionController.list({}, signal ?? AbortSignal.timeout(15_000))
        const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : [])
        for (const item of items) {
          const id = item?.sessionId ?? item?.id
          if (typeof id !== 'string' || id === '') continue
          byId.set(id, {
            id,
            title: titleFromItem(item),
            updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
            running: item.running === true,
            blank: item.blank === true,
            cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
          })
        }
        return byId
      } catch { /* fall back to persistence list */ }
    }
    const persistence = ctx.get?.('sessionPersistence')
    if (typeof persistence?.list === 'function') {
      try {
        const snaps = await persistence.list({ signal: signal ?? AbortSignal.timeout(15_000) })
        for (const snap of snaps ?? []) {
          const id = snap?.header?.id
          if (typeof id !== 'string' || id === '') continue
          byId.set(id, {
            id,
            title: '',
            updatedAt: Number.isFinite(snap.header.createdAt) ? snap.header.createdAt : 0,
            running: false,
            blank: (snap.eventCount ?? 0) === 0,
            cwd: typeof snap.header.cwd === 'string' ? snap.header.cwd : undefined,
          })
        }
      } catch { /* best-effort metadata */ }
    }
    return byId
  }

  function classicWorkspaces() {
    const bySession = new Map()
    const workspaces = []
    for (const ws of ctx.workspaceRegistry?.list?.() ?? []) {
      if (typeof ws?.id !== 'string' || ws.kind === 'worktree') continue
      const name = typeof ws.title === 'string' ? ws.title : ''
      if (name) workspaces.push({ id: ws.id, name })
      for (const sid of ws.sessionIds ?? []) bySession.set(sid, { id: ws.id, name })
    }
    return { bySession, workspaces }
  }

  function settingsService() {
    return ctx.get?.('settings') ?? ctx.settings
  }

  function accountService() {
    return ctx.get?.('deepseekAccount') ?? ctx.deepseekAccount
  }

  function pluginManagerService() {
    return ctx.get?.('pluginManager') ?? ctx.pluginManager
  }

  const pluginMarket = () => ctx.get?.('pluginMarket')
  const permissionPresets = () => ctx.get?.('permissionPresets')
  const sessionQuery = () => ctx.get?.('sessionQuery')
  const buildApprovals = new Map()

  async function withBuildApproval(receipt, target, installBundle) {
    const now = Date.now()
    for (const [key, value] of buildApprovals) if (value.expires <= now) buildApprovals.delete(key)
    const identity = JSON.stringify(target)
    let approvedBuilds
    if (receipt !== undefined) {
      const key = marketText(receipt, 64)
      const approval = buildApprovals.get(key)
      if (approval?.target !== identity) throw refused('The plugin installation changed; review its install scripts again.')
      buildApprovals.delete(key)
      approvedBuilds = approval.packages
    }
    const result = await installBundle(approvedBuilds)
    const pendingBuilds = result?.pendingBuilds
    if (!pendingBuilds?.length) return result
    if (buildApprovals.size >= 32) buildApprovals.delete(buildApprovals.keys().next().value)
    const buildApproval = randomUUID()
    buildApprovals.set(buildApproval, { target: identity, packages: pendingBuilds, expires: Date.now() + BUILD_APPROVAL_TTL_MS })
    return { ...result, buildApproval }
  }

  if (process.env.DS_BOT_APP === '1') {
    ctx.on?.('permission-presets/catalog-changed', () => rt.publishLocalFeed?.('agent-permission', {}))
  }
  let permissionChanges = Promise.resolve()
  function changePermissions(change) {
    const result = permissionChanges.then(change)
    permissionChanges = result.catch(() => {})
    return result
  }

  async function observePermission(id, signal) {
    const query = sessionQuery()
    if (typeof query?.observeSession !== 'function') return null
    const observation = await query.observeSession(id, { signal })
    try {
      const current = observation.projections?.values?.permissions?.currentValue ?? null
      return { current, header: observation.header }
    } finally {
      observation[Symbol.dispose]?.()
    }
  }

  function checkAgent(id) {
    if (typeof id !== 'string' || !rt.agentOf?.(id) || rt.selfOf?.(id) !== undefined
      || rt.botOf?.(id) !== undefined || rt.roomOf?.(id) !== undefined
      || ctx.workspaceRegistry?.archivedSessionIds?.includes?.(id)) {
      throw refused(`Choose an ordinary ${MOMO_AGENT_NAME} session`)
    }
  }

  async function checkAutoReviewOff(signal) {
    const query = sessionQuery()
    if (typeof query?.listSessions !== 'function' || typeof query.observeSession !== 'function') {
      throw refused('Could not verify that no session uses Auto review.')
    }
    const timeout = AbortSignal.timeout(30_000)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const records = await query.listSessions(requestSignal)
    let ordinarySessionUsesAuto = false
    for (const { header } of records) {
      requestSignal.throwIfAborted()
      const observation = await query.observeSession(header.id, { signal: requestSignal })
      try {
        // The recorded preset also matters: Harness refuses to restore a saved Auto session without the plugin.
        const saved = observation.events.findLast(event => event.type === 'permission/preset')?.data?.preset
        if (saved === 'auto' || observation.projections?.values?.permissions?.currentValue === 'auto') {
          if (header.origin === 'subagent') {
            throw refused('Keep Auto review enabled. A saved subagent session still uses it, and its permission preset cannot be changed here.')
          }
          ordinarySessionUsesAuto = true
        }
      } finally {
        observation[Symbol.dispose]?.()
      }
    }
    if (ordinarySessionUsesAuto) throw refused('Switch every session using Auto review to another permission preset before disabling it.')
  }

  async function isAutoReviewPlugin(id) {
    const pm = pluginManagerService()
    const bundles = await pm?.listBundles?.()
    const bundle = bundles?.find(entry => entry.name === AUTO_REVIEW_BUNDLE)
    if (bundle?.rows?.some(row => row.rowId === id || row.entryId === id)) return true
    const plugins = await pm?.listPlugins?.()
    return plugins?.some(row => row.entryId === id && row.moduleName === AUTO_REVIEW_BUNDLE) === true
  }

  // The Harness tool manages the profile directly; changes that can switch off Auto review belong in Plugins,
  // where they share the checks and lock with changes to session permissions.
  ctx.on?.('tools/execute', async function protectAutoReview(exec, next) {
    if (exec.name !== 'plugin_manager') return next()
    const { action, enabled, target } = exec.arguments ?? {}
    if (typeof target !== 'string') return next()
    const spec = target.trim()
    const versioned = spec.startsWith(`${AUTO_REVIEW_BUNDLE}@`)
    const removesAuto = (action === 'remove_bundle' || (action === 'set_bundle' && enabled === false)) && spec === AUTO_REVIEW_BUNDLE
    const replacesAuto = action === 'install_bundle' && (spec === AUTO_REVIEW_BUNDLE || versioned)
    const revokesExemption = action === 'set_version_exemption' && enabled === false && versioned
    if (removesAuto || replacesAuto || revokesExemption || (action === 'set_plugin' && enabled === false && await isAutoReviewPlugin(target))) {
      const message = 'Manage changes to Auto review from Plugins so saved sessions keep their permission preset.'
      return { isError: true, error: { message }, content: [{ type: 'text', text: `Error: ${message}` }] }
    }
    return next()
  })

  rt.withEngineBundleChange = (name, removesAutoReview, operation, signal) => name !== AUTO_REVIEW_BUNDLE ? operation()
    : changePermissions(async () => {
      if (removesAutoReview) await checkAutoReviewOff(signal)
      return await operation()
    })

  function agentPresetsService() {
    return ctx.get?.('agentPresets') ?? ctx.agentPresets
  }

  async function readPresetsRoster() {
    const presets = agentPresetsService()
    if (presets === undefined) return { available: false, writable: false, revision: null, presets: [] }
    const raw = typeof presets.remoteExportList === 'function'
      ? await presets.remoteExportList()
      : (typeof presets.list === 'function' ? await presets.list() : { presets: [] })
    const list = Array.isArray(raw?.presets) ? raw.presets.map(cleanPresetRow) : []
    const settings = settingsService()
    let revision = null
    let writable = false
    if (settings !== undefined) {
      writable = Boolean(settings.writable)
      const descriptor = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === AGENT_PRESET_SETTINGS_NS)
      if (descriptor && Number.isInteger(descriptor.revision)) revision = descriptor.revision
    }
    return { available: true, writable, revision, presets: list }
  }

  rt.engineEndpoint = async (name, body = {}, signal, meta = {}) => {
    if (meta?.remote === true) throw refused('Engine settings are available on this computer only.')
    switch (name) {
      case 'plugin-market-list': {
        const market = pluginMarket()
        return { available: market !== undefined, indexes: market?.listIndexes() ?? [] }
      }
      case 'plugin-market-set-indexes': {
        writeCheck()
        const market = pluginMarket()
        if (!market) throw refused('Enable Custom plugin indexes to browse plugins.')
        if (!Array.isArray(body.urls) || body.urls.length > 24) throw invalid('Use up to 24 plugin indexes.')
        const current = market.listIndexes().map(index => index.url)
        if (!Array.isArray(body.expected) || current.length !== body.expected.length
          || current.some((url, index) => url !== body.expected[index])) throw stale('Plugin indexes changed; refresh and try again.')
        await market.setIndexes(body.urls.map(url => current.includes(url) ? url : marketUrl(url)))
        return { available: true, indexes: market.listIndexes() }
      }
      case 'plugin-market-search': {
        const market = pluginMarket()
        if (!market) throw refused('Enable Custom plugin indexes to browse plugins.')
        const offset = body.offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('Invalid plugin index page.')
        const url = configuredMarketUrl(market, body.url)
        const result = await market.search(url, {
          text: marketText(body.text, 240), sort: { kind: 'relevance' }, offset, limit: 24,
          ...(body.refresh === true ? { refresh: true } : {}),
          ...(Number.isFinite(body.fetchedAt) ? { fetchedAt: body.fetchedAt } : {}),
        })
        return { url: result.url, title: result.title, fetchedAt: result.fetchedAt, total: result.total,
          nextOffset: result.nextOffset, entries: result.entries.map(marketEntryView) }
      }
      case 'plugin-market-install': {
        writeCheck()
        const market = pluginMarket()
        const pm = pluginManagerService()
        if (!market || !pm) throw refused('Plugin installation is unavailable on this host.')
        const packageName = marketText(body.name, 214)
        const requestedVersion = marketText(body.version, 128)
        if (!packageName || !requestedVersion) throw invalid('Choose a plugin and version.')
        const url = configuredMarketUrl(market, body.url)
        const entry = await market.entry(url, packageName)
        const version = entry?.versions.find(candidate => candidate.version === requestedVersion)
        if (!version?.compatibility.compatible) throw refused('This plugin version is unavailable or incompatible.')
        if (body.confirmed !== true) throw refused('Confirm installation from this plugin index.')
        const { registry, spec } = version.install
        if (entry.installation.status === 'not-installed') {
          const target = ['market', url, entry.name, version.version, spec, registry]
          return await withBuildApproval(body.buildApproval, target, approvedBuilds => pm.installBundle(spec, {
            enabled: true, saveExact: true, expected: { name: entry.name, version: version.version },
            ...(registry ? { registry } : {}), ...(approvedBuilds ? { approvedBuilds } : {}),
          }))
        }
        if (!version.update || typeof pm.updateBundle !== 'function') throw refused('This plugin version cannot update the installed copy.')
        return (await rt.withEngineBundleChange(entry.name, true, () => pm.updateBundle(entry.name, version.version, { spec,
          ...(registry ? { registry } : {}) }), signal)).result
      }
      case 'agent-permission':
      case 'agent-permission-set': {
        const id = body.sessionId
        await rt.load()
        checkAgent(id)
        const presets = permissionPresets()
        if (!presets) return { available: false, options: [], current: null }
        const view = current => ({ available: true, current, options: presets.catalog().options })
        if (name === 'agent-permission') {
          const live = ctx.get?.('sessions')?.get?.(id)
          if (live?.header?.origin === 'subagent') throw refused(`Choose an ordinary ${MOMO_AGENT_NAME} session`)
          if (live) return view(presets.current(live))
          const passive = await observePermission(id, signal)
          if (passive?.header?.origin === 'subagent') throw refused(`Choose an ordinary ${MOMO_AGENT_NAME} session`)
          return view(passive?.current ?? null)
        }
        writeCheck()
        return await changePermissions(async () => {
          checkAgent(id)
          const selected = presets.catalog().options.find(option => option.value === body.preset)
          if (!selected) throw invalid('Choose an available permission preset.')
          if (selected.value === 'auto' && body.confirmAuto !== true) throw refused('Confirm Auto review for this session first.')
          const { session } = await rt.resolveAgent(id)
          checkAgent(id)
          if (session.header?.origin === 'subagent') throw refused(`Choose an ordinary ${MOMO_AGENT_NAME} session`)
          if (!presets.catalog().options.some(option => option.value === selected.value)) throw stale('Available permission presets changed.')
          presets.set(session, selected.value)
          rt.publishLocalFeed?.('agent-permission', { sessionId: id })
          return view(presets.current(session))
        })
      }
      case 'settings-list': {
        const settings = settingsService()
        if (settings === undefined) return { available: false, writable: false, namespaces: [] }
        const descriptors = settings.describe({ redactSecrets: true })
        const namespaces = Array.isArray(descriptors) ? descriptors.map(namespaceView) : []
        const webProviders = namespaces.some(entry => entry.ns === 'web')
          ? ctx.get?.('web')?.listProviders?.()
          : undefined
        return {
          available: true,
          writable: Boolean(settings.writable),
          namespaces,
          ...(webProviders === undefined ? {} : { webProviders }),
        }
      }
      case 'settings-mutate': {
        writeCheck()
        const settings = settingsService()
        if (settings === undefined) throw refused('Engine settings are not available on this host')
        if (!settings.writable) throw refused('Engine settings are read-only in this profile')
        const ns = typeof body.ns === 'string' ? body.ns.trim() : ''
        if (ns === '' || ns.length > 128) throw invalid('A settings namespace is required')
        const ops = validateOps(body.ops)
        const expectedRevision = body.expectedRevision === undefined || body.expectedRevision === null
          ? undefined
          : body.expectedRevision
        if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
          throw invalid('expectedRevision must be a non-negative integer')
        }
        try {
          await settings.mutate(ns, ops, expectedRevision)
        } catch (error) {
          if (error?.code === 'SETTINGS_CONFLICT') {
            throw stale(error.message || 'Settings changed elsewhere; reload and try again')
          }
          throw error
        }
        const updated = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === ns)
        if (updated === undefined) throw notFound(`Settings namespace "${ns}" is no longer available`)
        return namespaceView(updated)
      }
      case 'account-state': {
        const account = accountService()
        if (account === undefined) return { available: false, view: null, profile: null, balance: null }
        const view = await account.getState()
        let profile = null
        let balance = null
        if (view?.status === 'credential-stored' && body.details !== false) {
          const client = accountClientOf(body, rt)
          const [prof, bal] = await Promise.all([
            typeof account.getProfile === 'function' ? account.getProfile(client).catch(() => ({ status: 'failed' })) : null,
            typeof account.getBalance === 'function' ? account.getBalance(client).catch(() => ({ status: 'failed' })) : null,
          ])
          profile = prof
          balance = bal
        }
        return { available: true, view, profile, balance }
      }
      case 'account-signin': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const rawOrigin = body.callbackOrigin !== undefined && body.callbackOrigin !== null && body.callbackOrigin !== ''
          ? body.callbackOrigin
          : meta?.requestOrigin
        const callbackOrigin = validateCallbackOrigin(rawOrigin)
        const loginSource = body.loginSource === 'web' ? 'web' : 'desktop'
        const view = await account.startSignIn(accountClientOf(body, rt), callbackOrigin, loginSource)
        return { available: true, view }
      }
      case 'account-cancel': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const attemptId = typeof body.attemptId === 'string' ? body.attemptId.trim() : ''
        if (attemptId === '') throw invalid('An attempt id is required')
        const view = await account.cancelSignIn(attemptId)
        return { available: true, view }
      }
      case 'account-signout': {
        writeCheck()
        const account = accountService()
        if (account === undefined) throw refused('DeepSeek account is not available on this host')
        const view = await account.signOut(accountClientOf(body, rt))
        return { available: true, view }
      }
      case 'plugins-list': {
        const pm = pluginManagerService()
        if (pm === undefined) return { available: false, bundles: [], plugins: [] }
        const [bundles, plugins] = await Promise.all([
          typeof pm.listBundles === 'function' ? pm.listBundles() : [],
          typeof pm.listPlugins === 'function' ? pm.listPlugins() : [],
        ])
        return {
          available: true,
          bundles: Array.isArray(bundles) ? bundles.map(cleanBundle) : [],
          plugins: Array.isArray(plugins) ? plugins.map(cleanPlugin) : [],
        }
      }
      case 'plugins-toggle-bundle': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const bundleName = typeof body.name === 'string' ? body.name.trim() : ''
        if (bundleName === '' || typeof body.enabled !== 'boolean') throw invalid('Bundle name and enabled flag are required')
        return await rt.withEngineBundleChange(bundleName, !body.enabled, () => pm.setBundleEnabled(bundleName, body.enabled), signal)
      }
      case 'plugins-toggle-plugin': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id === '' || typeof body.enabled !== 'boolean') throw invalid('Plugin id and enabled flag are required')
        const change = () => pm.setPluginEnabled(id, body.enabled)
        return await isAutoReviewPlugin(id) ? await rt.withEngineBundleChange(AUTO_REVIEW_BUNDLE, !body.enabled, change, signal) : await change()
      }
      case 'plugins-install': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const spec = typeof body.spec === 'string' ? body.spec.trim() : ''
        // eslint-disable-next-line no-control-regex
        if (spec === '' || spec.length > MAX_SPEC_LENGTH || /[\x00-\x1f\x7f]/.test(spec)) {
          throw invalid('A valid plugin package spec is required')
        }
        const enabled = body.enabled !== false
        const registry = installRegistry(body.registry)
        return await withBuildApproval(body.buildApproval, ['direct', spec, enabled, registry], approvedBuilds => pm.installBundle(spec, {
          enabled, ...(registry ? { registry } : {}), ...(approvedBuilds ? { approvedBuilds } : {}),
        }))
      }
      case 'plugins-remove': {
        writeCheck()
        const pm = pluginManagerService()
        if (pm === undefined) throw refused('Plugin manager is not available on this host')
        const bundleName = typeof body.name === 'string' ? body.name.trim() : ''
        if (bundleName === '') throw invalid('Bundle name is required')
        return await rt.withEngineBundleChange(bundleName, true, () => pm.removeBundle(bundleName), signal)
      }
      case 'presets-list':
        return await readPresetsRoster()
      case 'presets-read': {
        const presets = agentPresetsService()
        if (presets === undefined || typeof presets.readDocument !== 'function') {
          throw refused('Agent presets are not available on this host')
        }
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id === '' || id.length > 128) throw invalid('A preset id is required')
        try {
          const doc = await presets.readDocument(id)
          return {
            id: String(doc?.agentPreset ?? id),
            content: typeof doc?.content === 'string' ? doc.content : '',
            ...(typeof doc?.name === 'string' && doc.name !== '' ? { name: doc.name } : {}),
            ...(typeof doc?.description === 'string' && doc.description !== '' ? { description: doc.description } : {}),
          }
        } catch (error) {
          if (error?.code === 'agent-preset/not-found') {
            throw notFound(error.message || `Unknown agent preset "${id}"`)
          }
          throw error
        }
      }
      case 'presets-default': {
        writeCheck()
        const settings = settingsService()
        const presets = agentPresetsService()
        if (settings === undefined || presets === undefined) {
          throw refused('Agent presets cannot be updated on this host')
        }
        if (!settings.writable) throw refused('Engine settings are read-only in this profile')
        const target = body.id === null ? null : (typeof body.id === 'string' ? body.id.trim() : '')
        if (target === '') throw invalid('A preset id or null is required')
        let current = null
        if (target !== null) {
          current = await readPresetsRoster()
          const match = current.presets.find(entry => entry.id === target)
          if (match === undefined) throw notFound(`Unknown agent preset "${target}"`)
          if (match.broken !== undefined) throw refused(`Agent preset "${target}" cannot be selected: ${match.broken}`)
        }
        const expectedRevision = Number.isInteger(body.expectedRevision) ? body.expectedRevision : undefined
        const ops = target === null
          ? [{ op: 'unset', path: ['selectedDefault'] }]
          : [{ op: 'set', path: ['selectedDefault'], value: target }]
        try {
          await settings.mutate(AGENT_PRESET_SETTINGS_NS, ops, expectedRevision)
        } catch (error) {
          if (error?.code === 'SETTINGS_CONFLICT') {
            throw stale(error.message || 'Preset settings changed elsewhere; reload and try again')
          }
          throw error
        }
        if (current !== null) {
          const descriptor = settings.describe({ redactSecrets: true }).find(entry => String(entry.ns) === AGENT_PRESET_SETTINGS_NS)
          const revision = descriptor && Number.isInteger(descriptor.revision) ? descriptor.revision : current.revision
          return {
            available: true,
            writable: Boolean(settings.writable),
            revision,
            presets: current.presets.map(entry => ({ ...entry, isDefault: entry.id === target })),
          }
        }
        return await readPresetsRoster()
      }
      case 'archived-list': {
        await rt.load()
        const ids = Array.isArray(ctx.workspaceRegistry?.archivedSessionIds)
          ? [...ctx.workspaceRegistry.archivedSessionIds]
          : []
        const restorableIds = ids.reverse().filter(id =>
          rt.selfOf?.(id) === undefined
          && rt.botOf?.(id) === undefined
          && rt.roomOf?.(id) === undefined
          && rt.pastOwners?.has?.(id) !== true)
        const byId = restorableIds.length > 0 ? await passiveSessionMap(signal) : new Map()
        const sessions = restorableIds.map((id) => {
          const meta = byId.get(id)
          return {
            id,
            title: meta?.title || '',
            updatedAt: meta?.updatedAt ?? 0,
            kind: 'classic',
            ...(meta?.cwd ? { cwd: meta.cwd } : {}),
          }
        })
        return { sessions }
      }
      case 'archived-unarchive': {
        writeCheck()
        await rt.load()
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') throw invalid('A session id is required')
        const archived = Array.isArray(ctx.workspaceRegistry?.archivedSessionIds)
          ? ctx.workspaceRegistry.archivedSessionIds
          : []
        if (!archived.includes(sessionId)) throw notFound('This session is not archived')
        const ownedByTeam = rt.selfOf?.(sessionId) !== undefined
          || rt.botOf?.(sessionId) !== undefined
          || rt.roomOf?.(sessionId) !== undefined
          || rt.pastOwners?.has?.(sessionId) === true
        if (ownedByTeam) throw refused(`Bot and group conversation segments cannot be restored into ${MOMO_AGENT_NAME}`)
        await ctx.workspaceRegistry.unarchiveSession(sessionId)
        let adoptedAgentId = null
        const ownedByAgent = rt.agentOf?.(sessionId) !== undefined
        if (!ownedByAgent && body.adopt !== false) {
          const agent = Object.values(state.agents ?? {})[0]
          if (agent !== undefined && typeof rt.adoptAgentSession === 'function') {
            try {
              await rt.adoptAgentSession(agent.id, sessionId)
              adoptedAgentId = agent.id
            } catch { /* keep unarchived even if adoption declines */ }
          }
        }
        return { sessionId, restored: true, ...(adoptedAgentId ? { adoptedAgentId } : {}) }
      }
      case 'classic-workspace-add': {
        writeCheck()
        const path = marketText(body.path, 4096)
        if (!isAbsolute(path)) throw invalid('Choose an absolute workspace folder.')
        const registry = ctx.workspaceRegistry
        if (!registry?.create) throw refused('Workspace registration is unavailable on this host.')
        const canonical = await realpath(path).catch(() => undefined)
        if (canonical === undefined || !(await stat(canonical).then(info => info.isDirectory(), () => false))) {
          throw invalid('Choose an existing workspace folder.')
        }
        if (await rt.guarded(canonical)) throw refused('Choose a folder that does not overlap with MoMo or Harness data.')
        const workspace = await registry.create(canonical)
        return { id: workspace.id, name: workspace.title }
      }
      case 'classic-sessions': {
        await rt.load()
        const agentIds = new Set()
        for (const agent of Object.values(state.agents ?? {})) {
          for (const sid of agent.sessions ?? []) agentIds.add(sid)
        }
        const { bySession, workspaces } = classicWorkspaces()
        if (agentIds.size === 0) return { sessions: [], workspaces }
        const byId = await passiveSessionMap(signal)
        const sessions = [...agentIds].map((id) => {
          const meta = byId.get(id)
          return {
            id,
            title: meta?.title ?? '',
            updatedAt: meta?.updatedAt ?? 0,
            running: meta?.running === true,
            blank: meta?.blank === true,
            ...(bySession.has(id) ? { workspaceId: bySession.get(id).id,
              ...(bySession.get(id).name ? { workspaceName: bySession.get(id).name } : {}) } : {}),
          }
        })
        return { sessions, workspaces }
      }
      default:
        throw notFound(`Unknown endpoint engine-${name}`)
    }
  }
}
