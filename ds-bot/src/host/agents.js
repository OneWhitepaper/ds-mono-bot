// MoMo agent owns ordinary Harness root Sessions in the team workspace. It is
// independent of the Bots and does not get the team tools.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { AGENT_SESSION_TITLE_MAX } from './constants.js'
import { MOMO_AGENT_NAME } from '../shared/brand.js'
import { installChatImport } from './chat-import.js'
import { indexAgentEditExecutions, installAgentMessageEdits } from './agent-message-edits.js'
import { installAgentSideSessions } from './agent-side-sessions.js'
import { serviceOf } from './services.js'
import { personalModelEffort } from './model-preferences.js'

const rootSessionIds = state => new Set(Object.values(state.agents ?? {}).flatMap(agent => agent.sessions ?? []))

function numberedTitle(title) {
  const match = /^(.*?)(?:\s*（([1-9]\d*)）|\s+\(([1-9]\d*)\))$/u.exec(title)
  const number = Number(match?.[2] ?? match?.[3])
  return match && Number.isSafeInteger(number) && number >= 2 && number < Number.MAX_SAFE_INTEGER
    ? { base: match[1], number }
    : undefined
}

function formatForkTitle(base, number) {
  const suffix = `（${number}）`
  // The pinned Harness also caps persisted titles at 80 UTF-8 bytes.
  let remaining = AGENT_SESSION_TITLE_MAX - Buffer.byteLength(suffix)
  let prefix = ''
  for (const codePoint of base) {
    remaining -= Buffer.byteLength(codePoint)
    if (remaining < 0) break
    prefix += codePoint
  }
  return prefix.trimEnd() + suffix
}

function nextForkTitle(sourceTitle, titles) {
  const source = numberedTitle(sourceTitle)
  const siblings = titles.map(numberedTitle).filter(Boolean)
  const sameFamily = (base, member) => formatForkTitle(base, member.number) === formatForkTitle(member.base, member.number)
  // A numbered child's base may have been shortened to fit the byte limit.
  // Recover the complete base from the source name when it still exists.
  const root = source && titles.find(title => title !== sourceTitle && sameFamily(title, source))
  const numberedSource = source && (root || siblings.some(sibling => sibling.number !== source.number && sameFamily(source.base, sibling)))
  const base = numberedSource ? (root || source.base) : sourceTitle
  let highest = numberedSource ? source.number : 1
  for (const sibling of siblings) {
    if (sameFamily(base, sibling)) highest = Math.max(highest, sibling.number)
  }
  return formatForkTitle(base, highest + 1)
}

function pinnedSessionIds(rt) {
  const owned = rootSessionIds(rt.state)
  const archived = new Set(rt.ctx.workspaceRegistry?.archivedSessionIds ?? [])
  return [...(rt.ctx.workspaceRegistry?.pinnedSessionIds ?? [])].filter(id => owned.has(id) && !archived.has(id))
}

function sessionReadingService(ctx) {
  const service = serviceOf(ctx, 'sessionStatus')
  return typeof service?.mark === 'function' && typeof service.follow === 'function' ? service : undefined
}

const canDeleteSessions = ctx => ctx.workspaceRegistry?.canDeleteSessions === true
  && typeof ctx.workspaceRegistry.deleteSession === 'function'

function deletedSessionChanges(agent, deleted) {
  const removedRoots = (agent.sessions ?? []).filter(id => deleted.has(id))
  const edits = Object.entries(agent.conversationEdits ?? {})
  const changes = {}
  for (const [name, key] of [['sessions', id => id], ['retiredSessions', id => id],
    ['sideSessions', item => item.id], ['retiredSideSessions', item => item.id]]) {
    const list = agent[name]
    if (list?.some(item => deleted.has(key(item)))) changes[name] = list.filter(item => !deleted.has(key(item)))
  }
  for (const [id, entry] of edits) {
    const previous = entry.versions ?? []
    const versions = previous.filter(item => !deleted.has(item.executionId))
    const removePending = deleted.has(entry.pending?.executionId)
    if (versions.length === previous.length && !removePending) continue
    changes.conversationEdits ??= { ...agent.conversationEdits }
    if (versions.length === 0 && (entry.pending === undefined || removePending)) {
      delete changes.conversationEdits[id]
    } else {
      const { pending, ...rest } = entry
      changes.conversationEdits[id] = { ...rest, versions, ...(removePending || !pending ? {} : { pending }) }
    }
  }
  // Native deletion leaves ordinary forks alive. Keep surviving MoMo edit
  // executions owned if a different caller removed just their logical root.
  const survivingEdits = [...removedRoots, ...(agent.retiredSessions ?? []).filter(id => deleted.has(id))]
    .filter(id => Object.hasOwn(changes.conversationEdits ?? agent.conversationEdits ?? {}, id))
  if (survivingEdits.length > 0) {
    changes.retiredSessions = [...(changes.retiredSessions ?? agent.retiredSessions ?? []), ...survivingEdits]
  }
  return changes
}

