import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'

export const BOT_CODE_MODES = ['off', 'hybrid', 'script', 'code-only']

// Track native fallback disposers across plugin reloads without mutating DSH services.
const FALLBACKS_KEY = Symbol.for('ds-bot:code-mode-fallbacks')
const fallbackMap = () => (globalThis[FALLBACKS_KEY] ??= new WeakMap())

export function installBotCodeMode(rt, { ctx: scopeCtx = rt.ctx, plugin, config }) {
  const scopes = new Map()
  const disposedAgents = new WeakSet()
  const releasedAgents = new WeakSet()
  const fallbackKeys = new Map()
  const fallbacks = fallbackMap()
  const eligible = id => rt.isBotSession(id) && !rt.roomOwners?.has(id) && !rt.isLocalAgentSession?.(id)
  const savedMode = id => rt.botOf?.(rt.selfOf?.(id))?.codeMode
  const modeFor = (id) => {
    const mode = savedMode(id)
    return BOT_CODE_MODES.includes(mode) ? mode : config.mode
  }

  const clearFallback = (key, dispose = true, sessionId) => {
    if (sessionId !== undefined && fallbackKeys.get(sessionId)?.key === key) fallbackKeys.delete(sessionId)
    const entry = fallbacks.get(key)
    if (entry === undefined) return
    fallbacks.delete(key)
    if (!dispose) return
    return entry.dispose()
  }

  // DSH leaves a disposed root selection unavailable rather than inheriting an
  // ancestor's root. Re-mount a native registry on the Agent's own
  // context so live Sessions keep working after losing Bot ownership or after plugin/PTC unload.
  const restoreNative = async (id, agent, key) => {
    if (agent === undefined || key === undefined || disposedAgents.has(agent) || releasedAgents.has(agent)) return
    if (typeof plugin.createFallbackExecutor !== 'function' || typeof agent.ctx?.plugin !== 'function') return
    if (agent.ctx.fiber?.disposed === true) return
    try {
      scopeCtx.tools.getAll(key)
      return
    } catch { /* expected: scope is currently unavailable and needs a native fallback */ }
    try {
      let fiber
      fiber = agent.ctx.plugin({
        name: 'ds-bot-code-mode-fallback',
        inject: ['tools'],
        apply(child) {
          if (scopes.get(id)?.agent === agent || disposedAgents.has(agent) || releasedAgents.has(agent)) {
            void fiber?.dispose?.().catch?.(() => {})
            return
          }
          const executor = plugin.createFallbackExecutor(child)
          const disposeExecutor = child.tools.setRoot(executor)
          fallbackKeys.set(id, { agent, key })
          fallbacks.set(key, {
            executor,
            fiber,
            dispose: () => {
              // Dispose the root effect synchronously so a same-tick re-scope succeeds.
              disposeExecutor?.()
              try {
                const done = fiber?.dispose?.()
                return done !== null && done !== undefined && typeof done.then === 'function' ? Promise.resolve(done).catch(() => {}) : undefined
              } catch {}
            },
          })
        },
      })
      await fiber
    } catch { /* Agent context is already disposing or replaced */ }
  }

  const releaseEntry = async (id, held, { restore }) => {
    if (scopes.get(id) === held) scopes.delete(id)
    try {
      await held.scope.dispose()
    } catch (error) {
      rt.warn?.('ds-bot: disposing code-mode scope for %s failed: %s', id, error)
    }
    if (restore && scopes.get(id)?.agent !== held.agent) await restoreNative(id, held.agent, held.key)
  }

  const scopeCodeMode = agent => {
    const id = agent?.session?.id
    if (id === undefined) return
    const held = scopes.get(id)
    if (!eligible(id)) {
      return held === undefined ? undefined : releaseEntry(id, held, { restore: true })
    }
    if (held?.agent === agent) {
      if (agent.status === undefined || agent.status === 'idle') held.mode = modeFor(id)
      return held.registry
    }
    if (held === undefined && config.mode === 'off'
      && (!BOT_CODE_MODES.includes(savedMode(id)) || (agent.status !== undefined && agent.status !== 'idle'))) return undefined
    if (held !== undefined) void releaseEntry(id, held, { restore: true })
    const key = scopeOf(agent.ctx)
    if (key === undefined) throw new Error('MoMo bot code-mode requires an Agent registration scope')
    releasedAgents.delete(agent)
    clearFallback(key, true)
    const scope = createScope(scopeCtx, key)
    const filterTools = tools => {
      const hidden = rt.hiddenToolsFor?.(id)
      return hidden === undefined || hidden.size === 0 ? tools : tools.filter(tool => !hidden.has(tool.name))
    }
    try {
      const entry = { agent, key, scope, mode: modeFor(id), registry: undefined }
      entry.registry = plugin.apply(scope.ctx, config, { filterTools, modeFor: () => entry.mode })
      scopes.set(id, entry)
      return entry.registry
    } catch (error) {
      void Promise.resolve().then(() => scope.dispose()).catch(disposeError => {
        rt.warn?.('ds-bot: disposing failed code-mode scope for %s failed: %s', id, disposeError)
      })
      throw error
    }
  }

  rt.scopeCodeMode = scopeCodeMode
  const registryFor = agent => scopes.get(agent?.session?.id)?.agent === agent ? scopes.get(agent.session.id)?.registry : undefined
  rt.codeModeRegistryFor = registryFor
  const settings = () => ({ defaultMode: config.mode, modes: BOT_CODE_MODES })
  rt.botCodeModeSettings = settings

  const syncAgent = (agent) => {
    try {
      scopeCodeMode(agent)
    } catch (error) {
      rt.warn?.('ds-bot: scoping code-mode for %s failed: %s', agent?.session?.id, error)
    }
  }
  const sync = () => {
    for (const agent of scopeCtx.get('agents')?.list() ?? []) syncAgent(agent)
  }
  const offSaved = rt.onSaved(sync)
  scopeCtx.on('agent/status', ({ agent }) => {
    if (agent?.status === 'idle') syncAgent(agent)
  })
  const offReleased = rt.onSessionReleased?.((id, { agent } = {}) => {
    const held = scopes.get(id)
    const trackedFallback = fallbackKeys.get(id)
    const targetAgent = agent ?? held?.agent ?? trackedFallback?.agent
    if (targetAgent !== undefined) releasedAgents.add(targetAgent)
    const tasks = []
    if (held !== undefined && (agent === undefined || held.agent === agent)) {
      tasks.push(releaseEntry(id, held, { restore: false }))
    }
    const key = held?.key ?? trackedFallback?.key ?? (targetAgent?.ctx === undefined ? undefined : scopeOf(targetAgent.ctx))
    // Archived Agents stay alive in DSH without firing `agent/disposed`, so actively dispose
    // any mounted native fallback fiber instead of dropping its only disposer.
    if (key !== undefined) {
      const fallbackTask = clearFallback(key, true, id)
      if (fallbackTask !== undefined) tasks.push(fallbackTask)
    }
    return tasks.length > 0 ? Promise.all(tasks).then(() => {}) : undefined
  })
  const offUnarchiving = rt.onSessionUnarchiving?.(async (id, { agent } = {}) => {
    const targetAgent = agent ?? scopeCtx.get?.('agents')?.get?.(id) ?? scopeCtx.agents?.get?.(id)
    if (targetAgent === undefined) return
    releasedAgents.delete(targetAgent)
    if (disposedAgents.has(targetAgent) || rt.isBotSession?.(id)) return
    // Idempotent even across plugin hot-reloads: `restoreNative` returns immediately when
    // `tools.getAll(key)` already resolves, and remounts a native fallback when
    // an earlier code-mode scope teardown left the live Agent's executor slot fail-closed.
    const key = targetAgent.ctx === undefined ? undefined : scopeOf(targetAgent.ctx)
    if (key !== undefined) await restoreNative(id, targetAgent, key)
  })
  scopeCtx.on('agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      disposedAgents.add(agent)
      releasedAgents.delete(agent)
    }
    const id = agent?.session?.id
    if (id !== undefined) {
      const held = scopes.get(id)
      if (held !== undefined && held.agent === agent) {
        void releaseEntry(id, held, { restore: false })
      }
      if (fallbackKeys.get(id)?.agent === agent) fallbackKeys.delete(id)
    }
    const key = agent?.ctx === undefined ? undefined : scopeOf(agent.ctx)
    if (key !== undefined) clearFallback(key, false, id)
  })
  scopeCtx.effect(() => async () => {
    offSaved()
    offReleased?.()
    offUnarchiving?.()
    fallbackKeys.clear()
    if (rt.scopeCodeMode === scopeCodeMode) rt.scopeCodeMode = undefined
    if (rt.codeModeRegistryFor === registryFor) rt.codeModeRegistryFor = undefined
    if (rt.botCodeModeSettings === settings) rt.botCodeModeSettings = undefined
    const entries = [...scopes.entries()]
    await Promise.all(entries.map(([id, held]) => releaseEntry(id, held, { restore: true })))
  }, 'ds-bot: code-mode scopes')
  sync()
}
