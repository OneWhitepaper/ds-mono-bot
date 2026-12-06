import { within } from './folders.js'
import { SOURCE_KIND } from './constants.js'
import { conversationOf, conversationOfPart, currentSession, threadOf, threadOfPart } from './threads.js'
import { splitRef, textOf } from './text.js'

const titleOf = value => String(value ?? '').trim().slice(0, 120)

const reuseExclusions = value => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 1000
    || value.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
    throw Object.assign(new Error('Conversation exclusions must be a list of up to 1000 conversation IDs'), { code: 'bot/invalid' })
  }
  return [...new Set(value)].sort()
}

export function conversationView(bot) {
  if (!bot) return []
  const view = (entry, isMain = false) => ({
    id: entry.id, botId: bot.id, title: titleOf(isMain ? bot.conversationTitle : entry.title) || (isMain ? 'Main' : 'New conversation'),
    sessionId: isMain ? currentSession(bot) : entry.sessionId,
    parts: (entry.segments ?? []).map(part => part.sessionId),
    workDir: entry.workDir ?? null, archived: isMain ? false : entry.archived === true,
    pinned: isMain ? false : entry.pinned === true, manualUnread: isMain ? bot.conversationUnread === true : entry.manualUnread === true,
    isMain, createdAt: entry.createdAt, updatedAt: entry.updatedAt ?? entry.createdAt,
  })
  return [view(bot, true), ...(bot.conversations ?? []).map(entry => view(entry))]
}

export function normalizeConversations(bot) {
  if (bot.conversations === undefined) return false
  const original = JSON.stringify(bot.conversations)
  const held = new Set([bot.id, currentSession(bot), ...(bot.segments ?? []).map(part => part?.sessionId),
    ...(bot.tasks ?? []).flatMap(task => [task?.id, task?.sessionId, ...(task?.segments ?? []).map(part => part?.sessionId)])].filter(Boolean))
  const conversationIds = new Set([bot.id])
  const result = []
  for (const entry of Array.isArray(bot.conversations) ? bot.conversations : []) {
    // The first Session becomes a task after foreground handoff; the conversation
    // still keeps that Session's ID as its stable identity.
    const movedAnchor = (bot.tasks ?? []).some(task => task?.conversationId === entry?.id
      && (task.sessionId === entry?.id || (task.segments ?? []).some(part => part?.sessionId === entry?.id)))
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.id !== 'string' || !entry.id || typeof entry.sessionId !== 'string' || !entry.sessionId
      || conversationIds.has(entry.id) || (held.has(entry.id) && !movedAnchor) || held.has(entry.sessionId)) continue
    conversationIds.add(entry.id)
    held.add(entry.sessionId)
    const segments = []
    for (const part of Array.isArray(entry.segments) ? entry.segments : []) {
      if (typeof part?.sessionId !== 'string' || !part.sessionId || held.has(part.sessionId)) continue
      held.add(part.sessionId)
      segments.push(part)
    }
    held.add(entry.id)
    result.push({ ...entry, title: titleOf(entry.title) || 'New conversation', segments,
      workDir: typeof entry.workDir === 'string' && entry.workDir ? entry.workDir : null,
      archived: entry.archived === true, pinned: entry.pinned === true, manualUnread: entry.manualUnread === true })
  }
  bot.conversations = result
  return original !== JSON.stringify(result)
}

