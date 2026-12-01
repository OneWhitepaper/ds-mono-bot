import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import { serviceOf } from './services.js'
import { currentSession } from './threads.js'

export const INSTALLED_SKILL_PROVIDER = 'ds-bot-installed-skills'
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const REF = /\$\{DSH_SECRET_([A-Z][A-Z0-9_]*)\}/g
const AMBIGUOUS = 'The skill is configured, but the conversation catalog could not confirm this source.'
const DISCOVERED = 'The conversation catalog can read this skill. The public catalog cannot confirm the model skill loader’s filters.'
const CONNECTED = 'The MCP server is connected and its tools are executable in this conversation.'
const MCP_UNVERIFIED = 'The MCP client started, but the conversation did not expose executable tools from this installation.'

export function cwdOf(agent) {
  const directories = serviceOf(agent.ctx, 'workingDirectory')
  return typeof directories?.get === 'function' ? directories.get(agent.session) : agent.session.header?.cwd
}

export function createInstallTargets(rt) {
  const { ctx } = rt
  const live = id => serviceOf(ctx, 'agents')?.get?.(id)
  const localBot = bot => rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
  const bots = () => Object.values(rt.state?.bots ?? {})
  function ownerOf(id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 1024 || rt.taskOwners?.has(id) || rt.pastOwners?.has(id)
      || rt.roomOwners?.has(id) || rt.groupOwners?.has(id) || rt.roomOf?.(id) !== undefined || rt.isLocalAgentSession?.(id) === true
      || serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes?.(id)) return
    const bot = bots().find(bot => currentSession(bot) === id || bot.conversations?.some(chat => chat.sessionId === id && !chat.archived))
    if (bot) return localBot(bot) ? undefined : { kind: 'bot', key: bot.id }
    const owner = rt.agentOf?.(id)
    if (owner?.sessions?.includes(id) && !rt.isBotSession?.(id) && rt.selfOf?.(id) === undefined) return { kind: 'agent', owner: owner.id }
  }
  function targetOf(agent, id = agent?.session?.id) {
    const owner = ownerOf(id)
    if (!owner || agent?.session?.id !== id || !agent.ctx || agent.session.header?.origin === 'subagent') return
    if (owner.kind === 'bot') return owner
    let cwd
    try { cwd = cwdOf(agent) } catch { return }
    if (typeof cwd === 'string' && cwd.length <= 4096 && isAbsolute(cwd)) return { kind: 'agent', key: normalize(cwd) }
  }
  function listLive() {
    const registry = serviceOf(ctx, 'agents')
    return registry?.list?.() ?? []
  }
  return { live, ownerOf, targetOf, listLive }
}

export const sameTarget = (a, b) => a?.kind === b?.kind && a?.key === b?.key
export const targetApplies = (item, target) => target !== undefined && (item.target.kind === 'shared' || sameTarget(item.target, target))

function selected(entries, kind, target) {
  const names = new Map()
  for (const entry of entries) if (entry.kind === kind && targetApplies(entry, target)) {
    if (!names.has(entry.name) || entry.target.kind !== 'shared') names.set(entry.name, entry)
  }
  return [...names.values()]
}

function secretConfig(item, rt) {
  const interpolate = (text, encode = value => value) => String(text).replace(REF, (_, name) => {
    const value = Object.hasOwn(item.secrets, name) ? rt.secretValue?.(item.secrets[name]) : undefined
    if (typeof value !== 'string' || !value) throw new Error('Required credential unavailable.')
    return encode(value)
  })
  const mapping = (values, encode) => Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, interpolate(value, encode)]))
  const { config } = item
  if (config.transport !== 'stdio') return { transport: 'streamable-http', url: interpolate(config.url, encodeURIComponent), headers: mapping(config.headers) }
  const runner = config.command.replace(/\.cmd$/, '')
  const args = [...config.args]
  // npm must stop parsing runner options before any credential is expanded.
  if (runner === 'npm') {
    const packageIndex = ['--yes', '-y'].includes(args[1]) ? 2 : 1
    if (args[packageIndex] !== '--') args.splice(packageIndex, 0, '--')
  }
  const runnerOptions = runner === 'pnpm' ? ['--config.ignore-scripts=true', '--config.ignore-pnpmfile=true'] : ['--ignore-scripts']
  args.splice(runner === 'npx' ? 0 : 1, 0, ...runnerOptions)
  return { transport: 'stdio', command: config.command, args: args.map(value => interpolate(value)), env: { ...mapping(config.env), npm_config_ignore_scripts: 'true' } }
}

