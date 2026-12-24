import { LIBRARY_TOOL_NAMES } from '../library.js'
// Local agents: ordinary Bots whose model route is a local agent CLI (Devin
// CLI, Claude Code, Codex, ACP agents). install() scans for the CLIs, registers
// one DSH LLM adapter for the routes it found, keeps the custom agents and the
// Session→CLI-session map in state, and serves the Settings page.
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { satisfies } from 'semver'
import { WATCH_TOOLS } from '../constants.js'
import { serviceOf } from '../services.js'
import { splitRef } from '../text.js'
import { output, projectToolSchemaEntry, toolSchemasByName, toolSchemasOf } from '../tools.js'
import { LocalAgentAdapter } from './adapter.js'
import { AcpEngine } from './acp.js'
import { CodexEngine } from './codex.js'
import { ClaudeEngine } from './claude.js'
import { testLocalAgentConnection } from './connection.js'
import {
  ENGINES,
  customRoute,
  defaultProfileDir,
  engineOf as engineSpecOf,
  ensureProfileDir,
  isLocalAgentRoute,
  isValidProfileId,
  MODES,
  profileRoute,
  signInFor,
  signedInFor,
  splitProfileRoute,
  supportsProfiles,
  validateCustom,
  validateProfile,
  validateProfileDirUnique,
} from './engines.js'
import { findAgentExecutable, findEngineExecutable, findEngineExecutables, findExecutable, probeAuth, probeEnv, probeVersion, refreshSearchDirs, validateExecutablePath } from './discover.js'
import { QuotaProbes, unsupportedQuota } from './quota.js'
import { QuotaCooldowns } from './quota-cooldown.js'
import { browserLoginOf, createManagedLogin, globalLoginKind, managedLoginKind } from './device-login.js'

const SIGNED_IN_TTL_MS = 60_000
const SIGNED_IN_RETRY_MS = 20_000
const VERSION_FAIL_TTL_MS = 30_000
// DSH's harness-level schedule tools the loopback MCP may carry; DS Bot's own
// guards (this_session target, no background-task scheduling) still apply when
// the bridged call executes.
const BRIDGED_SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const FORBIDDEN_WINDOW_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const safeWindowKey = value => typeof value === 'string' && value !== '' && !FORBIDDEN_WINDOW_KEYS.has(value)
const supportsQuota = (quota, version) => quota !== undefined
  && (quota.minVersion === undefined
    || satisfies(/\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(version ?? '')?.[0] ?? '', `>=${quota.minVersion}`))

export function parseCliSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw)
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) }
}

// Capability detection for native CLI session fork based on probed CLI version:
// - Codex app-server v2 supports `thread/fork` (>= 0.80.0)
// - Claude Code supports `--resume <id> --fork-session` (>= 2.0.0)
// - ACP has no standard session fork RPC
export function versionSupportsFork(kind, version) {
  const semver = parseCliSemver(version)
  if (semver === undefined) return false
  if (kind === 'codex') return semver.major > 0 || semver.minor >= 80
  if (kind === 'claude') return semver.major >= 2
  return false
}

// The preset a Session runs on: its group's, else its Bot's, else DSH's default — the one
// a Bot without a preset of its own is shown with (permissions.js keeps it applied to the
// Session). A hard-coded workspace-write made a local agent open in a stricter mode than
// the setting the user saw, so its tool calls went through the CLI's permission prompt
// instead of the mode they asked for (#1539).
export function presetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  // Approval review is MoMo bot's own policy, not a sandbox preset: the Session
  // runs on workspace-write while the review policy does the asking.
  const permission = room?.permission ?? bot?.permission
    // A Session with no Bot whose preset cannot be read runs read-only: the
    // profile default may grant more than the Session's own settings allow.
    ?? (bot === undefined && room === undefined ? ownPresetOf(rt, sessionId) ?? 'read-only' : undefined)
    ?? rt.permissionCatalog?.()?.defaultPreset ?? 'workspace-write'
  return permission === 'review' ? 'workspace-write' : permission
}

// A Session with no Bot that runs read-only, by its own preset or that fallback,
// holds it only if the CLI takes the mode, so its turns need the mode.
function requiredPresetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  return bot === undefined && room === undefined && presetOf(rt, sessionId) === 'read-only' ? 'read-only' : undefined
}

// A Session with no Bot keeps the preset the user picked on it in DSH, read as
// the sandbox it writes through. Full access that still asks (Auto review)
// runs on the workspace sandbox, so the CLI's prompts reach DSH's approval.
function ownPresetOf(rt, sessionId) {
  const service = rt.ctx?.get?.('permissionPresets')
  const session = rt.ctx?.get?.('agents')?.get?.(sessionId)?.session
  if (service === undefined || session === undefined) return undefined
  let spec
  try {
    spec = service.resolve(service.current(session))
  } catch {
    // A custom knob mix resolves to no preset: presetOf then runs read-only.
    return undefined
  }
  if (MODES[spec?.sandbox] === undefined) return undefined
  return spec.sandbox === 'danger-full-access' && spec.approval !== 'never' ? 'workspace-write' : spec.sandbox
}

const findFor = spec => spec.custom ? findExecutable : findAgentExecutable
const spawnEngine = (kind, route, spec) => {
  const options = { findExecutable: findFor(spec) }
  return kind === 'acp' ? new AcpEngine(route, spec, options)
    : kind === 'codex' ? new CodexEngine(route, spec, options)
      : new ClaudeEngine(route, spec, options)
}

