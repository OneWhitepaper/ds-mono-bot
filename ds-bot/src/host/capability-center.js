import { createHash } from 'node:crypto'
import { createMcpCenter } from './capability-center-mcp.js'
import { serviceOf } from './services.js'
import { currentSession } from './threads.js'
import { INSTALLED_SKILL_PROVIDER } from './capability-installed-runtime.js'

const MAX_ITEMS = 1500
const MAX_CONTENT = 250_000
const actions = new Set(['list', 'read', 'mcp-save', 'mcp-toggle', 'mcp-delete', 'mcp-probe', 'mcp-restart'])
const errorCodes = new Set(['bot/invalid', 'bot/refused', 'bot/not-found', 'bot/stale', 'bot/read-only', 'bot/cancelled'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const knownId = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
const error = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })
const missing = () => error('not-found', 'This capability or conversation is unavailable.')
const ownerId = (owner, id) => `${owner}:${encodeURIComponent(id)}`
const skillId = skill => `skill:${encodeURIComponent(skill.name)}:${createHash('sha256').update(JSON.stringify([
  skill.provider, skill.source, skill.path ?? '', skill.name,
])).digest('hex').slice(0, 20)}`

function originOf(skill) {
  if (skill.source?.startsWith('project-')) return 'workspace'
  if (skill.source?.startsWith('user-')) return 'user'
  if (skill.source === 'bundled') return 'builtin'
  return 'plugin'
}

