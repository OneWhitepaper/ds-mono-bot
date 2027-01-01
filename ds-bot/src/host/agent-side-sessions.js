// Agent side conversations keep DSH's forked history and run as ordinary Sessions.
// Their separate ownership list keeps them out of the main conversation sidebar.
const SESSION_ID = /^[\w-]{1,128}$/
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function installAgentSideSessions(rt, { record, writeCheck, agentOf, lockConversation }) {
  const { ctx } = rt
  const rootOf = (agent, sessionId) => {
    const roots = new Set([...(agent.sessions ?? []), ...(agent.retiredSessions ?? [])])
    const sides = new Map([...(agent.sideSessions ?? []), ...(agent.retiredSideSessions ?? [])].filter(item => item.origin === 'side').map(item => [item.id, item]))
    const seen = new Set()
    let id = sessionId
    while (!roots.has(id)) {
      if (seen.has(id)) return undefined
      seen.add(id)
      const side = sides.get(id)
      if (side === undefined) return undefined
      id = side.parentSessionId
    }
    return id
  }
  const sourceOf = sessionId => {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw invalid('A Session id is required')
    const owner = agentOf(sessionId)
    if (owner === undefined || rt.selfOf?.(sessionId) !== undefined || rt.roomOf?.(sessionId) !== undefined) {
      throw refused('Side conversations require a MoMo Agent conversation')
    }
    const rootSessionId = rootOf(owner, sessionId)
    if (rootSessionId === undefined) throw refused('Side conversation ownership is unavailable')
    return { owner, rootSessionId }
  }
  const summaries = async signal => {
    const value = await ctx.sessionController.list({}, signal)
    return new Map((Array.isArray(value) ? value : value?.items ?? []).map(item => [item.sessionId ?? item.id, item]))
  }
  const view = (item, summary = {}) => ({
    ...item,
    sessionId: item.id,
    title: summary.projections?.title?.title ?? summary.projections?.title ?? summary.title ?? '',
    ...(summary.cwd ? { cwd: summary.cwd } : {}),
    running: summary.running === true,
  })

  async function listAgentSideSessions(sessionId, signal) {
    const { owner, rootSessionId } = sourceOf(sessionId)
    const listed = await summaries(signal)
    // A changed or deleted DSH child is never revived from MoMo's saved metadata.
    const sessions = (owner.sideSessions ?? []).filter(item => {
      const summary = listed.get(item.id)
      return agentOf(item.id) === owner && rootOf(owner, item.id) === rootSessionId
        && summary?.origin === 'side' && summary.parentSessionId === item.parentSessionId
    }).map(item => view(item, listed.get(item.id)))
    return { rootSessionId, agentId: owner.id, sessions }
  }

  async function createAgentSideSession(sessionId, signal) {
    writeCheck()
    const { owner, rootSessionId } = sourceOf(sessionId)
    const controller = ctx.sessionController
    if (typeof controller.forkSession !== 'function' && typeof controller.fork !== 'function') throw refused('Side conversations are unavailable on this host')
    const listed = await summaries(signal)
    const parent = listed.get(sessionId)
    if (parent === undefined || parent.origin === 'subagent') throw refused('The source conversation is unavailable')
    if (sessionId !== rootSessionId || parent.origin === 'side') {
      throw refused('Start a new side conversation from the main conversation')
    }
    const result = typeof controller.forkSession === 'function'
      ? await controller.forkSession(sessionId, () => ({
        cut: { kind: 'latest-started' },
        meta: { origin: 'side', parentSession: sessionId },
        // The inherited log can contain messages queued for the main conversation.
        afterPresetMount: (_ctx, child) => { child.inbox.clear() },
      }))
      : await controller.fork({ sessionId, origin: 'side' })
    const { sessionId: child } = result
    if (typeof child !== 'string' || !SESSION_ID.test(child) || child === sessionId || agentOf(child) !== undefined) {
      throw refused('The host did not create a new side conversation')
    }
    const item = { id: child, parentSessionId: sessionId, rootSessionId, origin: 'side', createdAt: Date.now() }
    try {
      writeCheck()
      if (record(owner.id) !== owner || agentOf(sessionId) !== owner) throw refused('Conversation ownership changed while opening the side conversation')
      if (!Array.isArray(owner.sideSessions)) owner.sideSessions = []
      owner.sideSessions.push(item)
      await rt.save({ required: true })
    } catch (error) {
      owner.sideSessions = (owner.sideSessions ?? []).filter(entry => entry !== item)
      rt.indexAgents?.()
      await ctx.workspaceRegistry.archiveSession(child).catch(() => {})
      throw error
    }
    const latest = await summaries(signal).catch(() => new Map())
    return { ...view(item, latest.get(child)), agentId: owner.id }
  }

  const agentSessionIds = agentId => {
    const agent = rt.agentById?.(agentId)
    return agent === undefined ? [] : [...agent.sessions, ...(agent.sideSessions ?? [])
      .filter(item => agentOf(item.id) === agent).map(item => item.id)]
  }
  Object.assign(rt, {
    createAgentSideSession: (sessionId, signal) => lockConversation(sessionId, () => createAgentSideSession(sessionId, signal)),
    listAgentSideSessions,
    agentSessionIds,
  })
}