export function install(rt, { probeSignIn: checkSignIn = probeAuth, probeVersion: checkVersion = probeVersion, now = Date.now } = {}) {
  const { ctx, state } = rt
  const ownOf = (object, key) => (typeof rt.own === 'function'
    ? rt.own(object, key)
    : (object != null && Object.hasOwn(object, key) ? object[key] : undefined))
  // state.localAgents is replaced by the state load after install; read it
  // each time instead of holding the pre-load object.
  const store = () => {
    const live = state.localAgents ??= { custom: [], profiles: [], retiredProfiles: [], sessions: {}, windows: {} }
    live.custom ??= []
    live.profiles ??= []
    live.retiredProfiles ??= []
    live.sessions ??= {}
    if (!live.windows || typeof live.windows !== 'object' || Array.isArray(live.windows)) live.windows = {}
    return live
  }
  const dropPersistedWindows = (route) => {
    if (!safeWindowKey(route)) return
    const windows = store().windows
    if (Object.hasOwn(windows, route)) delete windows[route]
  }

  const customAgents = () => store().custom
  const profiles = () => store().profiles
  const pendingOverrides = new Map()
  const executableOverrides = () => {
    const live = store()
    if (!live.executables || typeof live.executables !== 'object' || Array.isArray(live.executables)) live.executables = {}
    return live.executables
  }
  const executableOverride = (route) => {
    if (!Object.hasOwn(ENGINES, route)) return undefined
    if (pendingOverrides.has(route)) return pendingOverrides.get(route)
    const path = ownOf(executableOverrides(), route)
    return typeof path === 'string' && path !== '' ? path : undefined
  }
  const customRouteId = () => store().custom.map(agent => customRoute(agent.id))
  const profileRouteId = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && supportsProfiles(profile.baseRoute) && isValidProfileId(profile?.id))
    .map(profile => profileRoute(profile.baseRoute, profile.id))
  const allRoutes = () => [...Object.keys(ENGINES), ...profileRouteId(), ...customRouteId()]

  // Only CLIs found on this machine get a route; the scan result feeds the page.
  const found = new Map()
  const candidates = new Map() // built-in route -> path -> version probe
  const quotaProbes = new QuotaProbes(now)
  const quotaCooldowns = new QuotaCooldowns(now)
  // Isolated probe state per profile route (`route -> { signedIn, signedInAt, signInProbe, signInEpoch, signInAbort }`).
  const profileProbes = new Map()
  let nextProbeEpoch = 0
  let disposed = false
  const managedLogin = createManagedLogin({
    async beforeChange(route) {
      const inUse = [...adapter.live.values()].some(live => live.route === route && live.state !== 'idle')
      if (inUse) throw invalid('Wait for the local agent to finish before changing its sign-in')
      await adapter.closeRoute(route, 'the local agent sign-in is changing')
    },
    async verify(route, signedIn) {
      const kind = globalLoginKind(route)
      if (kind !== undefined) {
        const current = found.get(route)
        if (current === undefined || disposed) return false
        await probeSignIns({ force: true, only: route, browserAccountOnly: kind === 'browser' })
        const verified = kind === 'grok' && !signedIn ? current.signedIn !== true : current.signedIn === signedIn
        return found.get(route) === current && verified
      }
      const { entry } = findProfile({ route })
      if (entry === undefined || disposed) return false
      await probeProfileSignIn(entry, { force: true })
      const state = profileProbes.get(route)
      return state?.signedIn === signedIn && (!signedIn || state.authMethod === 'account')
    },
    async afterChange(route) {
      const { entry } = findProfile({ route })
      if (entry !== undefined) delete entry.quotaBackup
      quotaCooldowns.clear(route)
      quotaProbes.invalidate(route)
      clearProfileProbe(route)
      clearRouteSessions(route)
      dropPersistedWindows(route)
      rt.contextRuntime?.clearWindowCache?.()
      await rt.save()
    },
  })
  const clearProfileProbe = (route) => {
    const pState = profileProbes.get(route)
    pState?.signInAbort?.abort()
    profileProbes.delete(route)
  }
  const clearEngineProfileProbes = (baseRoute) => {
    for (const route of profileProbes.keys()) {
      if (splitProfileRoute(route)?.baseRoute === baseRoute) clearProfileProbe(route)
    }
  }
  async function scan(options) {
    await refreshSearchDirs(options)
    return scanInstalled()
  }
  async function scanInstalled() {
    if (disposed) return []
    const closing = []
    for (const route of Object.keys(ENGINES)) {
      const spec = ENGINES[route]
      const detectedPaths = findEngineExecutables(spec)
      const override = executableOverride(route)
      const path = override === undefined ? detectedPaths[0] : validateExecutablePath(override)
      const paths = path === undefined ? detectedPaths : [...new Set([path, ...detectedPaths])]
      const previousCandidates = candidates.get(route)
      const nextCandidates = new Map(paths.map(path => [path, previousCandidates?.get(path) ?? { route, path }]))
      for (const [path, candidate] of previousCandidates ?? []) {
        if (!nextCandidates.has(path)) candidate.versionAbort?.abort()
      }
      candidates.set(route, nextCandidates)
      const prev = found.get(route)
      if (prev?.path === path) continue
      quotaProbes.invalidate(route)
      prev?.signInAbort?.abort()
      clearEngineProfileProbes(route)
      for (const changed of [route, ...profileRouteId().filter(profile => splitProfileRoute(profile)?.baseRoute === route)]) {
        quotaCooldowns.clear(changed)
        if (prev !== undefined || adapter.engines.has(changed)) {
          dropPersistedWindows(changed)
          closing.push(adapter.closeRoute(changed, 'the local agent executable changed'))
        }
      }
      if (path === undefined) {
        found.delete(route)
      } else {
        const candidate = nextCandidates.get(path)
        found.set(route, {
          route, name: spec.name, path, candidate,
          get version() { return candidate.version },
          get supportsFork() { return candidate.supportsFork },
        })
      }
    }
    if (closing.length > 0) rt.contextRuntime?.clearWindowCache?.()
    applyRoutes()
    await Promise.all(closing)
    return [...found.values()]
  }
  async function probeEntryVersion(entry, { force = false } = {}) {
    if (entry === undefined) return
    if (!force && entry.version !== undefined) return
    if (!force && entry.versionFailedAt !== undefined && now() - entry.versionFailedAt < VERSION_FAIL_TTL_MS) return
    if (force || entry.versionProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.versionEpoch = epoch
      entry.versionAbort?.abort()
      const controller = new AbortController()
      entry.versionAbort = controller
      const spec = ENGINES[entry.route]
      const probe = Promise.resolve()
        .then(() => checkVersion(entry.path, spec.version ?? ['--version'], probeEnv(spec.env ?? {}), { signal: controller.signal }))
        .catch(() => undefined)
        .then((result) => {
          if (entry.versionEpoch !== epoch || entry.versionProbe !== probe || candidates.get(entry.route)?.get(entry.path) !== entry) return
          if (result?.version !== undefined) {
            entry.version = result.version
            entry.supportsFork = versionSupportsFork(spec.kind, result.version)
            delete entry.versionFailedAt
          } else {
            if (force) {
              entry.version = undefined
              entry.supportsFork = false
            }
            entry.versionFailedAt = now()
          }
        })
        .finally(() => {
          if (entry.versionProbe === probe) {
            delete entry.versionProbe
            delete entry.versionAbort
          }
        })
      entry.versionProbe = probe
    }
    while (entry.versionProbe !== undefined) {
      await entry.versionProbe
    }
  }
  async function probeVersions({ force = false } = {}) {
    await Promise.all([...candidates.values()].flatMap(entries => [...entries.values()].map(entry => probeEntryVersion(entry, { force }))))
  }
  function setAuthState(entry, result) {
    const signedIn = typeof result === 'boolean' ? result : result?.signedIn
    entry.signedIn = typeof signedIn === 'boolean' ? signedIn : null
    entry.authMethod = signedIn === true && ['account', 'api'].includes(result?.authMethod) ? result.authMethod : null
    entry.signedInAt = now()
  }
  async function probeProfileSignIn(profile, { force = false } = {}) {
    if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) return
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    if (baseFound === undefined || !supportsProfiles(profile.baseRoute)) {
      clearProfileProbe(route)
      return
    }
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    let entry = profileProbes.get(route)
    if (entry === undefined) {
      entry = {}
      profileProbes.set(route, entry)
    }
    const check = signedInFor(spec, baseFound.path)
    if (check === undefined) {
      setAuthState(entry, null)
      return
    }
    if (!force) {
      const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
      if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
    }
    if (force || entry.signInProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.signInEpoch = epoch
      entry.signInAbort?.abort()
      const controller = new AbortController()
      entry.signInAbort = controller
      const probe = Promise.resolve()
        .then(() => checkSignIn(baseFound.path, check, { extraEnv: spec.env, isolated: true, signal: controller.signal }))
        .catch(() => null)
        .then((result) => {
          if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || profileProbes.get(route) !== entry) return
          setAuthState(entry, result)
        })
        .finally(() => {
          if (entry.signInProbe === probe) {
            delete entry.signInProbe
            delete entry.signInAbort
          }
        })
      entry.signInProbe = probe
    }
    while (entry.signInProbe !== undefined) {
      await entry.signInProbe
    }
  }

  // Asked only when the list of CLIs is about to show, never at start or for a menu.
  async function probeSignIns({ force = false, only, browserAccountOnly = false } = {}) {
    await Promise.all([
      ...[...found.values()].filter(entry => only === undefined || entry.route === only).map(async (entry) => {
        const browser = browserAccountOnly ? browserLoginOf(entry.route) : undefined
        let check = browser?.status ?? signedInFor(ENGINES[entry.route], entry.path)
        if (check === undefined) {
          setAuthState(entry, null)
          return
        }
        if (browserAccountOnly) {
          const { fallback: _fallback, ...officialCheck } = check
          check = officialCheck
        }
        if (!force) {
          const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
          if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
        }
        if (force || entry.signInProbe === undefined) {
          const epoch = ++nextProbeEpoch
          entry.signInEpoch = epoch
          entry.signInAbort?.abort()
          const controller = new AbortController()
          entry.signInAbort = controller
          const probe = Promise.resolve()
            .then(() => checkSignIn(entry.path, check, { signal: controller.signal, extraEnv: browser?.env }))
            .catch(() => null)
            .then((result) => {
              if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || found.get(entry.route) !== entry) return
              setAuthState(entry, result)
            })
            .finally(() => {
              if (entry.signInProbe === probe) {
                delete entry.signInProbe
                delete entry.signInAbort
              }
            })
          entry.signInProbe = probe
        }
        while (entry.signInProbe !== undefined) {
          await entry.signInProbe
        }
      }),
      ...(only === undefined ? store().profiles.map(profile => probeProfileSignIn(profile, { force })) : []),
    ])
  }
  // A signed-out CLI or a slow one never holds back the list for long: each check is bounded.
  async function freshList({ forceSignIn = false, forceVersion = forceSignIn } = {}) {
    await Promise.all([probeVersions({ force: forceVersion }), probeSignIns({ force: forceSignIn })])
    const builtIns = Object.entries(ENGINES).map(([route, spec]) => ({ route, name: spec.name }))
    return { available: supported(), builtIns, detected: detected(), profiles: profilesView(), custom: customView() }
  }

  let localApprovalRegistry
  const hasQuotaScope = sessionId => rt.isTeamSession?.(sessionId) === true && rt.readOnly?.() === undefined
  const quotaRoutes = async (baseRoute, sessionId) => {
    if (!hasQuotaScope(sessionId) || !supportsProfiles(baseRoute) || !registeredRoutes.has(baseRoute)) return []
    const eligible = profile => profile?.baseRoute === baseRoute && profile.quotaBackup === true && isValidProfileId(profile.id)
    await Promise.all(profiles().filter(eligible).map(profile => probeProfileSignIn(profile)))
    return profiles().filter(eligible).map(profile => profileRoute(baseRoute, profile.id))
      .filter(route => registeredRoutes.has(route) && !adapter.closingRoutes.has(route)
        && !managedLogin.busy(route) && profileProbes.get(route)?.signedIn === true)
  }
  const adapter = new LocalAgentAdapter({
    rt,
    home: rt.home,
    customAgents,
    profiles,
    executableOverride,
    findExecutable,
    spawnEngine,
    accountBusy: route => managedLogin.busy(route),
    quotaRoutes,
    quotaUntil: route => quotaCooldowns.until(route),
    onQuotaExhausted: (route, error, sessionId) => {
      if (hasQuotaScope(sessionId)) quotaCooldowns.record(route, error)
    },
    prepareSecretEnvForSession: (sessionId, signal) => rt.prepareSecretEnvForSession?.(sessionId, signal),
    secretEnvForSession: sessionId => rt.secretEnvForSession?.(sessionId),
    usedModels: route => usedRefs().map(ref => splitRef(ref)).filter(used => used?.provider === route).map(used => used.model),
    record: sessionId => store().sessions[sessionId],
    saveRecord: (sessionId, record) => {
      store().sessions[sessionId] = record
      void rt.save().catch(() => {})
    },
    recordUsage: entry => rt.recordUsage?.(entry),
    savedWindow: (route, model) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return undefined
      const byRoute = ownOf(store().windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) return undefined
      return ownOf(byRoute, model)
    },
    saveWindow: (route, model, size) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return
      const windows = store().windows
      let byRoute = ownOf(windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) {
        byRoute = Object.create(null)
        windows[route] = byRoute
      }
      if (ownOf(byRoute, model) === size) return
      byRoute[model] = size
      rt.contextRuntime?.clearWindowCache?.()
      void rt.save().catch(() => {})
    },
    // A change that rides along with the next save: the CLI reports its context on
    // every model call.
    patchRecord: (sessionId, patch) => {
      const record = store().sessions[sessionId]
      if (record !== undefined) Object.assign(record, patch)
    },
    presetFor: sessionId => presetOf(rt, sessionId),
    requiredPresetFor: sessionId => requiredPresetOf(rt, sessionId),
    freshMemoryView: sessionId => rt.freshMemoryView?.(sessionId),
    onCompaction: (sessionId, info) => {
      rt.contextRuntime?.bumpEpoch(sessionId, info?.reason ?? 'cli-compaction')
      if (info?.reason === 'resume-dropped' && Number.isInteger(info?.compactions)) {
        rt.contextRuntime?.setCliCompactions(sessionId, info.compactions)
      }
      rt.renewMemory?.(sessionId)
    },
    switchOnResumeLost: sessionId => rt.isBotSession?.(sessionId) === true && rt.readOnly?.() === undefined,
    cwdFor: async (sessionId, session) => {
      try {
        if (session === undefined && rt.readSessionHeader !== undefined) {
          const header = await rt.readSessionHeader(sessionId)
          return rt.sessionFolder?.({ id: sessionId, header }) ?? header?.cwd ?? rt.teamFolder?.() ?? tmpdir()
        }
        session ??= (await rt.resolveAgent(sessionId)).session
        return rt.sessionFolder?.(session) ?? session.header?.cwd ?? rt.teamFolder?.() ?? tmpdir()
      } catch {
        return rt.teamFolder?.() ?? tmpdir()
      }
    },
    extraDirsFor: sessionId => rt.extraDirsOfSession?.(sessionId) ?? [],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    ptcRuntime: () => serviceOf(ctx, 'ptcRuntime') ?? ctx.get?.('ptcRuntime'),
    toolsFor: (options, sessionId = options?.sessionId) => {
      // MoMo bot's own team tools cross the bridge; the CLI keeps its own. DSH's
      // schedule tools ride along too: they are not team tools (they belong to the
      // harness preset), but without them the CLI finds no scheduling tool in the
      // MCP catalog at all and falls back on its own native scheduler — invisible
      // to the user's team — exactly what the bridge instructions forbid.
      // Read live scoped schemas from the active Agent when available so
      // `notifications/tools/list_changed` immediately serves fresh tools/list
      // without waiting for the next adapter.stream() turn.
      const names = new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action', ...BRIDGED_SCHEDULE_TOOLS, ...LIBRARY_TOOL_NAMES])
      if (!rt.canManageWatchesInSession?.(sessionId)) for (const name of WATCH_TOOLS) names.delete(name)
      const liveAgent = sessionId === undefined ? undefined : ctx.get?.('agents')?.get?.(sessionId)
      const live = liveAgent === undefined ? undefined : toolSchemasOf(ctx, liveAgent)
      if (live !== undefined) return live.filter(tool => names.has(tool.name))
      // Under a PTC root whose bulk enumeration returns only `run_code` (or throws),
      // probe the registry per bridged tool name so Agent-scoped registrations and
      // restrictions remain authoritative (#2553).
      if (liveAgent !== undefined) {
        const probed = toolSchemasByName(ctx, liveAgent, names)
        if (probed !== undefined && probed.length > 0) return probed
      }
      const owned = [
        ...(liveAgent === undefined ? [] : rt.codeModeRegistryFor?.(liveAgent)?.native.getAll(liveAgent) ?? []),
        ...(sessionId === undefined ? [] : rt.scopedToolsOf?.(sessionId) ?? []),
        ...(liveAgent === undefined ? [] : localApprovalRegistry?.getAll(liveAgent) ?? []),
      ].map(projectToolSchemaEntry).filter(tool => tool !== undefined && names.has(tool.name))
      if (owned.length > 0) return [...new Map(owned.map(tool => [tool.name, tool])).values()]
      const fromOptions = (options?.tools ?? []).filter(tool => names.has(tool.name))
      if (fromOptions.length > 0) return fromOptions
      // Last resort under a PTC-only stream (`options.tools === [run_code]`) when
      // the host cannot enumerate or look up bound tools by name: project the Bot's
      // currently scoped team/local-agent tools directly.
      const ptcOnly = Array.isArray(options?.tools) && options.tools.some(tool => tool?.name === 'run_code')
      if (ptcOnly && sessionId !== undefined && typeof rt.scopedToolsOf === 'function') {
        return rt.scopedToolsOf(sessionId).filter(tool => names.has(tool.name))
      }
      return []
    },
  })

  let registration
  let registeredRoutes = new Set()
  const llm = () => serviceOf(ctx, 'llm')
  const supported = () => typeof llm()?.registerAdapter === 'function'
  const usedRefs = () => [...new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel]).filter(Boolean))]
  // A route a Bot runs on stays registered when its CLI goes away: the turn then fails
  // with the repair card, and nothing moves the Bot to another run mode by itself.
  const activeProfileRoutes = () => profileRouteId().filter(route => found.has(splitProfileRoute(route).baseRoute))
  const servedRoutes = () => [...new Set([...found.keys(), ...activeProfileRoutes(), ...customRouteId(), ...usedRefs().map(ref => splitRef(ref)?.provider).filter(isLocalAgentRoute)])]
  function applyRoutes() {
    if (!supported()) return
    const candidates = servedRoutes()
    if (registration === undefined && candidates.length === 0) return
    const taken = new Set(llm().listProviders().map(provider => provider.id).filter(route => !registeredRoutes.has(route)))
    const routes = candidates.filter(route => {
      if (!taken.has(route)) return true
      rt.warn?.('ds-bot: skipping local agent route "%s": another adapter is registered', route)
      return false
    })
    // The initial registration needs at least one provider; an empty replace
    // is legal and keeps the adapter registered with zero routes.
    if (registration === undefined) {
      if (routes.length === 0) return
      registration = llm().registerAdapter(routes, adapter)
    } else registration.replace(routes)
    registeredRoutes = new Set(routes)
  }
  // Custom agents hold a route whether or not their command resolves yet; a
  // missing one fails at prompt time with a typed error.
  try { applyRoutes() } catch (error) { rt.warn?.('ds-bot: initial local agent registration failed: %s', error) }
  const initialScan = scan().catch(error => rt.warn?.('ds-bot: initial local agent scan failed: %s', error))
  // The state load can replace the custom routes and the paths selected for built-ins.
  void rt.load?.().then(() => { if (!disposed) return scan() }).catch(() => {})
  const prevSecretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    prevSecretsChanged?.()
    if (!disposed) void adapter.secretsChanged?.().catch(() => {})
  }
  const offAdopted = rt.onAdopted?.(() => {
    adapter.dropWindows()
    rt.contextRuntime?.clearWindowCache?.()
  })
  // The callback returns the disposer: running adapter.dispose() inside the
  // setup would leave the adapter disposed from the moment it installs.
  ctx.effect(() => async () => {
    disposed = true
    offAdopted?.()
    await managedLogin.dispose()
    for (const entries of candidates.values()) for (const entry of entries.values()) entry.versionAbort?.abort()
    for (const entry of found.values()) entry.signInAbort?.abort()
    for (const entry of profileProbes.values()) {
      entry.signInAbort?.abort()
    }
    profileProbes.clear()
    registration?.()
    await Promise.all([initialScan, quotaProbes.dispose(), adapter.dispose()])
  }, 'ds-bot: local agents')

  // ---------------------------------------------------------------------------
  // Helpers the rest of the host asks.

  const isLocalAgentRef = ref => isLocalAgentRoute(splitRef(ref)?.provider ?? '')
  // What a ref runs on: the local agent's route, or 'model' for MoMo bot's own models.
  // Two refs with the same answer share a conversation; two with different ones never do.
  const engineOf = (ref) => {
    if (!ref) return undefined
    return isLocalAgentRef(ref) ? splitRef(ref).provider : 'model'
  }
  // The model the Bot asked for decides, not the one last applied, which lags behind it.
  const engineOfBot = bot => engineOf(bot?.model ?? bot?.appliedModel)
  const localAgentOf = (bot) => {
    const ref = bot?.model ?? bot?.appliedModel
    return ref !== undefined && isLocalAgentRef(ref) ? ref : undefined
  }
  const isLocalAgentSession = (sessionId) => {
    const bot = rt.botOf(rt.selfOf(sessionId))
    return bot !== undefined && localAgentOf(bot) !== undefined
  }

  // Honest execution boundaries for the coordination scheduler (`dsh-adapter.js`):
  // local CLIs own their internal tool loop, cannot be mid-turn forked to background,
  // serialize per CLI session, and require exclusive workspace access unless isolated.
  const localAgentCapability = (botOrId) => {
    const bot = typeof botOrId === 'string'
      ? (rt.botOf?.(botOrId) ?? rt.botOf?.(rt.selfOf?.(botOrId)))
      : botOrId
    const ref = localAgentOf(bot)
    if (ref === undefined) {
      return {
        isLocalAgent: false,
        route: null,
        engineKind: null,
        executionKind: 'dsh',
        supportsD1D4: true,
        supportsSteer: true,
        serialPerSession: false,
        allowForkHandoff: true,
        exclusiveWorkspace: false,
        cwdPerProcess: false,
      }
    }
    const route = splitRef(ref)?.provider ?? null
    const baseRoute = route ? (splitProfileRoute(route)?.baseRoute ?? route) : null
    const spec = baseRoute ? engineSpecOf(baseRoute, customAgents()) : undefined
    const engineKind = spec?.kind ?? null
    // Codex (`turn/steer`) and Claude Code (`stream-json` stdin) accept mid-turn steer;
    // ACP engines process one prompt at a time and queue follow-ups as the next turn.
    const supportsSteer = engineKind === 'codex' || engineKind === 'claude'
    return {
      isLocalAgent: true,
      route,
      engineKind,
      executionKind: 'local_cli',
      supportsD1D4: false,
      supportsSteer,
      serialPerSession: true,
      allowForkHandoff: false,
      exclusiveWorkspace: true,
      cwdPerProcess: spec?.cwdPerProcess === true,
    }
  }

  // ---------------------------------------------------------------------------
  // approve_agent_action: the CLI's permission prompts arrive through it as an
  // ordinary approval card. It stays off rt.teamTools (the catalog every Bot
  // gets): it joins a local-agent Bot's scope, and is global below for every
  // other Session on a local route.

  rt.localAgentTools = [defineTool({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action you want to take: running a command, changing files, or reaching the network. The agent runtime asks this on your behalf when its own permission system wants a decision.',
    parameters: {
      action: { type: 'string', required: true, description: 'What the action does, in one line' },
      detail: { type: 'string', description: 'The exact command, paths, or arguments, when it helps the decision' },
    },
    output,
    localAgentOnly: true,
    async execute(args, exec) {
      const approval = ctx.get?.('approval')
      if (approval === undefined || exec.agent?.session === undefined) return 'denied: approvals are not available here'
      const text = `${args.action}${args.detail ? `\n${args.detail}` : ''}`
      const request = {
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: text.slice(0, 500),
        displayReason: { en: text.slice(0, 500) },
        ...(exec.signal ? { signal: exec.signal } : {}),
      }
      const evidence = adapter.approvalEvidence(exec.agent.session.id, exec.callId)
        ?? (exec.rootCallId !== undefined ? adapter.approvalEvidence(exec.agent.session.id, exec.rootCallId) : undefined)
      const outcome = await (rt.requestActionApproval
        ? rt.requestActionApproval(request, evidence)
        : approval.request(request))
      // The adapter decides the CLI's option from this structured result;
      // only an explicit {"decision":"allow"} counts. Report it in-process too:
      // under PTC the text DSH hands back is run_code's rendered output, not
      // this value, so parsing display text would turn an allow into a denial.
      const decision = outcome === 'allowed-once' ? 'allow' : 'deny'
      adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, decision)
      return JSON.stringify({ decision })
    },
  })]

  // Any Session can pick a local route, but a Bot's scope is the only one
  // tools.js gives approve_agent_action. Every other Session gets it globally
  // on the steps that run on a local route, so its CLI's prompts are asked.
  const tools = ctx.get?.('tools')
  if (typeof tools?.include === 'function') {
    const registry = localApprovalRegistry = new AgentToolRegistry()
    registry.register(rt.localAgentTools[0])
    const sync = agent => {
      if (!agent) return
      const selection = agent.model?.current?.() ?? agent.options
      registry.set(agent, isLocalAgentRoute(selection?.provider) && rt.isBotSession?.(agent.session?.id) !== true ? [rt.localAgentTools[0].name] : [])
    }
    const syncAll = () => { for (const agent of ctx.get?.('agents')?.list?.() ?? []) sync(agent) }
    ctx.effect(() => tools.include(registry), 'ds-bot: local agent approvals')
    ctx.on('agent/created', ({ agent }) => sync(agent))
    ctx.on('agent-preset/selected', sessionId => sync(ctx.get?.('agents')?.get?.(sessionId)))
    ctx.on('session/event', (session, event) => {
      if (event.type === 'model/selection') sync(ctx.get?.('agents')?.get?.(session.id))
    })
    const off = rt.onSaved?.(syncAll)
    if (off) ctx.effect(() => off, 'ds-bot: local agent approval availability')
    syncAll()
  } else if (typeof tools?.register === 'function') {
    ctx.effect(() => tools.register(rt.localAgentTools[0], {
      when: ({ agent, modelSelection }) => isLocalAgentRoute(modelSelection?.provider) && rt.isBotSession?.(agent?.session?.id) !== true,
    }), 'ds-bot: local agent approvals')
  }

  // ---------------------------------------------------------------------------
  // The Settings page's endpoints.

  const detected = () => Object.entries(ENGINES).flatMap(([route, spec]) => {
    const entry = found.get(route)
    const override = executableOverride(route)
    const available = entry !== undefined && registeredRoutes.has(route)
    if (!available && override === undefined) return []
    return [{
      route, name: spec.name, path: entry?.path ?? null, version: entry?.version ?? null, available,
      executableOverride: override ?? null,
      executables: [...(candidates.get(route)?.values() ?? [])].map(candidate => ({ path: candidate.path, version: candidate.version ?? null })),
      signIn: available ? signInFor(spec, entry.path, { exact: true }) : undefined,
      signedIn: available ? entry.signedIn ?? null : null,
      authMethod: available ? entry.authMethod ?? null : null,
      ...(available ? { loginKind: globalLoginKind(route) } : {}),
      supportsProfiles: available && supportsProfiles(route),
      supportsQuota: available && supportsQuota(spec.quota, entry.version),
      quotaCooldownUntil: quotaCooldowns.until(route) ?? null,
    }]
  })
  const profileViewOf = (profile) => {
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    const pState = profileProbes.get(route)
    return {
      id: profile.id,
      baseRoute: profile.baseRoute,
      route,
      name: profile.name,
      displayName: spec?.name ?? `${ENGINES[profile.baseRoute]?.name ?? profile.baseRoute} (${profile.name})`,
      configDir: spec?.profileDir ?? profile.configDir ?? null,
      customConfigDir: profile.configDir ?? null,
      quotaBackup: profile.quotaBackup === true,
      quotaCooldownUntil: quotaCooldowns.until(route) ?? null,
      env: profile.env ?? {},
      available: Boolean(baseFound && registeredRoutes.has(route)),
      path: baseFound?.path ?? null,
      version: baseFound?.version ?? null,
      supportsDeviceLogin: managedLoginKind(profile) !== undefined,
      loginKind: managedLoginKind(profile),
      signIn: baseFound && signInFor(spec, baseFound.path, { exact: true }),
      signedIn: baseFound ? (pState?.signedIn ?? null) : null,
      authMethod: baseFound ? (pState?.authMethod ?? null) : null,
    }
  }
  const profilesView = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && isValidProfileId(profile?.id))
    .map(profileViewOf)
  const customView = () => store().custom.map(agent => ({ ...agent, route: customRoute(agent.id), available: registeredRoutes.has(customRoute(agent.id)) }))

  const findProfile = (body) => {
    if (typeof body?.route === 'string' && body.route.trim() !== '') {
      const split = splitProfileRoute(body.route.trim())
      if (split === null) return { index: -1, entry: undefined }
      const index = store().profiles.findIndex(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
      return { index, entry: index === -1 ? undefined : store().profiles[index] }
    }
    const baseRoute = typeof body?.baseRoute === 'string' ? body.baseRoute.trim() : ''
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (baseRoute === '' || id === '') return { index: -1, entry: undefined }
    const index = store().profiles.findIndex(profile => profile?.baseRoute === baseRoute && profile?.id === id)
    return { index, entry: index === -1 ? undefined : store().profiles[index] }
  }

  function managedLoginEndpoint(body) {
    const { route, action } = body ?? {}
    const globalKind = globalLoginKind(route)
    const { entry } = findProfile({ route })
    const kind = globalKind ?? managedLoginKind(entry)
    if (kind === undefined) throw invalid('Choose a managed CLI profile with guided sign-in')
    if (action === 'submit-code') {
      const status = managedLogin.submit(route, body.code)
      if (status === undefined) throw invalid('No sign-in is waiting for a valid authorization code')
      return status
    }
    if (action === 'status') return managedLogin.view(route)
    if (action === 'cancel') return managedLogin.cancel(route)
    if (action !== 'start' && action !== 'sign-out') throw invalid('Unknown sign-in action')
    if (globalKind !== undefined && body.confirm !== true) throw invalid('Confirm changing the shared CLI sign-in')
    if (action === 'sign-out' && body.confirm !== true) throw invalid('Confirm signing out of this profile')
    const target = resolveLocalAgent(route)
    if (!target?.executable || disposed) throw invalid('The local agent is unavailable')
    if (globalKind !== undefined) {
      return managedLogin.change(route, { ...target, spec: { ...target.spec, profileDir: rt.home } }, kind, action === 'start')
    }
    const dir = target.spec.profileDir
    const root = join(rt.home, 'cli-profiles')
    try {
      if (lstatSync(dir).isSymbolicLink() || lstatSync(root).isSymbolicLink()
        || realpathSync(dir) !== join(realpathSync(root), `${ENGINES[entry.baseRoute].id}-${entry.id}`)) throw new Error()
    } catch {
      throw invalid('The managed profile folder is unavailable')
    }
    return managedLogin.change(route, target, kind, action === 'start')
  }

  const clearRouteSessions = (route) => {
    const sessions = store().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (record?.route !== route) continue
      // Preserve the binding of a part that ran on a backup account. Account
      // removal or identity changes must not reconnect that part to Global.
      if (record.quotaBaseRoute !== undefined) {
        sessions[sessionId] = { route, quotaBaseRoute: record.quotaBaseRoute, quotaBindingLost: true }
      } else {
        delete sessions[sessionId]
      }
    }
  }

  // Collects active, retired, and Bot-referenced profile IDs for a base CLI route
  // so removing and recreating a profile never silently rebinds an existing Bot.
  const reservedProfileIds = (baseRoute) => {
    const activeIds = new Set(
      store().profiles
        .filter(profile => profile?.baseRoute === baseRoute && typeof profile.id === 'string')
        .map(profile => profile.id),
    )
    const retiredOrReferencedIds = new Set()
    for (const route of store().retiredProfiles) {
      const split = splitProfileRoute(route)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    for (const ref of usedRefs()) {
      const split = splitProfileRoute(splitRef(ref)?.provider)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    const allIds = new Set([...activeIds, ...retiredOrReferencedIds])
    return { activeIds, retiredOrReferencedIds, allIds }
  }

  // One CLI's models: the first look starts that CLI, later ones read what it said.
  const localAgentModels = route => (registeredRoutes.has(route) ? adapter.probeModels(route) : Promise.resolve([]))
  const localAgentWorkspaceModels = (route, model, cwd, options) => {
    if (!registeredRoutes.has(route) || !adapter.specOf(route)?.modelScopedThoughtLevels) return undefined
    return adapter.modelsInWorkspace(route, model, cwd ?? rt.teamFolder?.() ?? tmpdir(), options)
  }
  const resolveLocalAgent = route => {
    const spec = registeredRoutes.has(route) ? adapter.specOf(route) : undefined
    if (spec !== undefined) return { spec, executable: findEngineExecutable(spec, findFor(spec)) }
  }
  const connectionTests = new Set()
  async function testConnection(route, signal) {
    if (typeof route !== 'string' || route === '') throw invalid('Choose a local Agent')
    if (connectionTests.has(route)) return { status: 'busy' }
    connectionTests.add(route)
    try {
      await scan()
      const resolved = resolveLocalAgent(route)
      if (!resolved?.executable) return { status: 'launch' }
      return await testLocalAgentConnection({ route, ...resolved, signal })
    } finally {
      connectionTests.delete(route)
    }
  }

  let executableWrite = Promise.resolve()
  function setExecutable(body) {
    const update = executableWrite.then(async () => {
      const { route, path: value } = body ?? {}
      if (typeof route !== 'string' || !Object.hasOwn(ENGINES, route)) throw invalid('Unknown built-in local agent')
      if (managedLogin.busy(route) || profileRouteId().some(profile => splitProfileRoute(profile)?.baseRoute === route && managedLogin.busy(profile))) {
        throw invalid('Finish or cancel sign-in before changing the CLI executable')
      }
      const path = value === null ? undefined : validateExecutablePath(value)
      if (value !== null && path === undefined) throw invalid('Enter the absolute path to an executable file')
      await refreshSearchDirs()
      const overrides = executableOverrides()
      const previous = executableOverride(route)
      if (path !== previous) {
        // The old executable stays active until the preference has been saved.
        pendingOverrides.set(route, previous)
        if (path === undefined) delete overrides[route]
        else overrides[route] = path
        try {
          await rt.save()
        } catch (error) {
          if (previous === undefined) delete overrides[route]
          else overrides[route] = previous
          throw error
        } finally {
          pendingOverrides.delete(route)
        }
      }
      await scanInstalled()
      await rt.catalog?.({ fresh: true })
      return freshList()
    })
    executableWrite = update.catch(() => {})
    return update
  }

  async function localAgentsEndpoint(endpoint, body, signal) {
    switch (endpoint) {
      case 'local-agents': {
        await scan()
        return freshList()
      }
      case 'local-agent-refresh': {
        adapter.dropModelCache()
        await scan({ force: true })
        await rt.catalog?.({ fresh: true })
        return freshList({ forceSignIn: true, forceVersion: true })
      }
      case 'local-agent-executable-set':
        return setExecutable(body)
      case 'local-agent-test':
        return testConnection(body.route, signal)
      case 'local-agent-device-login':
        return managedLoginEndpoint(body)
      case 'local-agent-models': {
        const route = String(body.route ?? '')
        const models = registeredRoutes.has(route) && adapter.specOf(route)?.kind === 'claude'
          ? await adapter.claudePickerModels(route)
          : await localAgentModels(route)
        await rt.catalog?.({ fresh: true })
        return models
      }
      case 'local-agent-quota': {
        const route = typeof body?.route === 'string' ? body.route : ''
        const spec = Object.hasOwn(ENGINES, route) ? ENGINES[route] : undefined
        const quota = spec?.quota
        if (quota === undefined) return unsupportedQuota('engine')
        await initialScan
        const entry = found.get(route)
        if (disposed || entry === undefined || !registeredRoutes.has(route)) return unsupportedQuota('unavailable')
        const view = await quotaProbes.read(route, {
          refresh: body.refresh === true,
          async probe(signal) {
            signal.throwIfAborted()
            if (quota.minVersion !== undefined) {
              // An older CLI may treat an unknown slash command as a model prompt.
              const version = await checkVersion(entry.path, spec.version ?? ['--version'], probeEnv(spec.env ?? {}), { signal })
              signal.throwIfAborted()
              if (!version?.ok || !supportsQuota(quota, version.version)) {
                return { status: 'unsupported', unsupportedReason: 'version' }
              }
            }
            return quota.probe(entry.path, { signal })
          },
        })
        quotaCooldowns.observe(route, view)
        return view
      }
      case 'local-agent-add': {
        const clean = validateCustom(body)
        await refreshSearchDirs()
        if (findExecutable(clean.command) === undefined && !clean.command.includes('/') && !clean.command.includes('\\')) {
          throw new Error(`No program named ${clean.command} was found`)
        }
        const entry = { id: `agent-${Date.now().toString(36)}`, ...clean }
        store().custom.push(entry)
        applyRoutes()
        await rt.save()
        return { ...entry, route: customRoute(entry.id) }
      }
      case 'local-agent-update': {
        const entry = store().custom.find(agent => agent.id === body.id)
        if (entry === undefined) throw new Error('Unknown agent')
        const clean = validateCustom({ name: body.name ?? entry.name, command: body.command ?? entry.command, args: body.args ?? entry.args })
        const route = customRoute(entry.id)
        const launchChanged = clean.command !== entry.command || JSON.stringify(clean.args) !== JSON.stringify(entry.args)
        Object.assign(entry, clean)
        adapter.dropModelCache(route)
        if (launchChanged) {
          dropPersistedWindows(route)
          adapter.dropWindows(route)
          rt.contextRuntime?.clearWindowCache?.()
        }
        await rt.save()
        return { ...entry, route }
      }
      case 'local-agent-remove': {
        const at = store().custom.findIndex(agent => agent.id === body.id)
        if (at === -1) throw new Error('Unknown agent')
        const [removed] = store().custom.splice(at, 1)
        const route = customRoute(removed.id)
        dropPersistedWindows(route)
        adapter.dropModelCache(route)
        adapter.dropWindows(route)
        rt.contextRuntime?.clearWindowCache?.()
        applyRoutes()
        await rt.save()
        return customView()
      }
      case 'local-agent-profile-add': {
        const baseRoute = String(body?.baseRoute ?? '').trim()
        const { activeIds, retiredOrReferencedIds, allIds } = reservedProfileIds(baseRoute)
        const clean = validateProfile(body ?? {}, { existingIds: allIds })
        if (body?.quotaBackup === true) clean.quotaBackup = true
        if (activeIds.has(clean.id)) throw invalid(`A profile with ID "${clean.id}" already exists for ${ENGINES[clean.baseRoute].name}`)
        if (retiredOrReferencedIds.has(clean.id)) {
          throw invalid(`Profile ID "${clean.id}" for ${ENGINES[clean.baseRoute].name} was previously removed or is still referenced by a Bot; choose a different ID`)
        }
        const managed = clean.configDir === undefined
        const dir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, dir, store().profiles, { home: rt.home })
        ensureProfileDir(dir, { managed })
        store().profiles.push(clean)
        if (!found.has(clean.baseRoute)) await scan()
        applyRoutes()
        await Promise.all([probeVersions(), probeProfileSignIn(clean, { force: true })])
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profileViewOf(clean)
      }
      case 'local-agent-profile-update': {
        const { entry } = findProfile(body)
        if (entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        if (managedLogin.busy(route)) throw invalid('Finish or cancel sign-in before editing this profile')
        const prevDir = entry.configDir ?? defaultProfileDir(rt.home, entry.baseRoute, entry.id)
        const prevEnv = JSON.stringify(entry.env ?? {})
        const nextConfigDir = body?.configDir === undefined ? entry.configDir : body.configDir
        const nextEnv = body?.env === undefined ? entry.env : body.env
        const clean = validateProfile({
          id: entry.id,
          baseRoute: entry.baseRoute,
          name: body?.name ?? entry.name,
          configDir: nextConfigDir,
          env: nextEnv,
        })
        const managed = clean.configDir === undefined
        const newDir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, newDir, store().profiles, { home: rt.home, ignoreId: entry.id })
        const dirChanged = newDir !== prevDir
        const configChanged = dirChanged || JSON.stringify(clean.env ?? {}) !== prevEnv
        ensureProfileDir(newDir, { managed })
        entry.name = clean.name
        if (clean.configDir !== undefined) entry.configDir = clean.configDir
        else delete entry.configDir
        if (clean.env !== undefined && Object.keys(clean.env).length > 0) entry.env = clean.env
        else delete entry.env
        if (configChanged || body?.quotaBackup === false) delete entry.quotaBackup
        else if (body?.quotaBackup === true) entry.quotaBackup = true
        if (configChanged) {
          quotaCooldowns.clear(route)
          dropPersistedWindows(route)
          adapter.dropWindows(route)
          rt.contextRuntime?.clearWindowCache?.()
          await adapter.closeRoute(route, 'the local agent configuration changed', { code: 'LOCAL_AGENT_EXIT' })
          if (dirChanged) clearRouteSessions(route)
          clearProfileProbe(route)
          await probeProfileSignIn(entry, { force: true })
        }
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profileViewOf(entry)
      }
      case 'local-agent-profile-remove': {
        const { index, entry } = findProfile(body)
        if (index === -1 || entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        if (managedLogin.busy(route)) throw invalid('Finish or cancel sign-in before removing this profile')
        managedLogin.forget(route)
        store().profiles.splice(index, 1)
        quotaCooldowns.clear(route)
        const retired = store().retiredProfiles
        if (!retired.includes(route)) retired.push(route)
        dropPersistedWindows(route)
        adapter.dropWindows(route)
        rt.contextRuntime?.clearWindowCache?.()
        clearProfileProbe(route)
        await adapter.closeRoute(route, 'the local agent profile was removed', { code: 'LOCAL_AGENT_MISSING' })
        clearRouteSessions(route)
        applyRoutes()
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profilesView()
      }
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  // Cleans up a forgotten or archived session's live CLI handle and persisted record.
  function forgetLocalAgentSession(sessionId, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    void adapter.closeSession(sessionId, 'session forgotten').catch(() => {})
    const sessions = store().sessions
    if (!Object.hasOwn(sessions, sessionId)) return false
    delete sessions[sessionId]
    if (persist && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return true
  }

  // Holds restorable sessions across the brief window between leaving `state.bots`/`state.rooms`
  // and landing in `workspaceRegistry.archivedSessionIds` while `archiveBotMemory`/`archiveRoomMemory`
  // triggers `pruneSnapshots()`.
  const retainedDuringArchive = new Map()
  function retainLocalAgentSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return () => {}
    retainedDuringArchive.set(sessionId, (retainedDuringArchive.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (retainedDuringArchive.get(sessionId) ?? 1) - 1
      if (next <= 0) retainedDuringArchive.delete(sessionId)
      else retainedDuringArchive.set(sessionId, next)
    }
  }

  // Prunes orphaned `state.localAgents.sessions` entries whose DS Bot sessions are no
  // longer live and cannot be restored from Archived Sessions (retired Bot parts, settled
  // tasks, private deleted Bots, or physically deleted sessions). Active Classic chats and
  // restorable archived sessions keep their CLI thread bindings so restore keeps continuity.
  function pruneLocalAgentSessions(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const sessions = store().sessions
    const isTeamSession = id => (typeof rt.isTeamSession === 'function'
      ? rt.isTeamSession(id)
      : rt.selfOf?.(id) !== undefined
        || rt.botOf?.(id) !== undefined
        || rt.roomOf?.(id) !== undefined
        || rt.pastOwners?.has?.(id) === true)
    const privateArchiveIds = new Set()
    for (const archive of state.privateArchives ?? []) {
      if (typeof archive?.id === 'string') privateArchiveIds.add(archive.id)
      for (const sid of archive?.sessionIds ?? []) {
        if (typeof sid === 'string') privateArchiveIds.add(sid)
      }
    }
    const archivedRaw = ctx.get?.('workspaceRegistry')?.archivedSessionIds ?? ctx.workspaceRegistry?.archivedSessionIds
    const restorableArchived = new Set()
    if (Array.isArray(archivedRaw) || archivedRaw instanceof Set) {
      for (const sid of archivedRaw) {
        if (typeof sid === 'string' && sid !== '' && !isTeamSession(sid) && !privateArchiveIds.has(sid)) {
          restorableArchived.add(sid)
        }
      }
    }
    const classicAgentIds = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sid of agent?.sessions ?? []) {
        if (typeof sid === 'string' && sid !== '') classicAgentIds.add(sid)
      }
    }
    let removed = 0
    for (const sid of Object.keys(sessions)) {
      if (
        liveIds.has(sid)
        || classicAgentIds.has(sid)
        || rt.agentOf?.(sid) !== undefined
        || restorableArchived.has(sid)
        || (retainedDuringArchive.get(sid) ?? 0) > 0
      ) {
        continue
      }
      void adapter.closeSession(sid, 'session pruned').catch(() => {})
      delete sessions[sid]
      removed += 1
    }
    if (removed > 0 && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return removed
  }

  const forkEntryOf = (route) => {
    if (typeof route !== 'string' || route === '' || adapter.isForkUnsupported(route)) return undefined
    const profile = splitProfileRoute(route)
    if (profile !== null && adapter.specOf(route) === undefined) return undefined
    return found.get(profile?.baseRoute ?? route)
  }
  const localAgentSupportsFork = route => forkEntryOf(route)?.supportsFork === true

  // On-demand version probe for one route when starting a fork-eligible task,
  // reusing the cached/in-flight probe so native forks work immediately after restart
  // without waiting for Settings -> Local agents to be opened.
  async function ensureLocalAgentForkCapability(route) {
    await initialScan.catch(() => {})
    const entry = forkEntryOf(route)
    if (entry === undefined) return false
    if (entry.supportsFork !== undefined) return entry.supportsFork === true
    await probeEntryVersion(entry.candidate).catch(() => {})
    return localAgentSupportsFork(route)
  }

  Object.assign(rt, {
    isLocalAgentRoute, isLocalAgentRef, engineOf, engineOfBot, localAgentOf, isLocalAgentSession,
    localAgentCapability,
    localAgentRoutes: allRoutes, localAgentsEndpoint, localAgentModels, localAgentWorkspaceModels, resolveLocalAgent,
    localAgentSessionCwd: (sessionId, route) => adapter.sessionCwd(sessionId, route),
    withLocalAgentWorkspaceModels: (...args) => adapter.withWorkspaceModels(...args),
    isLocalAgentAvailable: route => registeredRoutes.has(route),
    isLocalAgentInstalled: route => resolveLocalAgent(route)?.executable !== undefined,
    localAgentSupportsFork,
    ensureLocalAgentForkCapability,
    forkLocalAgentSession: (fromSessionId, toSessionId, options) => adapter.forkSession(fromSessionId, toSessionId, options),
    forgetLocalAgentSession,
    pruneLocalAgentSessions,
    retainLocalAgentSession,
    engineNameOf: ref => (isLocalAgentRef(ref) ? adapter.providerInfo(splitRef(ref).provider).name : `the model ${ref}`),
    closeLocalAgentSession: (sessionId, reason) => adapter.closeSession(sessionId, reason),
    localAgentLaunchPreset: sessionId => adapter.live.get(String(sessionId))?.preset,
    // The parts module's view of a CLI session's context, and the requests it makes of
    // the CLI when the conversation grows long: condense, write the handoff note, and
    // answer the context steward when the team has no model of its own.
    localAgentContext: sessionId => adapter.contextOf(String(sessionId)),
    localAgentCompact: (sessionId, signal) => adapter.compact(String(sessionId), signal),
    localAgentNote: (sessionId, text, signal, options) => adapter.note(String(sessionId), text, signal, options),
    localAgentAsk: (sessionId, request) => adapter.ask(String(sessionId), request),
    notifyLocalAgentToolsChanged: sessionId => adapter.notifyToolsChanged(sessionId),
    localAgentBadge: (ref) => {
      const provider = splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : undefined
    },
  })
}
