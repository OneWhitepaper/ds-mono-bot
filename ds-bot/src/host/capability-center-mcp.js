import { serviceOf } from './services.js'

const PREFIX = 'native-mcp:'
const MASK = '[redacted]'
const MAX_CONFIG_BYTES = 65_536
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/u
const CREDENTIAL = /\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}/gu
const MANAGER_NAMES = new Set(['@deepseek-ai/dsh-mcp-manager', 'cordis:mcp-manager'])
const STATES = new Set(['connected', 'connecting', 'reconnecting', 'disabled', 'closed', 'failed', 'waiting-credentials', 'waiting-authorization'])
const CONFIG_FIELDS = new Set(['transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'enabled', 'startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs', 'reconnect', 'toolLoading', 'oauth'])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const missing = () => Object.assign(new Error('This native MCP server is no longer available.'), { code: 'bot/not-found' })
const stale = () => Object.assign(new Error('MCP settings changed elsewhere. Reload before saving.'), { code: 'bot/stale' })
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value, key) => record(value) && Object.hasOwn(value, key)
const hasControl = value => Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)

function checkSignal(signal) {
  if (signal?.aborted) throw Object.assign(new Error('The MCP operation was cancelled.'), { name: 'AbortError', code: 'bot/cancelled' })
}

function nameOf(value, id = false) {
  if (typeof value !== 'string' || (id && !value.startsWith(PREFIX))) throw invalid('Choose a valid native MCP server.')
  const name = id ? value.slice(PREFIX.length) : value
  if (!SERVER_NAME.test(name) || FORBIDDEN.has(name)) throw invalid('Use a server name with 1 to 32 letters, digits, underscores or hyphens.')
  return name
}

function bodyName(body) {
  const name = body.id === undefined ? nameOf(body.name) : nameOf(body.id, true)
  if (body.name !== undefined && nameOf(body.name) !== name) throw invalid('Renaming an MCP server requires a new entry.')
  return name
}

function checkData(value, depth = 0, count = { nodes: 0 }) {
  if (++count.nodes > 2048 || depth > 8) throw invalid('The MCP configuration is too large or deeply nested.')
  if (typeof value === 'string') {
    if (value.length > 8192 || hasControl(value)) throw invalid('Use shorter MCP configuration values without control characters.')
  } else if (Array.isArray(value)) {
    if (value.length > 256) throw invalid('Use at most 256 MCP configuration array entries.')
    for (const item of value) checkData(item, depth + 1, count)
  } else if (record(value)) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && proto !== Object.prototype) throw invalid('MCP configuration must contain plain JSON values.')
    const entries = Object.entries(value)
    if (entries.length > 128) throw invalid('Use at most 128 MCP configuration fields per object.')
    for (const [key, item] of entries) {
      if (FORBIDDEN.has(key) || key.length === 0 || key.length > 128 || hasControl(key)) throw invalid('Invalid MCP configuration field.')
      checkData(item, depth + 1, count)
    }
  } else if (value !== null && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
    throw invalid('MCP configuration must contain plain JSON values.')
  }
}

function checkConfig(config) {
  if (!record(config)) throw invalid('An MCP configuration object is required.')
  checkData(config)
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_CONFIG_BYTES) throw invalid('The MCP configuration is too large.')
  if (Object.keys(config).some(key => !CONFIG_FIELDS.has(key))) throw invalid('Unsupported MCP configuration field.')
  if (config.transport !== 'stdio' && config.transport !== 'streamable-http') throw invalid('Choose stdio or streamable-http transport.')
  for (const key of ['command', 'cwd', 'url']) {
    if (own(config, key) && typeof config[key] !== 'string') throw invalid('MCP transport fields must be text.')
  }
  if (own(config, 'args') && (!Array.isArray(config.args) || config.args.some(value => typeof value !== 'string'))) throw invalid('MCP arguments must be an array of text values.')
  for (const key of ['env', 'headers']) {
    if (own(config, key) && (!record(config[key]) || Object.values(config[key]).some(value => typeof value !== 'string'))) throw invalid('MCP environment and headers must contain text values.')
  }
  if (own(config, 'enabled') && typeof config.enabled !== 'boolean') throw invalid('MCP enabled must be true or false.')
  return config
}

function credentialView(value) {
  if (!value) return value
  const tokens = [...value.matchAll(CREDENTIAL)].map(match => match[0])
  if (tokens.length === 0) return MASK
  const rest = value.replace(CREDENTIAL, '')
  return /^(?:Bearer |Basic )?$/u.test(rest) ? value : MASK + tokens.join('')
}

