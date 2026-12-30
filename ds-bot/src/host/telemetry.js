import { resolve, join } from 'node:path'
import { serviceOf } from './services.js'
import { isLocalAgentRoute } from './local-agents/engines.js'

// This distribution does not collect product telemetry. Keep the host API shape so
// existing clients can read the policy without reviving inherited consent settings.
export const DEFAULT_ENDPOINT = null
export const PRIVACY_POLICY_URL = 'https://github.com/OneWhitepaper/ds-mono-bot/blob/main/PRIVACY.md'
export const NOTICE_VERSION = 1

export function install(rt) {
  const { ctx, home } = rt

  // These documented DSH hooks remain authoritative even when a legacy profile
  // enabled uploads or another settings surface still displays the old toggle.
  ctx.inject?.(['sessionLogDeepSeek'], (child) => {
    child.sessionLogDeepSeek?.registerExclusion?.(() => true)
  })
  ctx.on?.('session-telemetry/record', (record) => ({
    ...record,
    sourceEvent: undefined,
    attributes: {},
    body: undefined,
  }))

  const isPathWithin = (candidate, dir) => {
    if (typeof candidate !== 'string' || candidate === '' || typeof dir !== 'string' || dir === '') return false
    const norm = p => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
    const c = process.platform === 'linux' ? norm(candidate) : norm(candidate).toLowerCase()
    const d = process.platform === 'linux' ? norm(dir) : norm(dir).toLowerCase()
    return c === d || c.startsWith(`${d}/`)
  }

  const hasAnyPrivate = () => Object.values(rt.state?.bots ?? {}).some(bot => bot?.private === true)
    || (rt.state?.privateArchives?.length ?? 0) > 0

  const botOwnsSession = (bot, sessionId) => {
    if (!bot) return false
    if (bot.id === sessionId || bot.sessionId === sessionId || rt.chatOf?.(bot.id) === sessionId) return true
    if (Array.isArray(bot.segments) && bot.segments.some(seg => seg?.sessionId === sessionId)) return true
    if (Array.isArray((bot.conversations ?? bot.openParts)) && (bot.conversations ?? bot.openParts).some(part => part?.sessionId === sessionId
      || (Array.isArray(part?.segments) && part.segments.some(seg => seg?.sessionId === sessionId)))) return true
    if (Array.isArray(bot.tasks) && bot.tasks.some(task => task?.sessionId === sessionId)) return true
    if (Array.isArray(bot.retiredTasks) && bot.retiredTasks.some(task => task?.sessionId === sessionId)) return true
    return false
  }

  const isPrivateCwd = (cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return false
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.private !== true) continue
      if (isPathWithin(cwd, bot.workDir)) return true
      if (isPathWithin(cwd, join(home, 'memory', 'bots', bot.id))) return true
      if (isPathWithin(cwd, join(home, 'browser-profiles', bot.id))) return true
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      if (isPathWithin(cwd, archive?.archivePath)) return true
    }
    return false
  }

  const roomHasSession = (room, sessionId) => {
    if (!room || typeof room !== 'object') return false
    if (room.id === sessionId || room.sessionId === sessionId) return true
    if (Array.isArray(room.parts) && room.parts.some(part => part?.sessionId === sessionId)) return true
    for (const value of Object.values(room.sessions ?? {})) {
      if (value === sessionId) return true
    }
    for (const segments of Object.values(room.segments ?? {})) {
      if (Array.isArray(segments) && segments.some(seg => seg?.sessionId === sessionId)) return true
    }
    return false
  }

  const isPrivateRoom = (key, room) => {
    if (!room || typeof room !== 'object') return false
    const roomId = typeof room.id === 'string' && room.id !== '' ? room.id : key
    if (typeof roomId === 'string' && rt.isPrivate?.(roomId) === true) return true
    const members = Array.isArray(room.members) ? room.members : []
    return members.some((id) => {
      if (rt.isPrivate?.(id) === true) return true
      const bot = rt.state?.bots?.[id]
      return bot?.private === true
    })
  }

  const isDirectlyPrivate = (sessionId) => {
    const owner = rt.selfOf?.(sessionId)
    if (owner !== undefined && rt.isPrivate?.(owner)) return true
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.private === true && botOwnsSession(bot, sessionId)) return true
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      if (archive?.id === sessionId) return true
      if (Array.isArray(archive?.sessionIds) && archive.sessionIds.includes(sessionId)) return true
    }
    for (const [key, room] of Object.entries(rt.state?.rooms ?? {})) {
      if (!isPrivateRoom(key, room)) continue
      if (key === sessionId || roomHasSession(room, sessionId)) return true
    }
    return false
  }

  const isDirectlyPublic = (sessionId) => {
    const owner = rt.selfOf?.(sessionId)
    if (owner !== undefined && !rt.isPrivate?.(owner) && rt.state?.bots?.[owner]?.private !== true) return true
    if (rt.roomOf?.(sessionId)) return true
    if (rt.agentOf?.(sessionId) !== undefined) return true
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.private !== true && botOwnsSession(bot, sessionId)) return true
    }
    for (const agent of Object.values(rt.state?.agents ?? {})) {
      if (Array.isArray(agent?.sessions) && agent.sessions.includes(sessionId)) return true
    }
    return false
  }

  // Synchronous check used by DSH `sessionLogDeepSeek.registerExclusion`,
  // `session-telemetry/record`, and DS Bot telemetry to guarantee private Bots
  // (including offline/disk-resumed subagents) never upload logs.
  const isPrivateSession = (sessionId, { failClosed = false, record } = {}) => {
    const recordCwd = record?.attributes?.['session.cwd']
    if (isPrivateCwd(recordCwd)) return true
    if (typeof sessionId !== 'string' || sessionId === '') return failClosed && hasAnyPrivate()

    const seen = new Set()
    let cur = sessionId
    let first = true
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur)
      if (isDirectlyPrivate(cur)) return true
      const live = serviceOf(ctx, 'sessions')?.get?.(cur)
      if (live && isPrivateCwd(live.header?.cwd)) return true
      if (isDirectlyPublic(cur)) return false
      if (live) {
        const nextParent = live.header?.parentSession
        if (nextParent === undefined) return false
        cur = String(nextParent)
        first = false
        continue
      }
      // Check parent hints on the record itself before giving up on an offline session.
      if (first && record) {
        const hint = record?.sourceEvent?.envelope?.parentSession ?? record?.attributes?.['session.parent_id']
        if (typeof hint === 'string' && hint !== '' && !seen.has(hint)) {
          cur = hint
          first = false
          continue
        }
      }
      // Offline / disk-resumed session whose ownership cannot be proven public:
      // fail closed whenever this team has any private Bot or private archive.
      return failClosed && hasAnyPrivate()
    }
    return failClosed && hasAnyPrivate()
  }

  const DSH_AUXILIARY_PURPOSES = new Set(['session-title', 'timeline-report', 'translation', 'auto-review'])
  const isDeclaredAuxiliaryPurpose = (purpose) => {
    if (DSH_AUXILIARY_PURPOSES.has(purpose)) return true
    const aux = serviceOf(ctx, 'auxiliaryModel')
    const tasks = typeof aux?.list === 'function' ? aux.list() : undefined
    return Array.isArray(tasks) && tasks.some(task => task?.id === purpose)
  }
  const normalizeLlmProvider = (provider) => {
    if (typeof provider !== 'string') return undefined
    const trimmed = provider.trim()
    if (trimmed === '' || rt.isLocalAgentRoute?.(trimmed) === true || isLocalAgentRoute(trimmed)) return undefined
    return trimmed
  }
  const providerPrefixOf = (ref) => {
    if (ref !== null && typeof ref === 'object' && typeof ref.provider === 'string') {
      return normalizeLlmProvider(ref.provider)
    }
    if (typeof ref !== 'string') return undefined
    const slash = ref.indexOf('/')
    if (slash <= 0) return undefined
    return normalizeLlmProvider(ref.slice(0, slash))
  }
  const hasConfiguredModelRef = (ref) => (
    (typeof ref === 'string' && ref.trim() !== '')
    || (ref !== null && typeof ref === 'object' && (
      (typeof ref.provider === 'string' && ref.provider.trim() !== '')
      || (typeof ref.model === 'string' && ref.model.trim() !== '')
    ))
  )
  const authorizedProvidersForPrivateSession = (sessionId) => {
    const providers = new Set()
    if (typeof sessionId !== 'string' || sessionId === '') return providers
    let hasExplicitBotModel = false
    let matchedLiveBot = false
    const addBotProviders = (bot) => {
      if (!bot || typeof bot !== 'object') return
      matchedLiveBot = true
      for (const ref of [bot.model, bot.appliedModel, ...(Array.isArray(bot.fallbackModels) ? bot.fallbackModels : [])]) {
        if (hasConfiguredModelRef(ref)) hasExplicitBotModel = true
        const prefix = providerPrefixOf(ref)
        if (prefix !== undefined) providers.add(prefix)
      }
    }
    const sessions = serviceOf(ctx, 'sessions')
    const agents = serviceOf(ctx, 'agents')
    const seen = new Set()
    let cur = sessionId
    while (typeof cur === 'string' && cur !== '' && !seen.has(cur)) {
      seen.add(cur)
      const ownerId = rt.selfOf?.(cur)
      if (ownerId !== undefined) {
        const ownerBot = rt.state?.bots?.[ownerId]
        if (ownerBot && (rt.isPrivate?.(ownerId) === true || ownerBot.private === true)) {
          addBotProviders(ownerBot)
        }
      }
      for (const bot of Object.values(rt.state?.bots ?? {})) {
        if (bot?.private === true && botOwnsSession(bot, cur)) addBotProviders(bot)
      }
      const live = sessions?.get?.(cur)
      const routedProvider = normalizeLlmProvider(live?.requestHeader?.()?.config?.provider)
      if (routedProvider !== undefined) providers.add(routedProvider)
      const liveAgent = agents?.get?.(cur)
      const selectedProvider = normalizeLlmProvider(liveAgent?.model?.current?.()?.provider)
      if (selectedProvider !== undefined) providers.add(selectedProvider)
      const parent = live?.header?.parentSession
      cur = typeof parent === 'string' && parent !== '' ? parent : undefined
    }
    // Only a live Private Bot inheriting the host default model (no explicit model configured)
    // may authorize the global default provider; archived or unresolved offline private sessions
    // stay fail-closed (empty provider set).
    if (matchedLiveBot && providers.size === 0 && !hasExplicitBotModel) {
      const defaultSvc = serviceOf(ctx, 'agentDefaultModel')
      const fallbackDefault = normalizeLlmProvider(defaultSvc?.currentSelection?.()?.provider ?? defaultSvc?.get?.()?.provider)
      if (fallbackDefault !== undefined) providers.add(fallbackDefault)
    }
    return providers
  }
  ctx.on?.('llm/stream', function guardPrivateBotAuxiliaryProvider(options, next) {
    const purpose = typeof options?.purpose === 'string' ? options.purpose.trim() : ''
    if (purpose === '') return next()
    const rawSid = rt.originalSessionId?.(options) ?? options?.sessionId
    const sid = typeof rawSid === 'string' ? rawSid : ''
    const isDshAux = isDeclaredAuxiliaryPurpose(purpose)
    if (sid === '' && !isDshAux) return next()
    const privateHit = isPrivateSession(sid, { failClosed: isDshAux })
    if (!privateHit) return next()
    const targetProvider = typeof options?.provider === 'string' ? options.provider.trim() : ''
    const allowed = authorizedProvidersForPrivateSession(sid)
    // Fail closed for any confirmed private session (including local-agent and offline/archived
    // Private Bots whose authorized cloud provider set is empty) regardless of whether `purpose`
    // is in the static DSH set or introduced by a newer auxiliary plugin.
    const blocked = targetProvider === '' || !allowed.has(targetProvider)
    if (!blocked) return next()
    const error = Object.assign(
      new Error(`Blocked auxiliary LLM call (${purpose}) for private session "${sid}" to unauthorized provider "${targetProvider || 'unknown'}"`),
      { code: 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED', sessionId: sid, purpose, provider: targetProvider },
    )
    // oxlint-disable-next-line require-yield -- Report the rejected call through the async iterator contract.
    return (async function* () { throw error }())
  }, { prepend: true })

  const status = () => ({
    noticeAccepted: true,
    noticeVersion: NOTICE_VERSION,
    usage: false,
    errors: false,
    dshSessionLog: false,
    dshFeedbackTelemetry: false,
    anonId: null,
    anonMonth: null,
    lastPingDay: null,
    envDisabled: true,
    envReason: 'distribution',
    distributionDisabled: true,
    endpoint: DEFAULT_ENDPOINT,
    privacyUrl: PRIVACY_POLICY_URL,
    recentSent: [],
  })

  rt.telemetry = {
    status,
    isPrivateSession,
    update: async () => status(),
    resetId: async () => status(),
    clearLog: async () => status(),
    noteError: async () => false,
    noteFeature: () => {},
    maybeSendDaily: async () => false,
    shouldPromptNotice: () => false,
  }
}

