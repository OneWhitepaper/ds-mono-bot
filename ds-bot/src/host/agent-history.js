import { serviceOf } from './services.js'

export function agentHistoryIds(rt, agent) {
  const archived = new Set(rt.ctx.workspaceRegistry?.archivedSessionIds ?? [])
  return [...new Set([...(agent.sessions ?? []), ...(agent.retiredSessions ?? []).filter(id => archived.has(id))])]
}

export function agentHistoryVersions(rt, conversationId) {
  return rt.getAgentConversationVersions?.(conversationId) ?? [{ executionId: conversationId }]
}

export async function agentHistoryTitles(rt, ids) {
  const titles = new Map()
  try {
    const metadata = await rt.readClassicSessionMetadata?.()
    for (const id of ids) {
      const title = metadata?.get(id)?.title?.trim()
      if (title) titles.set(id, title)
    }
    const missing = ids.filter(id => !titles.has(id))
    const query = serviceOf(rt.ctx, 'sessionQuery')
    if (missing.length && typeof query?.readTitleSnapshots === 'function') {
      const snapshots = await query.readTitleSnapshots(missing, AbortSignal.timeout(5000))
      for (const snapshot of snapshots) {
        const title = snapshot.status === 'fulfilled' ? snapshot.value.title?.title?.trim() : undefined
        if (title) titles.set(snapshot.sessionId, title)
      }
    }
  } catch (error) {
    rt.warn?.('ds-bot: conversation search could not read Agent titles: %s', error)
  }
  return titles
}