async function sessionReadingBaseline(service, signal) {
  const controller = new AbortController()
  const signals = [controller.signal, AbortSignal.timeout(5_000)]
  if (signal) signals.push(signal)
  const iterator = service.follow(AbortSignal.any(signals))[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done || first.value?.type !== 'baseline' || !Array.isArray(first.value.items)) {
      throw new Error('Session reading state is not available on this host')
    }
    return first.value.items
  } finally {
    controller.abort()
    await iterator.return?.()
  }
}

function agentSessionReadingState(rt, records) {
  const owned = rootSessionIds(rt.state)
  const archived = new Set(rt.ctx.workspaceRegistry?.archivedSessionIds ?? [])
  const activeIds = new Map([...owned].filter(id => !archived.has(id)).map(id => [rt.activeAgentExecution?.(id) ?? id, id]))
  const sessionReadStates = records.filter(record => activeIds.has(record.sessionId))
    .map(({ sessionId, completedTurn, readTurn, manualUnread }) => ({ sessionId: activeIds.get(sessionId), completedTurn, readTurn, manualUnread }))
  const unreadSessionIds = sessionReadStates.filter(record => record.manualUnread === true || record.completedTurn > record.readTurn)
    .map(record => record.sessionId)
  return { sessionReadStates, unreadSessionIds }
}

export async function agentSessionMenuState(rt, signal) {
  const registry = rt.ctx.workspaceRegistry
  const state = {
    pinnedSessionIds: pinnedSessionIds(rt),
    unreadSessionIds: [],
    sessionReadStates: [],
    sessionPinAvailable: typeof registry?.pinSession === 'function' && typeof registry.unpinSession === 'function',
    sessionUnreadAvailable: false,
  }
  const service = sessionReadingService(rt.ctx)
  if (service === undefined) return state
  try {
    const records = await sessionReadingBaseline(service, signal)
    return { ...state, ...agentSessionReadingState(rt, records), sessionUnreadAvailable: true }
  } catch {
    signal?.throwIfAborted()
  }
  return state
}