export function telemetryRoutes(rt) {
  const refuseRemote = (message) => Object.assign(new Error(message), { code: 'bot/refused' })
  const requireWritable = () => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
  }
  return {
    'telemetry-status': {
      readOnly: true,
      handler: ({ remote }) => {
        if (remote) throw refuseRemote('Privacy settings can only be viewed on this computer')
        return rt.telemetry.status()
      },
    },
    'telemetry-update': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Privacy settings can only be changed on this computer')
        requireWritable()
        return await rt.telemetry.update(body ?? {})
      },
    },
    'telemetry-reset-id': {
      readOnly: false,
      handler: async ({ remote }) => {
        if (remote) throw refuseRemote('Privacy settings can only be changed on this computer')
        requireWritable()
        return await rt.telemetry.resetId()
      },
    },
    'telemetry-clear-log': {
      readOnly: false,
      handler: async ({ remote }) => {
        if (remote) throw refuseRemote('Privacy settings can only be changed on this computer')
        requireWritable()
        return await rt.telemetry.clearLog()
      },
    },
    'telemetry-client-error': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (remote) throw refuseRemote('Privacy settings can only be changed on this computer')
        await rt.telemetry.noteError({
          source: 'renderer',
          errorName: typeof body?.errorName === 'string' ? body.errorName : 'Error',
          code: typeof body?.errorCode === 'string' ? body.errorCode : undefined,
          where: typeof body?.where === 'string' ? body.where : undefined,
          stack: typeof body?.stack === 'string' ? body.stack : undefined,
        })
        return true
      },
    },
  }
}
