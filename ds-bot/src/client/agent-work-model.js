export const AGENT_WORK_STATUS = {
  idle: 'Queued', queued: 'Queued', running: 'Running', waiting: 'Waiting for teammate',
  paused: 'Paused', needs_verification: 'Needs verification', done: 'Completed', failed: 'Failed', stopped: 'Cancelled',
}

export function agentSessionOwner(roster, sessionId, agentId) {
  const id = roster?.agentOf?.[sessionId] ?? roster?.agents?.find(agent => agent.sessions?.includes(sessionId))?.id
  if (!id || (agentId !== undefined && agentId !== id)) return undefined
  const agent = roster?.agentsById?.[id] ?? roster?.agents?.find(agent => agent.id === id)
  return agent?.sessions?.includes(sessionId) ? agent : undefined
}

export function agentWorkForSession(items, sessionId) {
  if (!sessionId || !Array.isArray(items)) return []
  return items.filter(work => work?.requester?.kind === 'agent' && work.requester.sessionId === sessionId)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

export const agentWorkNeedsAttention = work => work?.canAnswer === true || work?.canResume === true
  || ['paused', 'needs_verification', 'failed'].includes(work?.status)

export function agentWorkTarget(work, sessionId) {
  if (!sessionId || work?.requester?.kind !== 'agent' || work.requester.sessionId !== sessionId || typeof work.id !== 'string') return undefined
  return { sessionId, id: work.id, revision: work.revision }
}

export const inboxSourceKey = row => row.roomId ?? row.botId
  ?? (row.agentId && row.sessionId ? `agent:${row.agentId}:${row.sessionId}` : undefined)