export function install(rt) {
  const { ctx } = rt
  const operations = new Map()
  const creating = new Map()
  const conversationStatus = async ({ botId } = {}, signal) => {
    await rt.load()
    const findBot = () => {
      const bot = typeof botId === 'string' ? rt.botOf(botId) : undefined
      if (!bot || bot.id !== botId) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
      return bot
    }
    findBot()
    const readSignal = signal ?? AbortSignal.timeout(15_000)
    const metadata = new Map()
    try {
      const listed = await ctx.sessionController?.list?.({}, readSignal)
      const rows = Array.isArray(listed?.items) ? listed.items : Array.isArray(listed) ? listed : []
      for (const row of rows) {
        const id = row?.sessionId ?? row?.id
        if (typeof id === 'string' && id) metadata.set(id, row)
      }
    } catch { /* Missing metadata never proves that a conversation is empty. */ }
    const states = new Map()
    await Promise.all(conversationView(findBot()).filter(row => !row.archived && row.parts.length === 0 && row.id === row.sessionId
      && metadata.get(row.sessionId)?.blank === true && metadata.get(row.sessionId)?.running === false).map(async row => {
      try {
        states.set(row.sessionId, await ctx.sessionController?.state?.({ sessionId: row.sessionId }, readSignal))
      } catch { /* Pending input is independent of list metadata; an unreadable state is not empty. */ }
    }))
    const nonWaking = message => {
      const source = message?.source
      return source?.silent === true || source?.form === 'snapshot'
        || ['working-directory', 'runtime-context', 'time-context', 'ds-bot-time-context', 'bot-memory', 'skill-catalog', 'compact-checkpoint'].includes(source?.kind)
        || (source?.kind === SOURCE_KIND && ['note', 'cancelled', 'stopped', 'task-handoff'].includes(source.role))
    }
    const agents = ctx.get?.('agents')
    const conversations = conversationView(findBot()).filter(row => !row.archived).map(row => {
      const info = metadata.get(row.sessionId)
      const state = states.get(row.sessionId)
      const live = rt.live?.get(row.sessionId)
      const agent = agents?.get?.(row.sessionId)
      const passiveIds = new Set((agent?.inbox?.nextStep ?? []).filter(nonWaking).map(message => message.id).filter(id => typeof id === 'string' && id))
      const running = info?.running === true || state?.running === true || agent?.status === 'running'
        || live?.turn !== undefined || live?.pending !== undefined || live?.carry !== undefined
        || (rt.unreadOf?.(row.sessionId)?.length ?? 0) > 0
        || (agent?.inbox?.nextTurn?.length ?? 0) > 0 || (agent?.inbox?.nextStep?.some(message => !nonWaking(message)) ?? false)
        || (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0)
        || (Array.isArray(state?.queue) && state.queue.some(item => item?.placement !== 'context' || !passiveIds.has(item.id)))
      const stateKnown = state?.running === false && typeof state.active === 'boolean' && Array.isArray(state.pendingInput)
        && (Array.isArray(state.queue) || (state.queue === null && state.active === false))
      const blank = info?.blank === true && info.running === false && stateKnown && row.parts.length === 0 && row.id === row.sessionId && !running
      return { id: row.id, sessionId: row.sessionId, blank, running }
    })
    return { conversations }
  }
  const withBot = (botId, run) => {
    const previous = operations.get(botId) ?? Promise.resolve()
    const job = previous.catch(() => {}).then(async () => {
      await rt.load()
      const readOnly = rt.readOnly()
      if (readOnly !== undefined) throw new Error(readOnly)
      const bot = rt.botOf(botId)
      if (!bot || bot.id !== botId) throw new Error('Unknown Bot')
      return run(bot)
    })
    operations.set(botId, job)
    void job.finally(() => { if (operations.get(botId) === job) operations.delete(botId) }).catch(() => {})
    return job
  }
  const checkedFolder = async (bot, input) => {
    const dir = input == null ? undefined : await rt.cleanWorkDir(input)
    const clash = dir === undefined ? undefined : await rt.privateClash(dir, { except: bot.id })
    if (clash) throw new Error(`This folder belongs to ${clash.name}, a private Bot`)
    if (bot.private && (!dir || !bot.workDir || !within(dir, await rt.real(bot.workDir)))) {
      throw new Error('A private Bot conversation must stay inside its own folder')
    }
    return dir ?? null
  }
  const makeConversation = options => withBot(options.botId, async bot => {
    const explicitTitle = titleOf(options.title)
    const title = explicitTitle || 'New conversation'
    const source = options.fromSessionId
    const sourceConversation = source ? conversationOfPart(bot, source) : undefined
    if (source && (!threadOfPart(bot, source) || threadOfPart(bot, source)?.thread === 'task'
      || sourceConversation?.archived)) throw new Error('Branch from an active own conversation')
    const inheritedDir = sourceConversation ? sourceConversation.workDir : bot.workDir
    const workDir = await checkedFolder(bot, Object.hasOwn(options, 'workDir') ? options.workDir : inheritedDir)
    if (source && workDir !== (inheritedDir ?? null)) throw new Error('A branch keeps the source conversation working folder')
    if (!source && !explicitTitle) {
      const status = await conversationStatus({ botId: bot.id })
      const excluded = new Set(options.excludeConversationIds)
      const reusable = conversationView(bot).find(row => !excluded.has(row.id) && row.workDir === workDir && !row.archived
        && status.conversations.some(item => item.id === row.id && item.blank && !item.running))
      if (reusable) return reusable
    }
    let sessionId
    if (source) {
      const result = await ctx.sessionController.fork({ sessionId: source })
      sessionId = typeof result === 'string' ? result : result?.sessionId
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('The branch did not create a session')
    } else sessionId = await rt.createSession(title, { dir: workDir ?? undefined, bot, automaticTitle: true })
    const entry = { id: sessionId, sessionId, title, titleSource: explicitTitle ? 'user' : 'auto',
      ...(source && !explicitTitle ? { titleSeeded: true } : {}), segments: [], workDir, createdAt: Date.now(), updatedAt: Date.now() }
    try {
      if (rt.botOf(bot.id) !== bot || rt.readOnly() !== undefined) throw new Error('The Bot changed while creating the conversation')
      ;(bot.conversations ??= []).push(entry)
      rt.indexSessions()
      await rt.applyPermission(bot, sessionId)
      const ref = bot.model ?? bot.appliedModel
      const route = splitRef(ref)
      if (route) {
        const effort = rt.isMoMoProvider?.(route.provider) ? await rt.desiredEffort(bot, ref) : bot.effort
        await rt.selectSessionModel(sessionId, { ...route, ...(effort ? { reasoningEffort: effort } : {}) })
      }
      await rt.ensureCapabilities(sessionId)
      const agent = await rt.resolveAgent(sessionId)
      if (explicitTitle) await ctx.sessionTitle.rename(agent.session, title)
      await rt.save({ required: true })
      return conversationView(bot).find(conversation => conversation.id === entry.id)
    } catch (error) {
      bot.conversations = (bot.conversations ?? []).filter(conversation => conversation !== entry)
      rt.indexSessions()
      await rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
      throw error
    }
  })

  const createConversation = options => {
    const normalized = { ...options, excludeConversationIds: reuseExclusions(options.excludeConversationIds) }
    if (normalized.fromSessionId || titleOf(normalized.title)) return makeConversation(normalized)
    const key = JSON.stringify([normalized.botId, Object.hasOwn(normalized, 'workDir') ? normalized.workDir : '__inherited__', normalized.excludeConversationIds])
    const existing = creating.get(key)
    if (existing) return existing
    const job = makeConversation(normalized)
    creating.set(key, job)
    void job.finally(() => { if (creating.get(key) === job) creating.delete(key) }).catch(() => {})
    return job
  }

  const updateConversation = options => withBot(options.botId, async bot => {
    const main = options.conversationId === bot.id
    const entry = main ? bot : conversationOf(bot, options.conversationId)
    if (!entry) throw new Error('Unknown conversation')
    if (main && options.archived === true) throw new Error('The main conversation cannot be archived')
    if (Object.hasOwn(options, 'workDir')) throw new Error('Create a conversation in the new folder to change its working directory')
    const title = Object.hasOwn(options, 'title') ? titleOf(options.title) : undefined
    if (title === '') throw new Error('Give the conversation a title')
    const archiving = !main && options.archived === true && !entry.archived
    const restoring = !main && options.archived === false && entry.archived === true
    if (archiving) {
      const blocked = await rt.conversationArchiveBlocked?.(bot, entry)
      if (blocked) throw new Error(blocked)
    }
    if (archiving && (rt.live.get(entry.sessionId)?.turn !== undefined || rt.state.questions[entry.sessionId]
      || rt.state.views[entry.sessionId] || (rt.unreadOf?.(entry.sessionId) ?? []).length
      || (bot.tasks ?? []).some(task => task.conversationId === entry.id && ['running', 'waiting_work', 'waiting_approval'].includes(task.status)))) {
      throw new Error('Stop or finish this conversation work before archiving it')
    }
    const fields = main ? ['conversationTitle', 'conversationTitleSource', 'conversationUnread', 'updatedAt'] : ['title', 'titleSource', 'pinned', 'manualUnread', 'archived', 'updatedAt']
    const renameSession = title === undefined ? undefined : (await rt.resolveAgent(main ? currentSession(bot) : entry.sessionId)).session
    const previous = fields.map(key => [key, Object.hasOwn(entry, key), entry[key]])
    try {
      if (title !== undefined) {
        entry[main ? 'conversationTitle' : 'title'] = title
        entry[main ? 'conversationTitleSource' : 'titleSource'] = 'user'
      }
      for (const key of ['pinned', 'manualUnread', 'archived']) {
        if (typeof options[key] !== 'boolean') continue
        if (main && key === 'manualUnread') bot.conversationUnread = options[key]
        else if (!main) entry[key] = options[key]
      }
      entry.updatedAt = Date.now()
      rt.indexSessions()
      if (archiving) await ctx.workspaceRegistry.archiveSession(entry.sessionId)
      if (restoring) await ctx.workspaceRegistry.unarchiveSession(entry.sessionId)
      await rt.save({ required: true })
    } catch (error) {
      for (const [key, had, value] of previous) {
        if (had) entry[key] = value
        else delete entry[key]
      }
      rt.indexSessions()
      if (archiving) await ctx.workspaceRegistry.unarchiveSession(entry.sessionId).catch(() => {})
      if (restoring) await ctx.workspaceRegistry.archiveSession(entry.sessionId).catch(() => {})
      throw error
    }
    if (renameSession) await ctx.sessionTitle.rename(renameSession, title)
    return conversationView(bot).find(conversation => conversation.id === options.conversationId)
  })
  const titleTarget = sessionId => {
    const bot = rt.botOf(rt.chatOwners.get(sessionId))
    const thread = threadOf(bot, sessionId)
    if (!thread || thread.thread === 'task') return undefined
    const main = thread.thread === 'current'
    const entry = main ? bot : bot.conversations[thread.index]
    if (entry.archived) return undefined
    return { bot, entry, key: main ? 'conversationTitle' : 'title', sourceKey: main ? 'conversationTitleSource' : 'titleSource', main }
  }
  const automatic = target => target.entry[target.sourceKey] === 'auto'
    || (target.entry[target.sourceKey] !== 'user' && (!titleOf(target.entry[target.key])
      || target.entry[target.key] === (target.main ? 'Main' : 'New conversation')))
  const placeholder = target => !titleOf(target.entry[target.key])
    || target.entry[target.key] === (target.main ? 'Main' : 'New conversation')
  const legacyPin = (target, snapshot) => snapshot?.source?.kind === 'user'
    && (snapshot.title === target.bot.name || (!target.main && snapshot.title === `${target.bot.name} · New conversation`))
  const titleJobs = new Map()
  const humanInputs = new WeakMap()
  const refreshInputs = new WeakMap()
  const stopTitles = new AbortController()
  const syncConversationTitle = (session, refresh = false) => {
    if (stopTitles.signal.aborted || !ctx.sessionTitle?.get || !titleTarget(session?.id)) return Promise.resolve()
    const existing = titleJobs.get(session.id)
    if (existing) { existing.refresh ||= refresh; existing.dirty = true; return existing.promise }
    const job = { refresh, dirty: false }
    // Session append listeners cannot write the roster or append another Session event.
    const syncTitle = async () => {
      await rt.load()
      let target = titleTarget(session.id)
      if (stopTitles.signal.aborted || !target || rt.readOnly() !== undefined) return
      if (!automatic(target)) {
        await withBot(target.bot.id, async () => {
          target = titleTarget(session.id)
          if (!stopTitles.signal.aborted && target?.entry[target.sourceKey] === 'user'
            && ctx.sessionTitle.get(session)?.title !== target.entry[target.key]) {
            await ctx.sessionTitle.rename(session, target.entry[target.key])
          }
        })
        return
      }
      let snapshot = ctx.sessionTitle.get(session)
      let refreshed = false
      const input = humanInputs.get(session)
      if (job.refresh && input !== undefined && refreshInputs.get(session) !== input
        && ((legacyPin(target, snapshot) && placeholder(target)) || target.entry.titleSeeded)) {
        refreshInputs.set(session, input)
        const result = await ctx.sessionTitle.refresh(session, stopTitles.signal)
        refreshed = result !== undefined && result.source?.kind !== 'user'
      }
      await withBot(target.bot.id, async () => {
        target = titleTarget(session.id)
        snapshot = ctx.sessionTitle.get(session)
        if (stopTitles.signal.aborted || !target || !automatic(target) || !snapshot || legacyPin(target, snapshot)
          || (target.entry.titleSeeded && !refreshed)) return
        const title = titleOf(snapshot.title)
        if (!title) return
        const source = snapshot.source?.kind === 'user' ? 'user' : 'auto'
        if (target.entry[target.key] === title && target.entry[target.sourceKey] === source) return
        target.entry[target.key] = title
        target.entry[target.sourceKey] = source
        delete target.entry.titleSeeded
        await rt.save({ required: true })
      })
    }
    job.promise = Promise.resolve().then(async () => {
      try {
        do {
          job.dirty = false
          await syncTitle()
        } while (job.dirty && !stopTitles.signal.aborted)
      } catch (error) {
        if (!stopTitles.signal.aborted) rt.warn('ds-bot: conversation title sync failed: %s', error)
      } finally {
        if (titleJobs.get(session.id) === job) titleJobs.delete(session.id)
      }
    })
    titleJobs.set(session.id, job)
    return job.promise
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message' && event.data?.source?.kind === 'user'
      && textOf(event.data.content)) humanInputs.set(session, event)
    if (event.type === 'session/title') void syncConversationTitle(session)
    // Changed routes log request/header; an unchanged route still reaches turn/end.
    if (event.type === 'request/header' || event.type === 'turn/end') void syncConversationTitle(session, true)
  })
  ctx.effect(() => () => {
    stopTitles.abort()
    return Promise.allSettled([...titleJobs.values()].map(job => job.promise))
  }, 'ds-bot: conversation titles')
  Object.assign(rt, { conversationView, conversationStatus, createConversation, updateConversation, syncConversationTitle })
}