export function install(rt) {
  const { ctx, state } = rt

  /** @type {Map<string, string>} Session id -> MoMo agent record id. */
  const sessionIndex = new Map()
  let agentNames = new Map()
  const retiredIndex = new Map()
  const executionOwners = new Map()
  // store.js calls this from indexSessions after every adopt and save.
  rt.indexAgents = () => {
    const previousSessions = new Map(sessionIndex)
    const nextNames = new Map()
    sessionIndex.clear()
    retiredIndex.clear()
    executionOwners.clear()
    for (const agent of Object.values(state.agents)) {
      if (!agent || typeof agent.id !== 'string' || !agent.id) continue
      nextNames.set(agent.id, agent.name ?? '')
      for (const sessionId of agent.sessions ?? []) {
        sessionIndex.set(sessionId, agent.id)
        executionOwners.set(sessionId, sessionId)
      }
      if (Array.isArray(agent.retiredSessions)) {
        for (const sessionId of agent.retiredSessions) {
          retiredIndex.set(sessionId, agent.id)
          executionOwners.set(sessionId, sessionId)
        }
      }
      const reachable = new Set([...(agent.sessions ?? []), ...(agent.retiredSessions ?? [])])
      indexAgentEditExecutions(agent, (executionId, parentId) => {
        sessionIndex.set(executionId, agent.id)
        executionOwners.set(executionId, parentId)
        reachable.add(executionId)
      }, (executionId, parentId) => {
        retiredIndex.set(executionId, agent.id)
        executionOwners.set(executionId, parentId)
        reachable.add(executionId)
      })
      const activeSideIds = new Set((agent.sideSessions ?? []).map(item => item.id))
      const pending = [...(agent.sideSessions ?? []), ...(agent.retiredSideSessions ?? [])].filter(item => item?.origin === 'side' && typeof item.id === 'string' && typeof item.parentSessionId === 'string')
      for (let pass = 0; pass < pending.length; pass++) {
        let added = false
        for (const item of pending) {
          if (reachable.has(item.id) || !reachable.has(item.parentSessionId)) continue
          reachable.add(item.id)
          if (activeSideIds.has(item.id)) sessionIndex.set(item.id, agent.id)
          added = true
        }
        if (!added) break
      }
    }
    if (sessionIndex.size !== previousSessions.size || agentNames.size !== nextNames.size
      || [...sessionIndex].some(([id, owner]) => previousSessions.get(id) !== owner)
      || [...nextNames].some(([id, name]) => agentNames.get(id) !== name)) rt.bumpOwnershipRevision?.()
    agentNames = nextNames
  }
  rt.onSessionsIndexed?.(() => rt.indexAgents())
  // The MoMo agent a Session belongs to; Bot and group Sessions get undefined.
  const agentOf = sessionId => state.agents[sessionIndex.get(sessionId)]
  // A task can outlive the Session that created it. Retired Sessions are not
  // selectable conversation targets.
  const agentScheduleOwnerOf = sessionId => agentOf(sessionId) ?? state.agents[retiredIndex.get(sessionId)]
  const rememberRetired = (agent, sessionId) => {
    if (!Array.isArray(agent.retiredSessions)) agent.retiredSessions = []
    if (!agent.retiredSessions.includes(sessionId)) agent.retiredSessions.push(sessionId)
  }
  // A MoMo agent by id, for the windows that page its Sessions.
  const agentById = agentId => rt.own(state.agents, agentId)

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const record = (agentId) => {
    const agent = rt.own(state.agents, agentId)
    if (agent === undefined) throw new Error(`Unknown ${MOMO_AGENT_NAME}`)
    return agent
  }

  async function createAgentSession(agentId, workspaceId, agentPreset, workDir) {
    writeCheck()
    const agent = record(agentId)
    // A known workspace id or explicit working directory wins; anything else gets the team's own.
    let target
    if (typeof workDir === 'string') {
      const cleaned = workDir.trim() === '' ? undefined : await rt.cleanWorkDir(workDir)
      if (cleaned !== undefined) {
        const ws = await ctx.workspaceRegistry.resolveByPath(cleaned)
          ?? await ctx.workspaceRegistry.create(cleaned, basename(cleaned) || MOMO_AGENT_NAME)
        target = ws.id
      } else {
        target = await rt.ensureWorkspace()
      }
    } else {
      target = typeof workspaceId === 'string' && ctx.workspaceRegistry.get(workspaceId)
        ? workspaceId
        : await rt.ensureWorkspace()
    }
    const preset = typeof agentPreset === 'string' && agentPreset.trim() !== '' && agentPreset.trim().length <= 128
      ? agentPreset.trim()
      : undefined
    let initialModel = await rt.newMoMoAgentDefault?.()
    const selected = initialModel ?? serviceOf(ctx, 'agentDefaultModel')?.currentSelection?.()
    if (selected?.provider && selected.model && selected.reasoningEffort === undefined) {
      const effort = await personalModelEffort(rt, `${selected.provider}/${selected.model}`)
      if (effort !== undefined) initialModel = { ...selected, reasoningEffort: effort }
    }
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({
      workspaceId: target,
      ...(preset ? { agentPreset: preset } : {}),
      ...(initialModel && rt.createManagedSession ? { initialModel } : {}),
    })
    agent.sessions.push(sessionId)
    await rt.save()
    return sessionId
  }

  let forkQueue = Promise.resolve()
  function forkAgentSession(sessionId, options) {
    // Choose the next title only after the preceding fork has been saved.
    const fork = forkQueue.then(() => rt.withAgentConversationWrite(sessionId, executionId => (
      forkAgentSessionInner(executionOwners.get(sessionId) ?? sessionId, executionId, options)
    )))
    forkQueue = fork.catch(() => {})
    return fork
  }

  async function forkAgentSessionInner(sessionId, executionId, { atSeq, settledAtReply = false } = {}) {
    writeCheck()
    const agent = agentOf(sessionId)
    if (agent === undefined) throw new Error(`Session does not belong to ${MOMO_AGENT_NAME}`)
    if (settledAtReply) {
      activeRootSession(sessionId)
      if (rt.forkManagedSession === undefined) throw new Error('Message branching is not available on this host')
    }
    const doFork = rt.forkManagedSession ?? (typeof ctx.sessionController?.fork === 'function' ? req => ctx.sessionController.fork(req) : undefined)
    if (doFork === undefined) throw new Error('Session fork is not available on this host')
    const req = {
      sessionId: executionId,
      ...(Number.isSafeInteger(atSeq) && atSeq >= 0 ? { atSeq } : {}),
      ...(settledAtReply ? { settledAtReply } : {}),
    }
    if (typeof serviceOf(ctx, 'sessionTitle')?.rename !== 'function') {
      throw new Error('Session renaming is not available on this host')
    }
    const title = await agentForkTitle(agent, sessionId)
    const res = await doFork(req)
    const forkedId = typeof res === 'string' ? res : res?.sessionId
    if (typeof forkedId !== 'string' || forkedId === '' || forkedId === executionId) {
      throw new Error('Failed to fork session')
    }
    let accepted
    try {
      accepted = await writeSessionTitle(forkedId, title, { flush: true })
      if (agentById(agent.id) !== agent) throw new Error(`Unknown ${MOMO_AGENT_NAME}`)
      if (!agent.sessions.includes(forkedId)) agent.sessions.push(forkedId)
      await rt.save({ required: true })
    } catch (error) {
      agent.sessions = agent.sessions.filter(id => id !== forkedId)
      rt.indexAgents()
      try { await ctx.workspaceRegistry.archiveSession(forkedId) } catch {}
      rt.releaseSession?.(forkedId, { reason: 'fork-failed' })
      throw error
    }
    return {
      sessionId: forkedId,
      agentId: agent.id,
      title: accepted?.title ?? title,
      titleSeq: accepted?.eventSeq,
    }
  }

  // A root Session the user opened from a MoMo agent page (the hero's workspace
  // picker or a fork) is adopted into the same Agent: it keeps dsh's surface and
  // the team tools stay hidden.
  async function adoptAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (agent.sessions.includes(sessionId)) return sessionId
    if (rt.readSessionHeader !== undefined && (ctx.get?.('sessionPersistence') !== undefined || ctx.get?.('sessionQuery') !== undefined)) {
      const header = await rt.readSessionHeader(sessionId)
      if (header?.id !== sessionId || header?.cwd === undefined) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      if (header.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
    } else {
      await rt.resolveAgent(sessionId)
    }
    const owned = rt.selfOf(sessionId) !== undefined || rt.botOf(sessionId) !== undefined
      || rt.roomOf(sessionId) !== undefined || agentOf(sessionId) !== undefined
    if (owned) throw new Error('Session already belongs to the team')
    agent.sessions.push(sessionId)
    await rt.save()
    return sessionId
  }

  async function adoptImportedSessions(sessions, workspaceId) {
    writeCheck()
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
    const added = [...new Set(sessions)].filter(id => typeof id === 'string' && !archived.has(id)
      && ctx.workspaceRegistry.resolveBySession(id)?.id === workspaceId
      && !agentOf(id) && !rt.selfOf(id) && !rt.botOf(id) && !rt.roomOf(id))
    if (added.length === 0) return []
    const existing = Object.values(state.agents)[0]
    const agent = existing ?? { id: randomUUID(), name: MOMO_AGENT_NAME, sessions: [], createdAt: Date.now() }
    if (!existing) state.agents[agent.id] = agent
    agent.sessions.push(...added)
    try {
      await rt.save({ required: true })
      return added
    } catch (error) {
      const failed = new Set(added)
      agent.sessions = agent.sessions.filter(id => !failed.has(id))
      if (!existing && agent.sessions.length === 0) delete state.agents[agent.id]
      rt.indexAgents()
      throw error
    }
  }

  async function addAgent(agentPreset, workspaceId) {
    writeCheck()
    if (Object.keys(state.agents).length > 0) throw new Error(`The team already has a ${MOMO_AGENT_NAME}`)
    const agent = { id: randomUUID(), name: MOMO_AGENT_NAME, sessions: [], createdAt: Date.now() }
    state.agents[agent.id] = agent
    try {
      await createAgentSession(agent.id, workspaceId, agentPreset)
    } catch (error) {
      // The first Session may already be created and saved: archive it and
      // persist the rollback, or the Agent returns on restart with its team
      // tools never denied.
      const createdSessions = [...agent.sessions]
      delete state.agents[agent.id]
      for (const sessionId of createdSessions) await ctx.workspaceRegistry.archiveSession(sessionId).catch(() => {})
      await rt.save().catch(() => {})
      throw error
    }
    return agent
  }

  // A Session another plugin deleted outright is already gone: archiving it either
  // wrote it before (resolving without a write) or cannot find it at all. Only that
  // definite miss for this exact Session may drop the reference; an active Session, a
  // storage fault, or a miss naming another Session stays a failure, so the reference
  // and its tool restriction stay retryable.
  const alreadyGone = (error, sessionId) => error?.name === 'WorkspaceUnknownSessionError'
    && error?.sessionId === sessionId

  const conversationSessions = sessionId => [...executionOwners]
    .filter(([id, owner]) => owner === sessionId && id !== sessionId).map(([id]) => id).concat(sessionId)

  async function archiveConversation(sessionId) {
    const ids = conversationSessions(sessionId)
    for (const id of ids) {
      try {
        await ctx.workspaceRegistry.archiveSession(id)
      } catch (error) {
        if (!alreadyGone(error, id)) throw error
      }
    }
    return ids
  }

  async function archiveAgentSession(agentId, sessionId) {
    return lockConversation(sessionId, async () => {
      writeCheck()
      const agent = record(agentId)
      if (!agent.sessions.includes(sessionId)) throw new Error(`Session does not belong to ${MOMO_AGENT_NAME}`)
      const ids = await archiveConversation(sessionId)
      agent.sessions = agent.sessions.filter(id => id !== sessionId)
      rememberRetired(agent, sessionId)
      await rt.save()
      for (const id of ids) rt.releaseSession?.(id, { reason: 'agent-archived' })
    })
  }

  let reconcileTail = Promise.resolve()
  const pendingDeletions = new Set()
  function reconcileAgentDeletions(sessionIds) {
    for (const id of sessionIds) {
      if (typeof id === 'string' && id !== '') pendingDeletions.add(id)
    }
    const result = reconcileTail.then(async () => {
      if (pendingDeletions.size === 0) return
      await rt.load()
      const confirmed = new Set(pendingDeletions)
      const collect = () => Object.values(state.agents).flatMap(agent => {
        const changes = deletedSessionChanges(agent, confirmed)
        return Object.keys(changes).length === 0 ? [] : [[agent, changes]]
      })
      if (collect().length > 0) {
        writeCheck()
        await rt.save({
          required: true,
          stage() {
            const changes = collect()
            const restore = changes.map(([agent, fields]) =>
              [agent, Object.fromEntries(Object.keys(fields).map(key => [key, agent[key]]))])
            for (const [agent, fields] of changes) Object.assign(agent, fields)
            return () => { for (const [agent, fields] of restore) Object.assign(agent, fields) }
          },
          commit() {
            for (const [agent, fields] of collect()) Object.assign(agent, fields)
          },
        })
      }
      for (const id of confirmed) pendingDeletions.delete(id)
    })
    reconcileTail = result.catch(() => {})
    return result
  }

  ctx.on('workspace/session-deleted', ({ sessionIds } = {}) => {
    if (Array.isArray(sessionIds)) return reconcileAgentDeletions(sessionIds)
  })

  function deletionTarget(agent, sessionId) {
    const roots = [...(agent.sessions ?? []), ...(agent.retiredSessions ?? [])]
    if (roots.includes(sessionId)) return sessionId
    const side = (agent.sideSessions ?? []).find(item => item.id === sessionId && item.origin === 'side')
    if (side && agentOf(sessionId) === agent && roots.includes(side.rootSessionId ?? side.parentSessionId)) {
      return side.rootSessionId ?? side.parentSessionId
    }
    throw new Error(`Session does not belong to ${MOMO_AGENT_NAME}`)
  }

  async function deleteAgentSession(agentId, sessionId) {
    writeCheck()
    const registry = ctx.workspaceRegistry
    if (!canDeleteSessions(ctx)) throw new Error('Permanent session deletion is unavailable on this host')
    const root = deletionTarget(record(agentId), sessionId)
    return lockConversation(root, async () => {
      writeCheck()
      if (deletionTarget(record(agentId), sessionId) !== root) throw new Error('Conversation ownership changed')
      const executions = sessionId === root ? conversationSessions(root).slice(0, -1).reverse() : []
      const targets = [...executions, sessionId]
      if (targets.some(id => rt.selfOf?.(id) !== undefined || rt.roomOf?.(id) !== undefined)) {
        throw new Error('Only MoMo Agent conversations can be deleted here')
      }
      const deletedSessionIds = new Set()
      try {
        for (const id of targets) {
          try {
            for (const removed of await registry.deleteSession(id)) deletedSessionIds.add(removed)
          } catch (error) {
            if (!alreadyGone(error, id)) throw error
            deletedSessionIds.add(id)
          }
        }
      } finally {
        await reconcileAgentDeletions(deletedSessionIds)
      }
      return { deletedSessionIds: [...deletedSessionIds] }
    })
  }

  // A permanent delete by another plugin leaves a reference whose Session can never
  // be opened or archived again. The session manager reports a completed physical
  // delete on its own event (not a dsh teardown signal: a plain close or unload is
  // not a deletion), and this window drops the reference so the sidebar loses it
  // too. Without such a plugin the listener never runs; an older dangling reference
  // is still cleared by the archive action above.
  ctx.on('session-manager/session-deleted', async ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    await rt.load()
    const agent = Object.values(state.agents).find(item => item.sessions?.includes(sessionId))
    if (agent === undefined) return
    writeCheck()
    const position = agent.sessions.indexOf(sessionId)
    const retiredBefore = agent.retiredSessions?.includes(sessionId)
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
    rememberRetired(agent, sessionId)
    try {
      // The deletion already happened elsewhere, so the reference must not come
      // back after a restart: this write has to land.
      await rt.save({ required: true })
    } catch (error) {
      // The write did not land: keep the reference so the archive action or a
      // later attempt can still clear it, rather than forgetting it in this window.
      // The failed save had already re-indexed the state without this Session, so
      // rebuild the Agent index after putting the reference back: until the next
      // save or adopt, rt.agentOf must still see an owned Agent Session, or every
      // window treats it as a Session no Agent owns.
      if (state.agents[agent.id] === agent && !agent.sessions.includes(sessionId)) {
        agent.sessions.splice(Math.min(position, agent.sessions.length), 0, sessionId)
        if (!retiredBefore) agent.retiredSessions = agent.retiredSessions.filter(id => id !== sessionId)
      }
      rt.indexAgents()
      throw error
    }
  })

  async function agentForkTitle(agent, sessionId) {
    const metadata = await rt.readClassicSessionMetadata()
    const ids = new Set([sessionId, ...agent.sessions, ...(agent.retiredSessions ?? [])])
    const titles = new Map([...ids].map(id => [id, metadata.get(id)?.title?.trim() || '']))
    const query = serviceOf(ctx, 'sessionQuery')
    if (typeof query?.readTitleSnapshots === 'function') {
      // The standard list can omit cold titles when the projection cache is absent.
      const needsTitle = [...ids].filter(id => id === sessionId || (!titles.get(id) && metadata.get(id)?.blank !== true))
      const snapshots = await query.readTitleSnapshots(needsTitle, AbortSignal.timeout(15_000))
      for (const snapshot of snapshots) {
        if (snapshot.status === 'fulfilled') titles.set(snapshot.sessionId, snapshot.value.title?.title || '')
      }
    }
    const sourceTitle = titles.get(sessionId) || 'New session'
    titles.delete(sessionId)
    return nextForkTitle(sourceTitle, [...titles.values()].filter(Boolean))
  }

  function writeSessionTitle(sessionId, title, { flush = false } = {}) {
    return (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
      const agent_ = await rt.resolveAgent(sessionId)
      const accepted = await ctx.sessionTitle.rename(agent_.session, title)
      if (flush && await serviceOf(ctx, 'sessions')?.flush?.(agent_.session) === false) {
        throw new Error('Failed to save the forked session title')
      }
      return accepted
    })
  }

  async function renameAgentSession(agentId, sessionId, title) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error(`Session does not belong to ${MOMO_AGENT_NAME}`)
    const clean = String(title ?? '').trim()
    if (clean === '') throw new Error('A session needs a title')
    await writeSessionTitle(sessionId, clean.slice(0, AGENT_SESSION_TITLE_MAX))
  }

  function activeRootSession(sessionId) {
    const agent = agentOf(sessionId)
    if (agent === undefined || !agent.sessions.includes(sessionId)) throw new Error(`Session does not belong to ${MOMO_AGENT_NAME}`)
    if (ctx.workspaceRegistry?.archivedSessionIds?.includes(sessionId)) throw new Error('Restore the archived session before changing it')
  }

  async function setAgentSessionPinned(sessionId, pinned) {
    writeCheck()
    activeRootSession(sessionId)
    if (typeof pinned !== 'boolean') throw new Error('Session pinned state must be a boolean')
    const registry = ctx.workspaceRegistry
    const method = pinned ? 'pinSession' : 'unpinSession'
    if (typeof registry?.[method] !== 'function') throw new Error('Session pinning is not available on this host')
    await registry[method](sessionId)
    return { pinnedSessionIds: pinnedSessionIds(rt) }
  }

  async function setAgentSessionUnread(sessionId, unread, { throughTurn, preserveManual } = {}, signal) {
    writeCheck()
    activeRootSession(sessionId)
    if (typeof unread !== 'boolean') throw new Error('Session unread state must be a boolean')
    if (throughTurn !== undefined && (!Number.isSafeInteger(throughTurn) || throughTurn < 0)) throw new Error('Read turn must be a nonnegative integer')
    if (preserveManual !== undefined && typeof preserveManual !== 'boolean') throw new Error('Preserving a manual unread mark must be a boolean')
    const service = sessionReadingService(ctx)
    if (service === undefined) throw new Error('Session reading state is not available on this host')
    const executionId = rt.activeAgentExecution(sessionId)
    let action = { type: 'unread' }
    if (!unread) {
      if (throughTurn === undefined) {
        const records = await sessionReadingBaseline(service, signal)
        throughTurn = records.find(item => item.sessionId === executionId)?.completedTurn ?? 0
        writeCheck()
        activeRootSession(sessionId)
        if (rt.activeAgentExecution(sessionId) !== executionId) throw new Error('The active conversation version changed')
      }
      action = { type: preserveManual === true ? 'acknowledge' : 'read', throughTurn }
    }
    signal?.throwIfAborted()
    await service.mark(executionId, action)
    return agentSessionReadingState(rt, await sessionReadingBaseline(service, signal))
  }

  async function removeAgent(agentId) {
    writeCheck()
    const agent = record(agentId)
    const sessions = [...agent.sessions, ...(agent.sideSessions ?? []).map(item => item.id)]
    const kept = []
    const executions = []
    let failure
    for (const sessionId of sessions) {
      try {
        executions.push(...await lockConversation(sessionId, () => archiveConversation(sessionId)))
      } catch (error) {
        // A Session deleted outside dsh is already gone; it must not keep the
        // whole Agent alive forever.
        if (alreadyGone(error, sessionId)) {
          rememberRetired(agent, sessionId)
          continue
        }
        failure ??= error
        kept.push(sessionId)
      }
      if (!kept.includes(sessionId)) rememberRetired(agent, sessionId)
    }
    // What could not be archived stays with the Agent, so it keeps its tool
    // restriction and the removal can be retried from the same place.
    const archivedIds = [...new Set([...sessions.filter(id => !kept.includes(id)), ...executions])]
    if (kept.length > 0) {
      agent.sessions = kept.filter(id => agent.sessions.includes(id))
      agent.retiredSideSessions = [...(agent.retiredSideSessions ?? []), ...(agent.sideSessions ?? []).filter(item => !kept.includes(item.id))]
      agent.sideSessions = (agent.sideSessions ?? []).filter(item => kept.includes(item.id))
      await rt.save()
      for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
      throw failure
    }
    delete state.agents[agentId]
    await rt.save()
    for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-removed' })
  }

  const canDeleteAgentSessions = () => canDeleteSessions(ctx)
  Object.assign(rt, { agentOf, agentExecutionOwner: id => executionOwners.get(id), agentScheduleOwnerOf, agentById, addAgent, createAgentSession, adoptAgentSession, archiveAgentSession, canDeleteAgentSessions, deleteAgentSession, renameAgentSession, setAgentSessionPinned, setAgentSessionUnread, forkAgentSession, removeAgent })
  const lockConversation = installAgentMessageEdits(rt, { agentOf, agentScheduleOwnerOf, agentById, writeCheck })
  installAgentSideSessions(rt, { record, writeCheck, agentOf, lockConversation })
  installChatImport(rt, adoptImportedSessions)
}