export function install(rt) {
  const { ctx, state } = rt
  const native = createMcpCenter(rt)
  const clean = (value, limit = 2000) => {
    const text = String(value ?? '')
    return String(rt.redactSecrets?.(text) ?? text).slice(0, limit)
  }
  const contentView = value => {
    const content = clean(value, MAX_CONTENT + 1)
    if (content.length > MAX_CONTENT) throw error('refused', 'This skill is too large to preview or import. Manage it through its source.')
    return content
  }
  const readonly = () => rt.readOnly?.() !== undefined
  const archived = id => serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(id) === true
  const rejectedSession = id => archived(id) || rt.taskOwners?.has(id) || rt.pastOwners?.has(id) || rt.roomOwners?.has(id)

  function contextsView() {
    const contexts = []
    const seen = new Set()
    const add = item => {
      if (!knownId(item.sessionId) || seen.has(item.sessionId) || rejectedSession(item.sessionId)) return
      seen.add(item.sessionId)
      contexts.push(item)
    }
    for (const bot of Object.values(state.bots ?? {})) {
      add({ sessionId: currentSession(bot), label: clean(bot.name || 'Bot', 160), kind: 'bot', botId: bot.id })
      for (const conversation of bot.conversations ?? []) {
        if (conversation.archived) continue
        add({ sessionId: conversation.sessionId, label: clean(`${bot.name || 'Bot'} · ${conversation.title || 'Conversation'}`, 160), kind: 'bot', botId: bot.id })
      }
    }
    for (const owner of Object.values(state.agents ?? {})) {
      for (const sessionId of owner.sessions ?? []) {
        if (rt.agentOf?.(sessionId)?.id !== owner.id || rt.isBotSession?.(sessionId) || rt.selfOf?.(sessionId) !== undefined) continue
        add({ sessionId, label: clean(`${owner.name || 'Agent'} · ${sessionId.slice(-8)}`, 160), kind: 'agent' })
      }
    }
    return contexts
  }

  async function observation(sessionId, signal) {
    const contexts = contextsView()
    const currentContext = sessionId === undefined ? null : contexts.find(item => item.sessionId === sessionId)
    if (sessionId !== undefined && !currentContext) throw missing()
    const warnings = []
    let complete = true
    const incomplete = message => { complete = false; warnings.push(clean(message, 500)) }
    const local = currentContext !== null && rt.isLocalAgentSession?.(sessionId) === true
    let agent
    if (local) incomplete('This Bot runs in a local agent CLI. Its own skills and MCP tools cannot be confirmed from the Harness catalog.')
    else if (currentContext !== null) {
      try {
        agent = await rt.resolveAgent(sessionId)
        if (agent?.session?.id !== sessionId || !agent.ctx) throw missing()
      } catch {
        agent = undefined
        incomplete('The selected conversation catalog is unavailable. Try again after opening the conversation.')
      }
    }
    signal?.throwIfAborted()
    if (currentContext && !contextsView().some(item => item.sessionId === sessionId)) throw missing()
    let cwd
    let directoryAvailable = true
    if (agent) {
      try {
        const directories = serviceOf(agent.ctx, 'workingDirectory')
        cwd = typeof directories?.get === 'function' ? directories.get(agent.session) : agent.session.header?.cwd
      } catch {
        directoryAvailable = false
        incomplete('The selected conversation working directory is unavailable. Skill discovery cannot be confirmed.')
      }
    }
    const options = { ...(agent ? { scope: agent, cwd } : {}), signal }
    const skills = serviceOf(agent?.ctx ?? ctx, 'skills')
    const tools = serviceOf(agent?.ctx ?? ctx, 'tools')
    let snapshot = { skills: [], complete: false }
    let toolNames
    if (agent) {
      try {
        const ownedRegistry = rt.codeModeRegistryFor?.(agent)
        const enumerate = ownedRegistry ? () => ownedRegistry.native.getAll(agent)
          : typeof tools?.getAll === 'function' ? () => tools.getAll(agent)
            : typeof tools?.definitions === 'function' ? () => tools.definitions(agent) : undefined
        if (enumerate) {
          const definitions = await enumerate()
          toolNames = definitions.map(item => item?.name).filter(name => knownId(name)
            && (typeof tools.executable !== 'function' || tools.executable(name, agent) !== undefined)).slice(0, MAX_ITEMS)
        } else incomplete('The selected conversation tool catalog is unavailable.')
      } catch {
        incomplete('The selected conversation tool catalog is unavailable.')
      }
    }
    let library = []
    let plugins = []
    let installed = []
    let nativeView = { items: [], nativeMcpAvailable: false }
    const tasks = [
      async () => {
        if (!rt.capabilityInstaller) return
        try {
          const result = await rt.capabilityInstaller.rows(sessionId, signal)
          if (!Array.isArray(result)) throw new Error()
          installed = result
        } catch { incomplete('The installed capability catalog is unavailable.') }
      },
      async () => {
        try {
          if (typeof rt.capabilityLibraryView !== 'function') throw new Error()
          const result = await rt.capabilityLibraryView()
          if (!Array.isArray(result)) throw new Error()
          library = result
        } catch { incomplete('The shared capability library is unavailable.') }
      },
      async () => {
        try {
          if (typeof rt.pluginEndpoint !== 'function') throw new Error()
          const result = await rt.pluginEndpoint('list', {}, signal)
          if (!Array.isArray(result?.plugins)) throw new Error()
          plugins = result.plugins.filter(item => item?.kind === 'mcp' && item.installed === true)
          if (result.catalog?.errors?.length) incomplete('The plugin catalog is incomplete; saved MCP entries are still shown.')
        } catch { incomplete('The Bot plugin MCP catalog is unavailable.') }
      },
      async () => {
        try {
          const result = await native.list(signal)
          if (!Array.isArray(result?.items)) throw new Error()
          nativeView = result
          if (nativeView.complete === false) incomplete('The native MCP catalog is incomplete.')
          for (const warning of nativeView.warnings ?? []) warnings.push(clean(warning, 500))
        } catch { incomplete('The native MCP catalog is unavailable.') }
      },
      async () => {
        if (local || !directoryAvailable || (currentContext && !agent)) return
        try {
          if (typeof skills?.snapshot !== 'function') throw new Error()
          const result = await skills.snapshot(options)
          if (!Array.isArray(result?.skills)) throw new Error()
          snapshot = result
          if (snapshot.complete !== true) incomplete('Skill discovery is incomplete. Some skills may be missing.')
        } catch { incomplete('Skill discovery is incomplete because the skill catalog is unavailable.') }
      },
    ]
    await Promise.all(tasks.map(task => task()))
    signal?.throwIfAborted()
    if (currentContext !== null && !local && !agent) snapshot = { skills: [], complete: false }
    const bot = currentContext?.kind === 'bot' ? state.bots?.[currentContext.botId] : undefined
    const includes = (attached, name) => attached?.some(entry => entry === name
      || library.find(item => item.name === entry && item.kind === 'pack')?.items?.includes(name)) === true
    const modeFor = (owner, name) => includes(owner?.capabilities, name) ? 'always' : includes(owner?.packs, name) ? 'catalog' : 'off'
    const directModeFor = (owner, name) => owner?.capabilities?.includes(name) ? 'always' : owner?.packs?.includes(name) ? 'catalog' : 'off'
    const inheritedFor = (owner, name) => library.filter(item => item.kind === 'pack' && item.items?.includes(name)
      && [...(owner?.capabilities ?? []), ...(owner?.packs ?? [])].includes(item.name)).map(item => item.name)
    const associatedBots = name => Object.values(state.bots ?? {}).filter(owner => modeFor(owner, name) !== 'off').map(owner => owner.id)
    const toolsFor = prefixes => toolNames?.filter(name => prefixes.some(prefix => name.startsWith(prefix)))
    const mounted = item => {
      if (item.kind === 'mcp') return (toolsFor([`mcp__${item.name}__`])?.length ?? 0) > 0
      // The invocation-neutral registry does not expose the model loader's identity or exclusions.
      if (item.kind === 'skill') return false
      const children = (item.items ?? []).map(name => library.find(child => child.name === name && child.kind !== 'pack'))
      return children.length > 0 && children.every(child => child && mounted(child))
    }
    const skillAvailability = () => toolNames === undefined
      ? { status: 'unknown', reason: 'The model skill loader could not be inspected in this conversation.' }
      : !toolNames.includes('skill')
        ? { status: 'unavailable', reason: 'The model skill loader is not executable in this conversation.' }
        : { status: 'unknown', reason: 'The public skill registry does not confirm the model loader source or skill filters.' }
    const capabilityStatus = (item, mode) => {
      if (!currentContext) return { status: 'configured' }
      if (local) return { status: 'unknown', reason: 'The local agent CLI controls its own skills and MCP tools.' }
      if (!bot) return { status: 'unavailable', reason: 'Shared team capabilities are assigned to Bots, not ordinary Agent sessions.' }
      if (mode === 'off') return { status: 'disabled', reason: 'This capability is not assigned to this Bot.' }
      if (item.kind === 'mcp' && item.transport === 'stdio' && item.approved !== true) return { status: 'needs-approval', reason: 'This local MCP server needs user approval.' }
      if (item.kind === 'skill') return skillAvailability()
      if (mounted(item)) return { status: 'ready' }
      if (mode === 'catalog') return { status: 'catalog', reason: 'Available on demand; it is not confirmed as loaded in this conversation.' }
      return { status: 'unknown', reason: 'Assigned to this Bot, but availability in this conversation has not been confirmed.' }
    }
    const learned = rt.learningLearnedView?.() ?? {}
    const rows = library.filter(item => ['skill', 'mcp', 'pack'].includes(item?.kind) && knownId(item.name)).map(item => {
      const mode = modeFor(bot, item.name)
      const availability = capabilityStatus(item, mode)
      const inheritedFrom = inheritedFor(bot, item.name)
      return {
        id: ownerId('capability', item.name), sourceId: item.name, kind: item.kind, name: clean(item.name, 200), description: clean(item.description),
        origin: Object.values(learned).some(names => Array.isArray(names) && names.includes(item.name)) ? 'learned' : 'user',
        owner: 'capability', source: 'Shared library', scopeLabel: 'Bot team', botIds: associatedBots(item.name),
        ...(currentContext ? { mode, directMode: directModeFor(bot, item.name), inheritedFrom } : {}),
        ...availability, editable: !readonly(), removable: !readonly(),
      }
    })
    for (const plugin of plugins) {
      if (!knownId(plugin.id)) continue
      const assigned = Object.values(state.bots ?? {}).filter(owner => !plugin.offFor?.includes(owner.id)).map(owner => owner.id)
      let status = plugin.desired === false ? 'disabled' : plugin.status === 'error' ? 'error' : 'configured'
      let reason = plugin.status === 'error' ? 'The Bot plugin reported an MCP error. Manage its source to inspect the configuration.' : undefined
      if (currentContext) {
        if (local) { status = 'unknown'; reason = 'The local agent CLI controls its own MCP tools.' }
        else if (!bot || plugin.offFor?.includes(bot.id)) { status = 'unavailable'; reason = 'This Bot plugin MCP server is not assigned to this conversation.' }
        else if ((toolsFor(plugin.toolPrefixes ?? [])?.length ?? 0) > 0 && plugin.desired !== false) status = 'ready'
        else if (status === 'configured') { status = 'unknown'; reason = 'Configured in Bot plugins; tools are not confirmed in this conversation.' }
      }
      rows.push({
        id: ownerId('plugin', plugin.id), sourceId: plugin.id, kind: 'mcp', name: clean(plugin.name || plugin.id, 200), description: clean(plugin.description),
        origin: 'plugin', owner: 'plugin', source: clean(plugin.sourceName || 'Bot plugins', 200), scopeLabel: 'Bot team', botIds: assigned,
        status, ...(reason ? { reason } : {}), editable: false, removable: false, manageSource: { page: 'plugins', id: plugin.id },
      })
    }
    for (const item of nativeView.items) {
      if (!knownId(item?.id) || !item.id.startsWith('native-mcp:')) continue
      const prefixes = nativePrefixes(item)
      const connected = item.status === 'ready' || item.status === 'connected'
      let status = connected ? 'configured' : item.status
      let reason = item.reason ? clean(item.reason, 500) : undefined
      if (local) { status = 'unknown'; reason = 'The local agent CLI controls its own MCP tools.' }
      else if (currentContext && connected) {
        status = (toolsFor(prefixes)?.length ?? 0) > 0 ? 'ready' : 'unknown'
        if (status === 'unknown') reason = 'The MCP manager is connected; tools are not confirmed in this conversation.'
      }
      rows.push({ ...item, status, connectionStatus: item.status, ...(reason ? { reason } : {}), editable: item.editable === true && !readonly(), removable: item.removable === true && !readonly() })
    }
    for (const item of installed) {
      if (item.owner !== 'installed' || !knownId(item.id) || !['skill', 'mcp', 'plugin'].includes(item.kind)) continue
      let status = item.status
      let reason = item.reason
      if (currentContext && item.kind === 'mcp' && item.status === 'connected') {
        status = item.tools?.length > 0 && item.tools.every(name => toolNames?.includes(name)) ? 'ready' : 'unknown'
        if (status === 'unknown') reason = 'Installed MCP tools are not confirmed as executable in this conversation.'
      }
      rows.push({ ...item, status, ...(reason ? { reason: clean(reason, 500) } : {}), removable: item.removable === true && !readonly(),
        ...(item.kind === 'plugin' ? { manageSource: { page: 'engine-settings' } } : {}) })
    }
    for (const skill of snapshot.skills) {
      if (skill?.provider === INSTALLED_SKILL_PROVIDER) continue
      if (!knownId(skill?.name) || !knownId(skill.provider) || !knownId(skill.source)) continue
      const origin = originOf(skill)
      const availability = currentContext ? skillAvailability() : { status: 'configured' }
      let { status, reason } = availability
      if (skill.invocation?.modelInvocable !== true) {
        status = 'disabled'
        reason = 'This skill is disabled for model invocation.'
      }
      rows.push({
        id: skillId(skill), sourceId: skill.name, kind: 'skill', name: clean(skill.name, 200), description: clean(skill.description), origin, owner: 'skill',
        source: clean(skill.source, 200), scopeLabel: origin === 'workspace' ? 'Working folder' : origin === 'plugin' ? 'Plugin catalog' : 'Harness skill catalog',
        status, ...(reason ? { reason } : {}), editable: false, removable: false,
        manageSource: skill.path ? { page: 'workspace', path: clean(skill.path, 4000) } : origin === 'plugin' ? { page: 'plugins', id: clean(skill.provider, 200) } : { page: 'engine-settings' },
      })
    }
    if (currentContext && !local) {
      const prefixesOf = row => row.owner === 'capability' ? [`mcp__${row.sourceId}__`]
        : row.owner === 'plugin' ? plugins.find(plugin => plugin.id === row.sourceId)?.toolPrefixes ?? []
          : row.owner === 'installed' ? [...new Set((row.tools ?? []).map(name => /^(mcp__.+?__)/u.exec(name)?.[1]).filter(Boolean))] : nativePrefixes(row)
      const servers = rows.filter(row => row.kind === 'mcp' && !['disabled', 'unavailable', 'needs-approval'].includes(row.status))
      for (const row of servers) {
        if (row.status !== 'ready') continue
        const names = toolsFor(prefixesOf(row)) ?? []
        if (servers.some(other => other.id !== row.id && names.some(name => prefixesOf(other).some(prefix => name.startsWith(prefix))))) {
          row.status = 'unknown'
          row.reason = 'This MCP tool namespace overlaps another source. Its owner cannot be confirmed from tool names alone.'
        }
      }
      for (const row of rows) {
        if (row.owner !== 'capability' || row.kind !== 'pack' || row.status !== 'ready') continue
        const pack = library.find(item => item.name === row.sourceId)
        if (pack.items.some(name => rows.find(child => child.id === ownerId('capability', name))?.status !== 'ready')) {
          row.status = 'unknown'
          row.reason = 'Some capabilities in this pack are not confirmed in this conversation.'
        }
      }
    }
    if (rows.length > MAX_ITEMS) incomplete('The catalog is too large to show completely. Narrow its source and refresh.')
    return {
      view: { items: rows.slice(0, MAX_ITEMS), contexts, currentContext, complete, warnings: [...new Set(warnings)], nativeMcpAvailable: nativeView.nativeMcpAvailable === true,
        ...(nativeView.namespace !== undefined ? { nativeMcpNamespace: nativeView.namespace } : {}), ...(nativeView.revision !== undefined ? { nativeMcpRevision: nativeView.revision } : {}) },
      skills, options, library, plugins, toolNames, snapshot,
    }
  }

  function nativePrefixes(item) {
    const name = item.id.slice('native-mcp:'.length)
    return [`mcp__${name}__`]
  }

  async function read(body, signal) {
    const found = await observation(body.sessionId, signal)
    const row = found.view.items.find(item => item.id === body.id)
    if (!row) throw missing()
    if (row.owner === 'installed') return { ...await rt.capabilityInstaller.read(row.id, body.sessionId, signal), ...row }
    if (row.owner === 'skill') {
      const definition = await found.skills.get(row.sourceId, found.options)
      signal?.throwIfAborted()
      if (!definition || skillId(definition) !== row.id) throw missing()
      return { ...row, content: contentView(definition.content), ...(definition.path ? { path: clean(definition.path, 4000) } : {}) }
    }
    if (row.owner === 'capability') {
      const definition = found.library.find(item => item.name === row.sourceId)
      if (row.kind === 'skill') return { ...row, content: contentView(definition.content) }
      if (row.kind === 'pack') return { ...row, items: [...(definition.items ?? [])] }
      return { ...row, tools: found.toolNames?.filter(name => name.startsWith(`mcp__${definition.name}__`)).map(name => clean(name, 1024)) ?? [] }
    }
    if (row.owner === 'plugin') {
      const plugin = found.plugins.find(item => item.id === row.sourceId)
      return { ...row, tools: found.toolNames?.filter(name => plugin.toolPrefixes?.some(prefix => name.startsWith(prefix))).map(name => clean(name, 1024)) ?? [] }
    }
    const detail = await native.read(row.id, signal)
    const activeTools = found.toolNames?.filter(name => nativePrefixes(row).some(prefix => name.startsWith(prefix))).map(name => clean(name, 1024))
    return { ...detail, ...row, ...(activeTools ? { activeTools, tools: detail.tools ?? activeTools } : {}) }
  }

  const endpoint = async (action, body = {}, signal, meta = {}) => {
    if (meta.remote === true) throw error('refused', 'Skills and MCP are available on locally authenticated pages only.')
    if (!actions.has(action) || !record(body)) throw error('invalid', 'Unknown capability center operation.')
    if (body.sessionId !== undefined && !knownId(body.sessionId)) throw error('invalid', 'Choose a valid conversation.')
    if ((action === 'read' || body.id !== undefined) && !knownId(body.id)) throw error('invalid', 'Choose a valid capability.')
    signal?.throwIfAborted()
    await rt.load?.()
    signal?.throwIfAborted()
    if (action === 'list') return (await observation(body.sessionId, signal)).view
    if (action === 'read') return read(body, signal)
    if (readonly()) throw error('read-only', clean(rt.readOnly(), 500))
    if (body.sessionId !== undefined && !contextsView().some(item => item.sessionId === body.sessionId)) throw missing()
    if (body.id !== undefined && !body.id.startsWith('native-mcp:')) throw error('refused', 'Manage this capability through its source owner.')
    return native.endpoint(action.slice('mcp-'.length), body, signal)
  }
  rt.capabilityCenterEndpoint = async (...args) => {
    try {
      return await endpoint(...args)
    } catch (failure) {
      const cancelled = failure?.name === 'AbortError'
      throw Object.assign(new Error(clean(failure?.message || 'The capability operation failed.', 500)), {
        code: cancelled ? 'bot/cancelled' : errorCodes.has(failure?.code) ? failure.code : 'bot/refused',
        ...(cancelled ? { name: 'AbortError' } : {}),
      })
    }
  }
}