function urlView(value) {
  return value
    .replace(/\/\/([^/@?#]*)@/u, (_match, content) => `//${credentialView(content)}@`)
    .replace(/([?&][^=&#]*=)([^&#]*)/gu, (_match, prefix, content) => prefix + credentialView(content))
    .replace(/#.*$/u, `#${MASK}`)
}

function configView(value, path = [], redact = value => value) {
  if (Array.isArray(value)) return value.map((entry, index) => configView(entry, [...path, String(index)], redact))
  if (record(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !FORBIDDEN.has(key)).map(([key, entry]) => [key, configView(entry, [...path, key], redact)]))
  }
  if (typeof value !== 'string') return value
  const safe = redact(value)
  if (safe !== value) return safe
  if (path[0] === 'env' || path[0] === 'headers' || /secret|password|token|api[-_]?key/iu.test(path.at(-1) ?? '')) return credentialView(value)
  if (path[0] === 'args') return /^--?[A-Za-z][A-Za-z0-9_-]*$/u.test(value) ? value : credentialView(value)
  if (path[0] === 'url') return urlView(value)
  if (path[0] === 'command' && /\s|[?=&]/u.test(value)) return credentialView(value)
  return value
}

function hasMask(value) {
  if (typeof value === 'string') return value.includes(MASK)
  if (Array.isArray(value)) return value.some(hasMask)
  return record(value) && Object.values(value).some(hasMask)
}

function same(a, b) { return JSON.stringify(a) === JSON.stringify(b) }

function editOps(current, next, path, hidden, ops = []) {
  if (same(current, next)) return ops
  if (typeof next === 'string' && hasMask(next)) throw invalid('Replace a changed masked value with a credential reference before saving.')
  if (Array.isArray(next) && hasMask(next)) {
    if (!Array.isArray(current) || next.length !== current.length) throw invalid('Replace masked arguments before changing the argument list.')
    next.forEach((value, index) => editOps(current[index], value, [...path, String(index)], hidden, ops))
    return ops
  }
  if (record(next)) {
    for (const [key, value] of Object.entries(next)) editOps(current?.[key], value, [...path, key], hidden, ops)
    for (const key of Object.keys(record(current) ? current : {})) {
      const target = [...path, key]
      if (own(next, key) || hasMask(current[key]) || hidden.some(secret => target.every((part, index) => secret[index] === part))) continue
      ops.push({ op: 'unset', path: target })
    }
  } else {
    if (hidden.some(secret => path.length < secret.length && path.every((part, index) => secret[index] === part))) throw invalid('Keep hidden MCP settings when editing this field.')
    ops.push({ op: 'set', path, value: next })
  }
  return ops
}

function managerSchema(descriptor) {
  const schema = descriptor?.schema
  const node = value => typeof value === 'number' ? schema?.refs?.[value] : value
  const root = schema?.uid === undefined ? schema : node(schema.uid)
  const servers = node(root?.dict?.servers)
  const entry = node(servers?.inner)
  const fields = entry?.dict
  if (root?.type !== 'object' || servers?.type !== 'dict' || entry?.type !== 'object' || !record(fields)) return false
  const transport = node(fields.transport)
  const transports = (transport?.list ?? []).map(value => node(value)?.value).sort()
  return same(transports, ['stdio', 'streamable-http']) && ['command', 'url', 'args', 'env', 'headers', 'enabled'].every(key => own(fields, key))
}

function settingsDescriptor(ctx, descriptors) {
  const editor = serviceOf(ctx, 'configEditor')
  if (typeof editor?.entries === 'function') {
    const ids = editor.entries().filter(entry => MANAGER_NAMES.has(entry.options?.name)).map(entry => entry.options.id)
    if (ids.length) return ids.length === 1 ? descriptors.find(row => row.ns === ids[0]) : undefined
  }
  const candidates = descriptors.filter(managerSchema)
  return candidates.length === 1 ? candidates[0] : undefined
}

function reasonOf(view, origin) {
  if (view?.configured === false) return 'This removed server is retained until its cleanup completes.'
  switch (view?.status?.state) {
    case 'disabled': return 'Disabled in global MCP configuration.'
    case 'waiting-credentials': return 'Waiting for a configured credential reference.'
    case 'waiting-authorization': return 'Authorization is required in the source MCP settings.'
    case 'failed': return view.status.reason === 'cleanup' ? 'Cleanup is incomplete. Restart the host before retrying.' : 'The MCP connection failed. Use Probe or Restart for diagnostics.'
    case 'closed': return 'The MCP connection is closed.'
    case 'reconnecting': return 'The native MCP manager is reconnecting.'
    case 'connecting': return 'The native MCP manager is connecting.'
    default: return origin === 'plugin' ? 'Managed by the plugin that registered this server.' : undefined
  }
}

function inlineValues(config) {
  const values = []
  const add = value => {
    if (typeof value === 'string' && value && !value.includes('${credential:')) values.push(value)
  }
  for (const value of Object.values(config?.env ?? {})) add(value)
  for (const value of Object.values(config?.headers ?? {})) {
    add(value)
    if (typeof value === 'string') add(value.replace(/^(?:Bearer|Basic)\s+/iu, ''))
  }
  for (const value of config?.args ?? []) if (!/^--?[A-Za-z][A-Za-z0-9_-]*$/u.test(value)) add(value)
  if (typeof config?.url === 'string') {
    try {
      const url = new URL(config.url)
      add(decodeURIComponent(url.username)); add(decodeURIComponent(url.password))
      for (const value of url.searchParams.values()) add(value)
    } catch { /* Invalid endpoints remain the manager's validation responsibility. */ }
  }
  return values.sort((a, b) => b.length - a.length)
}

function toolName(value, secrets, redact) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || hasControl(value) || /\s/u.test(value)) return undefined
  let result = value
  for (const secret of secrets) result = result.split(secret).join(MASK).split(encodeURIComponent(secret)).join(MASK)
  return redact(result.replace(/\b(?:sk-|sk_|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}/gu, MASK))
}

function probeView(raw, config, redact) {
  const result = {
    ok: raw?.ok === true,
    closeConfirmed: raw?.closeConfirmed === true,
    durationMs: Number.isFinite(raw?.durationMs) && raw.durationMs >= 0 ? Math.min(raw.durationMs, 86_400_000) : 0,
  }
  if (result.ok) {
    const secrets = inlineValues(config)
    result.toolNames = (Array.isArray(raw.toolNames) ? raw.toolNames : []).slice(0, 512).map(name => toolName(name, secrets, redact)).filter(Boolean)
    result.truncated = raw.truncated === true || (raw.toolNames?.length ?? 0) > 512
  } else {
    result.stage = raw?.stage === 'list' ? 'list' : 'connect'
    result.message = result.stage === 'list' ? 'The server connected but its tools could not be listed.' : 'The MCP server could not be connected.'
  }
  if (raw?.cleanupError !== undefined) result.cleanupError = 'MCP cleanup did not finish successfully. Restart the host before retrying.'
  return result
}

export function createMcpCenter(rt) {
  const { ctx } = rt
  const probes = new Map()
  const pending = new Map()
  const service = name => serviceOf(ctx, name)
  const runtimeView = value => {
    const tokens = [...value.matchAll(CREDENTIAL)].map(match => match[0])
    const literal = value.replace(CREDENTIAL, '')
    try {
      return (rt.redactSecrets?.(literal) ?? literal) === literal ? value : MASK + tokens.join('')
    } catch { return MASK + tokens.join('') }
  }
  const viewConfig = value => configView(value, [], runtimeView)
  const isReadOnly = () => {
    const value = rt.readOnly?.()
    return value !== undefined && value !== false
  }

  function snapshot(signal) {
    checkSignal(signal)
    const manager = service('mcpManager')
    if (typeof manager?.list !== 'function') return { items: [], nativeMcpAvailable: false, warnings: ['Native MCP management is unavailable on this host.'] }
    const settings = service('settings')
    const warnings = []
    let complete = true
    const hiddenIdentity = () => {
      complete = false
      const warning = 'Some native MCP identities contain saved secrets and are hidden. Manage them through their source settings.'
      if (!warnings.includes(warning)) warnings.push(warning)
    }
    let descriptor
    try {
      const descriptors = settings?.describe?.({ redactSecrets: true })
      descriptor = settingsDescriptor(ctx, Array.isArray(descriptors) ? descriptors : [])
    } catch {
      complete = false
      warnings.push('Native MCP configuration could not be read. Configuration editing is unavailable.')
    }
    if (descriptor !== undefined && (typeof descriptor.ns !== 'string' || runtimeView(descriptor.ns) !== descriptor.ns)) {
      hiddenIdentity()
      descriptor = undefined
    }
    let configured = record(descriptor?.value?.servers) ? descriptor.value.servers : undefined
    if (configured === undefined) {
      try { configured = manager.config?.servers?.get?.() } catch { complete = false }
    }
    if (!record(configured)) configured = {}
    let runtime = []
    try {
      const views = manager.list()
      if (Array.isArray(views)) runtime = views.slice(0, 2048)
      else throw new TypeError('Invalid MCP list')
    } catch {
      complete = false
      warnings.push('Native MCP connection status could not be read.')
    }
    if (descriptor === undefined) {
      if (settings !== undefined) complete = false
      warnings.push('The native MCP settings owner is unavailable or ambiguous. Configuration editing is unavailable.')
    }
    const runtimeByName = new Map(runtime.filter(view => typeof view?.name === 'string' && SERVER_NAME.test(view.name) && !FORBIDDEN.has(view.name)).map(view => [view.name, view]))
    const allNames = [...new Set([...Object.keys(configured), ...runtimeByName.keys()])].filter(name => SERVER_NAME.test(name) && !FORBIDDEN.has(name)).slice(0, 2048)
    const names = allNames.filter(name => runtimeView(name) === name)
    if (names.length !== allNames.length) hiddenIdentity()
    const writable = descriptor !== undefined && settings?.writable === true && typeof settings.mutate === 'function' && !isReadOnly()
    const items = names.map(name => {
      const view = runtimeByName.get(name)
      const managed = own(configured, name)
      const origin = managed ? (own(descriptor?.base?.servers, name) ? 'builtin' : own(descriptor?.user?.servers, name) ? 'user' : 'builtin') : view?.configured === true ? 'plugin' : 'builtin'
      const status = STATES.has(view?.status?.state) ? view.status.state : 'configured'
      const editable = writable && own(descriptor.value?.servers, name)
      return {
        id: PREFIX + name, kind: 'mcp', owner: 'native-mcp', name,
        description: configured[name]?.transport === 'stdio' ? 'Native MCP server using a local command.' : configured[name]?.transport === 'streamable-http' ? 'Native MCP server using Streamable HTTP.' : 'Native managed MCP server.',
        origin, scopeLabel: 'Global MCP configuration', status,
        ...(reasonOf(view, origin) === undefined ? {} : { reason: reasonOf(view, origin) }),
        ...(managed ? { enabled: configured[name]?.enabled !== false } : {}),
        editable, removable: editable && own(descriptor.user?.servers, name) && !own(descriptor.base?.servers, name),
      }
    })
    return { items, nativeMcpAvailable: true, complete, ...(warnings.length ? { warnings } : {}),
      ...(descriptor === undefined ? {} : { namespace: descriptor.ns, revision: descriptor.revision }),
      manager, settings, descriptor, configured, runtimeByName,
    }
  }

  function stamp(state, name) { return JSON.stringify([state.namespace, state.revision, state.configured[name], state.runtimeByName.get(name)?.status?.connectedAt]) }

  function detail(state, name) {
    const row = state.items.find(item => item.name === name)
    if (row === undefined) throw missing()
    const cached = probes.get(name)
    if (cached !== undefined && cached.stamp !== stamp(state, name)) probes.delete(name)
    return { ...row,
      ...(state.descriptor === undefined ? {} : { namespace: state.namespace, revision: state.revision }),
      ...(own(state.descriptor?.value?.servers, name) ? { config: viewConfig(state.descriptor.value.servers[name]) } : {}),
      ...(probes.has(name) ? { tools: probes.get(name).tools.map(tool => ({ name: runtimeView(tool.name) })) } : {}),
    }
  }

  async function list(signal) {
    const { items, nativeMcpAvailable, complete, warnings, namespace, revision } = snapshot(signal)
    return { items, nativeMcpAvailable, ...(complete === undefined ? {} : { complete }), ...(warnings === undefined ? {} : { warnings }), ...(namespace === undefined ? {} : { namespace, revision }) }
  }

  async function read(id, signal) { return detail(snapshot(signal), nameOf(id, true)) }

  async function endpoint(action, body = {}, signal) {
    checkSignal(signal)
    if (!['save', 'toggle', 'delete', 'probe', 'restart'].includes(action)) throw invalid('Unknown native MCP operation.')
    if (!record(body)) throw invalid('An MCP request object is required.')
    checkData(body)
    const name = bodyName(body)
    if (isReadOnly()) throw Object.assign(new Error('MCP management is unavailable in read-only mode.'), { code: 'bot/read-only' })
    if (action === 'save') checkConfig(body.config)
    if (action === 'toggle' && typeof body.enabled !== 'boolean') throw invalid('MCP enabled must be true or false.')
    if (!['probe', 'restart'].includes(action) && (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)) throw invalid('A non-negative expectedRevision from the current MCP settings is required.')
    const state = snapshot(signal)
    if (!state.nativeMcpAvailable) throw refused('Native MCP management is unavailable on this host.')
    if (runtimeView(name) !== name) throw missing()
    const existing = state.items.find(row => row.name === name)
    if (action === 'probe' || action === 'restart') {
      if (existing === undefined) throw missing()
      if (state.runtimeByName.get(name)?.configured !== true) throw refused('This server is no longer configured in the native MCP manager.')
      if (typeof state.manager[action] !== 'function') throw refused('This MCP diagnostic is unavailable on this host.')
      const active = pending.get(name)
      if (active !== undefined) {
        if (active.action !== action) throw refused('Another MCP diagnostic is already running for this server.')
        return active.promise
      }
      const promise = Promise.resolve().then(async () => {
        try {
          if (action === 'restart') {
            probes.delete(name)
            await state.manager.restart(name)
            checkSignal(signal)
            return detail(snapshot(signal), name)
          }
          const raw = await state.manager.probe(name, { signal: signal ?? AbortSignal.timeout(15_000), timeoutMs: 10_000, maxPages: 16, maxToolNames: 512 })
          checkSignal(signal)
          const probe = probeView(raw, state.configured[name], runtimeView)
          const refreshed = snapshot(signal)
          if (probe.ok && probe.closeConfirmed && !probe.cleanupError && stamp(refreshed, name) === stamp(state, name)) {
            if (probes.size >= 128) probes.delete(probes.keys().next().value)
            probes.set(name, { stamp: stamp(state, name), tools: probe.toolNames.map(tool => ({ name: tool })) })
          } else probes.delete(name)
          return { ...detail(refreshed, name), probe }
        } catch (error) {
          probes.delete(name)
          checkSignal(signal)
          if (error?.code === 'bot/not-found') throw error
          throw refused(action === 'probe' ? 'The native MCP probe could not complete.' : 'The native MCP server could not be restarted.')
        } finally { pending.delete(name) }
      })
      pending.set(name, { action, promise })
      return promise
    }
    if (state.descriptor === undefined || state.settings?.writable !== true || typeof state.settings.mutate !== 'function') throw refused('Native MCP configuration is read-only or unavailable on this host.')
    if (state.revision !== body.expectedRevision) throw stale()
    if (existing !== undefined && !existing.editable) throw refused('Manage this MCP server through the plugin that owns it.')
    if (action !== 'save' && existing === undefined) throw missing()
    if (action === 'save' && body.id !== undefined && existing === undefined) throw missing()
    if (action === 'save' && body.id === undefined && existing !== undefined) throw refused('A native MCP server already uses this name. Edit the existing entry.')
    let ops
    if (action === 'delete') {
      if (!existing.removable) throw refused('Inherited MCP servers can be overridden or disabled, but cannot be removed.')
      ops = [{ op: 'unset', path: ['servers', name] }]
    } else if (action === 'toggle') {
      ops = [{ op: 'set', path: ['servers', name, 'enabled'], value: body.enabled }]
    } else if (existing === undefined) {
      if (hasMask(body.config)) throw invalid('Use credential references instead of masked values for a new MCP server.')
      ops = [{ op: 'set', path: ['servers', name], value: body.config }]
    } else {
      const hidden = (state.descriptor.secrets ?? []).filter(secret => Array.isArray(secret.path)).map(secret => secret.path)
      ops = editOps(viewConfig(state.descriptor.value.servers[name]), body.config, ['servers', name], hidden)
    }
    checkSignal(signal)
    try { if (ops.length) await state.settings.mutate(state.namespace, ops, body.expectedRevision) }
    catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT') throw stale()
      throw refused('The native MCP configuration could not be saved. Check its transport fields and credential references.')
    }
    probes.delete(name)
    if (action === 'delete') return { ok: true, id: PREFIX + name }
    return detail(snapshot(signal), name)
  }

  return { list, read, endpoint }
}