const settle = fn => Promise.resolve().then(fn).catch(() => {})
const stop = async mount => {
  if (!mount) return
  mount.active = false
  for (const unregister of [...mount.registrations.values()].map(entry => entry.unregister)) {
    try { unregister() } catch { /* An already disposed registry no longer owns the tool. */ }
  }
  mount.registrations.clear()
  if (mount.fiber) await settle(() => mount.fiber.dispose())
}

export function raceSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) { void Promise.resolve(promise).catch(() => {}); return Promise.reject(signal.reason) }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createInstalledRuntime(rt, store, targets, options) {
  const sessions = new Map()
  const deadline = () => AbortSignal.timeout(options.mountTimeoutMs ?? 15_000)
  let loadingMcp
  let disposed = false
  function mcpPlugin() {
    loadingMcp ??= (async () => {
      const loader = serviceOf(rt.ctx, 'loader')
      if (typeof loader?.import !== 'function') throw new Error('MCP client is unavailable.')
      const exports = await loader.import(MCP_CLIENT)
      return loader.unwrapExports?.(exports) ?? exports?.default ?? exports
    })().catch(error => { loadingMcp = undefined; throw error })
    return loadingMcp
  }
  async function detach(entry) {
    if (!entry) return
    if (sessions.get(entry.id) === entry) sessions.delete(entry.id)
    entry.abort.abort()
    await Promise.all([...new Set([...entry.mounts.values(), ...entry.trials.values()])].map(stop))
    entry.mounts.clear()
    entry.trials.clear()
    if (entry.provider) await settle(() => entry.provider.dispose())
  }
  async function track(agent) {
    const id = agent?.session?.id
    if (!id || disposed) return
    const before = sessions.get(id)
    const target = targets.targetOf(agent, id)
    if (!target) { if (before?.agent === agent) await detach(before); return }
    if (before?.agent === agent) {
      if (!sameTarget(before.target, target)) { before.target = target; before.status.clear(); before.invalidate?.() }
      return before
    }
    if (before) await detach(before)
    if (sessions.has(id)) return sessions.get(id)
    const entry = { id, agent, target, status: new Map(), mounts: new Map(), trials: new Map(), abort: new AbortController(), queue: Promise.resolve() }
    sessions.set(id, entry)
    return entry
  }
  function providerFor(entry, control) {
    entry.invalidate = control.invalidate
    async function lookup(signal) {
      const installed = await store.load()
      const trial = entry.skillTrial
      const entries = trial && trial.signal === signal ? trial.entries : installed
      return { trial, items: selected(entries, 'skill', targets.targetOf(entry.agent)) }
    }
    const candidate = item => ({ name: item.name, description: item.description, path: store.skillFile(item.id),
      source: 'runtime', provider: INSTALLED_SKILL_PROVIDER, rank: 260, locator: item.id,
      resourceBase: { kind: 'directory', path: store.directory(item.id) }, invocation: { modelInvocable: true, userInvocable: true } })
    return {
      name: INSTALLED_SKILL_PROVIDER,
      async list({ signal } = {}) {
        signal?.throwIfAborted()
        if (entry.abort.signal.aborted) return []
        const { items, trial } = await lookup(signal)
        const candidates = items.map(candidate)
        // DSH caches by workspace and scope, so neither view may be cached during the trial.
        return trial ? { candidates, complete: false } : candidates
      },
      async get(row, { signal } = {}) {
        signal?.throwIfAborted()
        if (entry.abort.signal.aborted) return
        const { items } = await lookup(signal)
        const item = items.find(item => item.id === row.locator)
        if (!item) return
        const content = await store.readSkill(item.id).catch(() => undefined)
        signal?.throwIfAborted()
        if (content === undefined || entry.abort.signal.aborted || !targetApplies(item, targets.targetOf(entry.agent))) return
        return { ...candidate(item), content }
      },
    }
  }
  async function loadProvider(entry, signal) {
    if (entry.provider) return
    if (typeof entry.agent.ctx.plugin !== 'function') return
    const fiber = entry.agent.ctx.plugin({
      name: INSTALLED_SKILL_PROVIDER,
      apply(ctx) {
        ctx.inject?.({ skills: null }, child => child.skills.registerProvider(control => providerFor(entry, control)))
      },
    })
    entry.provider = fiber
    try { await raceSignal(fiber.await(), signal) }
    catch (error) {
      if (entry.provider === fiber) entry.provider = undefined
      entry.invalidate = undefined
      await settle(() => fiber.dispose())
      throw error
    }
  }
  async function mcp(entry, item, signal) {
    const { agent } = entry
    const registry = serviceOf(agent.ctx, 'tools')
    if (typeof registry?.register !== 'function' || typeof agent.ctx.extend !== 'function') throw new Error('Scoped tool registry is unavailable.')
    const mount = { active: true, registrations: new Map() }
    try {
      if (Object.keys(item.secrets).length) await raceSignal(rt.loadSecrets?.(), signal)
      const plugin = await raceSignal(mcpPlugin(), signal)
      signal.throwIfAborted()
      if (!targetApplies(item, targets.targetOf(agent))) throw new Error('Target changed.')
      // A new namespace can be verified before the previous version's tools are retired.
      const serverName = `mi-${createHash('sha256').update(item.id).digest('hex').slice(0, 26)}`
      const owned = Object.create(registry)
      owned.register = (definition, ...args) => {
        if (!mount.active) return () => {}
        const remove = registry.register(definition, ...args)
        const unregister = () => {
          if (mount.registrations.get(definition.name)?.unregister === unregister) mount.registrations.delete(definition.name)
          return remove()
        }
        mount.registrations.set(definition.name, { definition, unregister })
        return unregister
      }
      mount.fiber = agent.ctx.extend({ tools: owned }).plugin(plugin, { ...secretConfig(item, rt), serverName, failOnStartupError: true })
      await raceSignal(mount.fiber.await(), signal)
      signal.throwIfAborted()
      if (!targetApplies(item, targets.targetOf(agent))) throw new Error('Target changed.')
      return mount
    } catch (error) {
      await stop(mount)
      throw error
    }
  }
  async function toolsFor(entry, mount, signal) {
    const registry = serviceOf(entry.agent.ctx, 'tools')
    if (typeof registry?.executable !== 'function' || typeof registry?.definitions !== 'function') return []
    const definitions = await raceSignal(registry.definitions(entry.agent), signal)
    return definitions.filter(({ name }) => {
      const owned = mount.registrations.get(name)
      return owned !== undefined && registry.executable(name, entry.agent) === owned.definition
    }).map(({ name }) => name).slice(0, 512)
  }
  function queue(entry, change) {
    const result = entry.queue.then(change)
    entry.queue = result.catch(() => {})
    return result
  }
  function changeSignal(entry, signal) { return AbortSignal.any([entry.abort.signal, deadline(), ...(signal ? [signal] : [])]) }
  async function prepareMcp(agent, item, jobSignal) {
    const entry = await track(agent)
    if (!entry) throw new Error('Target is unavailable.')
    return queue(entry, async () => {
      const signal = changeSignal(entry, jobSignal)
      const mount = await mcp(entry, item, signal)
      let tools
      try { tools = await toolsFor(entry, mount, signal) } catch (error) { await stop(mount); throw error }
      if (signal.aborted) { await stop(mount); signal.throwIfAborted() }
      entry.trials.set(item.id, mount)
      return {
        tools,
        commit() {
          if (entry.trials.get(item.id) !== mount) return
          entry.trials.delete(item.id)
          entry.mounts.set(item.id, mount)
        },
        async discard() {
          entry.trials.delete(item.id)
          await stop(mount)
        },
      }
    })
  }
  async function discoverSkill(skills, catalog, item, lookup) {
    const matches = skill => skill?.provider === INSTALLED_SKILL_PROVIDER && skill?.path === store.skillFile(item.id)
    if (!catalog?.some(skill => skill.name === item.name && matches(skill))) return false
    return matches(await raceSignal(skills.get(item.name, lookup), lookup.signal))
  }
  async function verifySkill(agent, item, entries, jobSignal) {
    const entry = await track(agent)
    if (!entry) throw new Error('Target is unavailable.')
    return queue(entry, async () => {
      const signal = changeSignal(entry, jobSignal)
      await loadProvider(entry, signal)
      const skills = serviceOf(agent.ctx, 'skills')
      const lookup = { scope: agent, cwd: cwdOf(agent), signal }
      entry.skillTrial = { entries, signal }
      try {
        entry.invalidate?.()
        const catalog = await raceSignal(skills?.list?.(lookup), signal)
        if (!await discoverSkill(skills, catalog, item, lookup)) throw new Error('Replacement skill could not be verified.')
      } finally {
        entry.skillTrial = undefined
        entry.invalidate?.()
      }
    })
  }
  async function reconcile(entry, signal) {
    const target = targets.targetOf(entry.agent)
    if (!target) return detach(entry)
    if (!sameTarget(entry.target, target)) {
      entry.target = target
      entry.status.clear()
      entry.invalidate?.()
    }
    const entries = await store.load()
    const applicableMcps = selected(entries, 'mcp', target)
    const applicableSkills = selected(entries, 'skill', target)
    for (const [id, mount] of entry.mounts) if (!applicableMcps.some(item => item.id === id)) {
      entry.mounts.delete(id)
      await stop(mount)
    }
    const relevant = new Set([...applicableSkills, ...applicableMcps].map(item => item.id))
    for (const id of entry.status.keys()) if (!relevant.has(id)) entry.status.delete(id)
    if (applicableSkills.length || entry.provider) {
      try {
        await loadProvider(entry, signal)
        const { agent } = entry
        const skills = serviceOf(agent.ctx, 'skills')
        const lookup = { scope: agent, cwd: cwdOf(agent), signal }
        const catalog = await raceSignal(skills?.list?.(lookup), signal)
        for (const item of applicableSkills) {
          const discovered = await discoverSkill(skills, catalog, item, lookup)
          entry.status.set(item.id, discovered ? { status: 'discovered', message: DISCOVERED } : { status: 'installed', message: AMBIGUOUS })
        }
      } catch {
        for (const item of applicableSkills) entry.status.set(item.id, { status: 'installed', message: AMBIGUOUS })
      }
    }
    for (const item of applicableMcps) {
      let mount = entry.mounts.get(item.id) ?? entry.trials.get(item.id)
      try {
        if (!mount) {
          mount = await mcp(entry, item, signal)
          entry.mounts.set(item.id, mount)
        }
        const tools = await toolsFor(entry, mount, signal)
        entry.status.set(item.id, tools.length ? { status: 'connected', tools, message: CONNECTED } : { status: 'installed', tools, message: MCP_UNVERIFIED })
      } catch {
        entry.mounts.delete(item.id)
        await stop(mount)
        entry.status.set(item.id, { status: 'failed', message: 'The installed MCP server could not connect in this conversation.' })
      }
    }
  }
  async function ensure(agent, signal) {
    const entry = await track(agent)
    if (!entry) return
    const active = changeSignal(entry, signal)
    await raceSignal(queue(entry, () => {
      active.throwIfAborted()
      return reconcile(entry, active)
    }), active)
  }
  function liveAgents(foreground) {
    const agents = new Map([...sessions.values()].map(({ id, agent }) => [id, agent]))
    for (const agent of [...targets.listLive(), foreground]) if (agent?.session?.id) agents.set(agent.session.id, agent)
    return [...agents.values()]
  }
  function selectedAgents(item, entries, foreground) {
    return liveAgents(foreground).filter(agent => selected(entries, item.kind, targets.targetOf(agent)).includes(item))
  }
  async function reconcileLive(foreground) {
    await Promise.allSettled(liveAgents(foreground).map(agent => ensure(agent)))
  }
  function status(id, sessionId) {
    const entry = sessions.get(sessionId)
    if (entry && sameTarget(entry.target, targets.targetOf(entry.agent))) return entry.status.get(id)
  }
  const current = (sessionId) => sessions.get(sessionId)?.agent ?? targets.live(sessionId)
  return {
    status, current, ensure, reconcileLive, prepareMcp, verifySkill, selectedAgents,
    invalidate: () => { for (const entry of sessions.values()) entry.invalidate?.() },
    forget: agent => {
      const entry = sessions.get(agent?.session?.id)
      if (entry?.agent === agent) return detach(entry)
    },
    async dispose() {
      disposed = true
      await Promise.all([...sessions.values()].map(detach))
    },
  }
}
