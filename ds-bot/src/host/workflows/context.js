import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { SOURCE_KIND } from '../constants.js'
import { conversationAddress, currentSession, foregroundAddress } from '../threads.js'

const SESSION_ID = /^[\w-]{1,128}$/
const failure = (code, message) => Object.assign(new Error(message), { code: `workflow/${code}` })
const ineligible = () => failure('ineligible-session', 'Choose an active Bot conversation or a top-level MoMo Agent session.')
const pathApi = path => /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path) ? win32 : posix
const PASSIVE_INPUT_KINDS = new Set(['working-directory', 'runtime-context', 'time-context', 'ds-bot-time-context', 'bot-memory', 'skill-catalog', 'compact-checkpoint'])
export const passiveInput = message => PASSIVE_INPUT_KINDS.has(message?.source?.kind)
  || (message?.source?.kind === SOURCE_KIND && ['note', 'cancelled', 'stopped', 'task-handoff'].includes(message.source.role))

export function workflowDirectoryKey(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw failure('target-unavailable', 'The session working directory is unavailable.')
  const api = pathApi(path)
  if (!api.isAbsolute(path)) throw failure('target-unavailable', 'The session working directory must be absolute.')
  const normalized = api.normalize(path)
  const root = api.parse(normalized).root
  const trimmed = normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized
  return api === win32 ? trimmed.toLowerCase().replaceAll('\\', '/') : trimmed
}

// Resolves only current containers from the host roster. A Bot id or an old part
// must not redirect a request into whichever conversation happens to be current.
export function foregroundSessionOwner(rt, sessionId, { modelAgent } = {}) {
  if (rt.taskOwners?.has(sessionId) || rt.groupOwners?.has(sessionId) || rt.pastOwners?.has(sessionId)) throw ineligible()
  const agentSessionId = rt.agentExecutionOwner?.(sessionId) ?? sessionId
  const activeExecution = rt.activeAgentExecution?.(agentSessionId) ?? agentSessionId
  const isEditedModelTurn = modelAgent?.session?.id === sessionId && rt.isPendingAgentEditExecution?.(sessionId)
    && rt.ctx?.get?.('agents')?.get?.(sessionId) === modelAgent
  const owners = []
  for (const room of Object.values(rt.state?.rooms ?? {})) {
    if (room.id === sessionId || room.sessionId === sessionId || Object.values(room.sessions ?? {}).includes(sessionId)) throw ineligible()
  }
  for (const bot of Object.values(rt.state?.bots ?? {})) {
    if ((bot.tasks ?? []).some(task => task.sessionId === sessionId)) throw ineligible()
    if (currentSession(bot) === sessionId) owners.push({ kind: 'bot', botId: bot.id, ownerKey: `bot:${bot.id}`, logicalAddress: foregroundAddress(bot.id), conversationId: bot.id, private: bot.private === true, name: bot.name })
    for (const conversation of bot.conversations ?? []) {
      if (conversation.sessionId !== sessionId) continue
      if (conversation.archived) throw ineligible()
      owners.push({ kind: 'bot', botId: bot.id, ownerKey: `bot:${bot.id}`, logicalAddress: conversationAddress(bot.id, conversation.id), conversationId: conversation.id, private: bot.private === true, name: conversation.title || bot.name })
    }
  }
  for (const agent of Object.values(rt.state?.agents ?? {})) {
    if ((agent.retiredSessions ?? []).includes(agentSessionId) || (agent.sideSessions ?? []).some(side => side.id === sessionId) || (agent.retiredSideSessions ?? []).some(side => side.id === sessionId)) throw ineligible()
    if ((activeExecution === sessionId || isEditedModelTurn) && agent.sessions?.includes(agentSessionId)) {
      owners.push({ kind: 'agent', agentId: agent.id, ownerKey: `agent:${agent.id}`, logicalAddress: `agent:${agent.id}:${agentSessionId}`, private: false, name: agent.name })
    }
  }
  if (owners.length !== 1) throw ineligible()
  const archived = rt.ctx?.workspaceRegistry?.archivedSessionIds
  if ([sessionId, agentSessionId].some(id => archived?.includes?.(id) || archived?.has?.(id))) throw ineligible()
  return owners[0]
}

function writeCheck(rt, write) {
  if (!write) return
  const reason = rt.readOnly?.()
  if (reason !== undefined) throw failure('read-only', reason)
}

async function sessionInfo(rt, sessionId, signal, write) {
  let agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
  if (write) {
    if (typeof rt.resolveAgent !== 'function') throw failure('target-unavailable', 'Session execution is unavailable on this host.')
    agent = await rt.resolveAgent(sessionId)
    if (agent?.session?.id !== sessionId) throw ineligible()
  }
  const live = agent?.session ?? rt.ctx?.sessions?.get?.(sessionId)
  if (live?.header) return { agent, header: live.header, cwd: rt.sessionFolder?.(live) ?? live.header.cwd }
  const query = rt.ctx?.get?.('sessionQuery')
  if (typeof query?.observeSession !== 'function') throw failure('target-unavailable', 'Session metadata cannot be read safely on this host.')
  const observed = await query.observeSession(sessionId, { signal })
  try {
    return { agent, header: observed?.header, cwd: observed?.projections?.values?.workingDirectory ?? observed?.header?.cwd }
  } finally { observed?.[Symbol.dispose]?.() }
}

export async function resolveWorkflowContext(rt, sessionId, { signal, write = false, modelAgent } = {}) {
  signal ??= AbortSignal.timeout(15_000)
  signal?.throwIfAborted()
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw ineligible()
  await rt.load?.()
  writeCheck(rt, write)
  const ownerOf = () => foregroundSessionOwner(rt, sessionId, { modelAgent })
  const owner = ownerOf()
  const { agent, header, cwd } = await sessionInfo(rt, sessionId, signal, write)
  signal?.throwIfAborted()
  writeCheck(rt, write)
  if (JSON.stringify(ownerOf()) !== JSON.stringify(owner)) throw ineligible()
  if (!header || (header.id !== undefined && header.id !== sessionId) || ['subagent', 'side'].includes(header.origin)) throw ineligible()
  const directoryKey = workflowDirectoryKey(typeof rt.real === 'function' ? await rt.real(cwd) : cwd)
  const provider = agent?.session?.requestHeader?.()?.config?.provider ?? agent?.model?.current?.()?.provider
  const local = rt.isLocalAgentSession?.(sessionId) === true || (provider ?? '').startsWith('local-')
    || (owner.botId !== undefined && (rt.isLocalAgentRef?.(rt.botOf?.(owner.botId)?.model) === true || (rt.botOf?.(owner.botId)?.model ?? '').startsWith('local-')))
  const live = rt.live?.get(sessionId)
  const busy = agent?.status === 'running' || live?.turn !== undefined || live?.pending !== undefined || live?.carry !== undefined
    || (agent?.inbox?.nextStep?.some(message => !passiveInput(message)) ?? false) || (agent?.inbox?.nextTurn?.length ?? 0) > 0
  const scopeKey = createHash('sha256').update(JSON.stringify([owner.ownerKey, owner.logicalAddress, directoryKey, owner.private])).digest('hex')
  signal?.throwIfAborted()
  writeCheck(rt, write)
  if (JSON.stringify(ownerOf()) !== JSON.stringify(owner)) throw ineligible()
  if (agent?.session && (rt.sessionFolder?.(agent.session) ?? agent.session.header?.cwd) !== cwd) throw failure('stale-context', 'The session working directory changed during verification.')
  return { sessionId, ...owner, cwd, directoryKey, scopeKey, agent, busy, executionKind: local ? 'local_cli' : 'dsh', captureSupported: !local }
}

export async function listWorkflowTargets(rt, { signal, write = false } = {}) {
  await rt.load?.()
  writeCheck(rt, write)
  const ids = [
    ...Object.values(rt.state?.bots ?? {}).flatMap(bot => [currentSession(bot), ...(bot.conversations ?? []).filter(conversation => !conversation.archived).map(conversation => conversation.sessionId)]),
    ...Object.values(rt.state?.agents ?? {}).flatMap(agent => (agent.sessions ?? []).map(id => rt.activeAgentExecution?.(id) ?? id)),
  ]
  const targets = []
  for (const id of new Set(ids)) {
    signal?.throwIfAborted()
    try { targets.push(await resolveWorkflowContext(rt, id, { signal, write })) } catch (error) {
      if (!['workflow/ineligible-session', 'workflow/target-unavailable', 'session/not-found'].includes(error.code)) throw error
    }
  }
  return targets
}
