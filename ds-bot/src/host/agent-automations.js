import { workspaceMainDirectory } from './services.js'

const error = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })
const invalid = message => error('invalid', message)
const refused = message => error('refused', message)
const missing = () => error('not-found', 'This automation or delivery is unavailable.')
const stale = () => error('stale', 'This task changed. Open it again before saving.')
const reads = new Set(['list', 'history'])
const timingKinds = new Set(['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule'])
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const knownId = value => typeof value === 'string' && value.length > 0 && value.length <= 200
const when = (timing) => {
  if (!isRecord(timing) || !timingKinds.has(timing.kind)) throw invalid('Choose a schedule.')
  return timing
}

function text(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(label)
  return value.trim()
}

function version(body) {
  if (body.expectedUpdatedAt === null) return null
  if (typeof body.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(body.expectedUpdatedAt))) {
    throw invalid('Reload the task before changing it.')
  }
  return body.expectedUpdatedAt
}

function serviceResult(result) {
  switch (result?.code) {
    case 'schedule_conflict': throw stale()
    case 'schedule_not_found': throw missing()
    case 'delivery_cursor_not_found': throw error('stale', 'This delivery history changed. Open it again to continue.')
    default: return result
  }
}

export function installAgentAutomations(rt, desktop = process.env.DS_BOT_APP === '1') {
  const { ctx } = rt
  const ownerOf = sessionId => knownId(sessionId) ? rt.agentOf?.(sessionId) : undefined
  const archive = sessionId => ctx.workspaceRegistry?.archivedSessionIds?.includes(sessionId) === true
  const teamSession = sessionId => rt.isBotSession?.(sessionId) || rt.selfOf?.(sessionId) !== undefined
    || rt.roomOwners?.has(sessionId) || rt.taskOwners?.has(sessionId) || rt.pastOwners?.has(sessionId)
  const agentSession = id => ownerOf(id) !== undefined && !teamSession(id) && !archive(id)
  const actorFor = (owner, preferred) => [preferred, ...(owner?.sessions ?? [])].find(id => agentSession(id) && ownerOf(id).id === owner?.id)
  const defaultOwner = () => Object.values(rt.state?.agents ?? {}).find(owner => owner.sessions?.some(agentSession))
  const registry = ctx.workspaceRegistry
  const workspaceEntries = () => (registry?.list?.() ?? []).map(workspace => ({
    id: workspace.id,
    title: workspace.title,
    path: workspaceMainDirectory(registry, workspace),
  }))
  const reservations = () => Array.isArray(rt.state?.agentAutomationReservations) ? rt.state.agentAutomationReservations : []

  async function saveReservation(task, owner) {
    const current = reservations()
    const next = current.filter(item => item?.taskId !== task.id)
    if (task.target?.kind === 'new_once' && knownId(task.target.sessionId)) {
      next.push({ taskId: task.id, sessionId: task.target.sessionId, agentId: owner.id })
    }
    if (next.length === current.length && task.target?.kind !== 'new_once') return
    if (next.length === 0) delete rt.state.agentAutomationReservations
    else rt.state.agentAutomationReservations = next
    await rt.save?.({ required: true })
  }

  // New targets retain their first actor after activation. A task redirected to an
  // ordinary unrelated Session no longer belongs here just because an Agent edited it.
  function ownership(task) {
    if (!task || task.code || task.target === undefined) return undefined
    const { target, involvedSessionIds, lastDelivery } = task
    if (target.kind === 'session') {
      if (agentSession(target.sessionId)) return ownerOf(target.sessionId)
      if (teamSession(target.sessionId)) return undefined
      const previous = rt.agentScheduleOwnerOf?.(target.sessionId)
      if (previous !== undefined) return previous
      if (target.sessionId !== lastDelivery?.targetSessionId) return undefined
      // Harness keeps the reserved id but no longer reports `new_once` after
      // delivery. Remember the reservation when a desktop edit adds one later.
      const reservation = reservations().find(item => item?.taskId === task.id && item.sessionId === target.sessionId)
      if (reservation) return rt.agentById?.(reservation.agentId) ?? rt.state?.agents?.[reservation.agentId]
      if (involvedSessionIds?.at(1) !== target.sessionId) return undefined
    } else if (target.kind !== 'new' && target.kind !== 'new_once') {
      return undefined
    }
    const creator = involvedSessionIds?.[0]
    if (teamSession(creator)) return undefined
    return rt.agentScheduleOwnerOf?.(creator) ?? ownerOf(creator)
  }

  function deliveryFor(record, owner) {
    if (!knownId(record?.targetSessionId) || teamSession(record.targetSessionId)) return null
    const other = ownerOf(record.targetSessionId)
    if (other !== undefined && other.id !== owner.id) return null
    const { targetSessionId, messageId, scheduledAt, deliveredAt, prompt } = record
    return { targetSessionId, messageId, scheduledAt, deliveredAt, ...(prompt !== undefined ? { prompt } : {}),
      canOpen: !archive(targetSessionId), needsAdoption: other === undefined }
  }

  function taskFor(task, owner) {
    const { involvedSessionIds: _, target, lastDelivery, ...rest } = task
    const receipt = deliveryFor(lastDelivery, owner)
    const matches = target.create?.cwd === undefined ? [] : workspaceEntries().filter(item => item.path === target.create.cwd)
    const workspaceId = target.create?.workspaceId ?? (matches.length === 1 ? matches[0].id : undefined)
    return {
      ...rest,
      target: target.kind === 'session' ? target : { kind: target.kind, workspaceId },
      lastDelivery: receipt,
      actorSessionId: actorFor(owner, task.involvedSessionIds?.[0]),
    }
  }

  async function knownTask(service, id) {
    if (!knownId(id)) throw missing()
    const task = await service.view({ id })
    const owner = ownership(task)
    if (owner === undefined) throw missing()
    return { task, owner }
  }

  async function targetFor(raw, owner) {
    if (!isRecord(raw)) throw invalid('Choose where the task will run.')
    if (raw.kind === 'session') {
      if (!agentSession(raw.sessionId) || ownerOf(raw.sessionId).id !== owner.id) throw refused('Choose a MoMo agent session.')
      return { kind: 'session', sessionId: raw.sessionId }
    }
    if ((raw.kind !== 'new' && raw.kind !== 'new_once') || Object.keys(raw).some(key => key !== 'kind' && key !== 'workspaceId')) {
      throw invalid('Choose where the task will run.')
    }
    const workspace = raw.workspaceId === undefined ? undefined : registry?.get(raw.workspaceId)
    const cwd = raw.workspaceId === undefined ? rt.teamFolder?.() : workspaceMainDirectory(registry, workspace)
    if (typeof cwd !== 'string' || typeof rt.cleanWorkDir !== 'function') throw refused('Choose an available workspace.')
    try {
      const resolved = await rt.cleanWorkDir(cwd)
      if (await rt.privateClash?.(resolved ?? cwd)) throw new Error('Private workspace')
      if (workspace?.defaultEnvironmentId !== undefined) {
        const environment = registry.environments.get(workspace.defaultEnvironmentId)
        for (const { path } of environment.resources) {
          const verified = await rt.cleanWorkDir(path)
          if (await rt.privateClash?.(verified ?? path)) throw new Error('Private workspace')
        }
        return { kind: raw.kind, create: { workspaceId: workspace.id } }
      }
      return { kind: raw.kind, create: { cwd: resolved ?? cwd } }
    } catch {
      throw refused('Choose an available workspace.')
    }
  }

  async function findDelivery(service, id, messageId) {
    for (let before; ;) {
      const page = serviceResult(await service.history({ id, limit: 100, before }))
      const match = page.records.find(record => record.messageId === messageId)
      if (match !== undefined) return match
      if (!page.nextBefore || page.nextBefore === before) throw missing()
      before = page.nextBefore
    }
  }

  async function endpoint(name, body, signal, { remote = false } = {}) {
    if (!desktop || remote) throw refused('Automations are available in the MoMo desktop window.')
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined && !reads.has(name)) throw error('read-only', readOnly)
    const service = ctx.get?.('schedule')
    const available = ['catalog', 'view', 'history', 'create', 'edit', 'run'].every(method => typeof service?.[method] === 'function')
    if (name === 'list') {
      const workspaces = workspaceEntries().filter(item => knownId(item.id) && typeof item.path === 'string')
        .map(item => ({ id: item.id, title: item.title || item.path }))
      if (!available) return { available: false, tasks: [], workspaces: [] }
      const tasks = []
      for (const task of await service.catalog()) {
        const owner = ownership(task)
        if (owner !== undefined) tasks.push(taskFor(task, owner))
      }
      return { available: true, tasks, workspaces, canCreate: defaultOwner() !== undefined }
    }
    if (!available) throw refused('Automation tasks are off in DSH')
    if (!isRecord(body)) throw invalid('Invalid automation request.')
    if (name === 'create') {
      const owner = ownerOf(body.sessionId) ?? defaultOwner()
      const actor = actorFor(owner, body.sessionId)
      if (actor === undefined) throw refused('Create a MoMo agent session first.')
      const title = text(body.title, 'Give the task a name')
      const prompt = text(body.prompt, 'Enter what the agent should do.')
      const target = await targetFor(body.target, owner)
      const created = await service.create({ title, prompt, timing: when(body.timing), target }, actor, signal)
      return taskFor(created, owner)
    }
    const { task, owner } = await knownTask(service, body.id)
    switch (name) {
      case 'history': {
        if (body.before !== undefined && !knownId(body.before)) throw invalid('Invalid delivery history cursor.')
        const page = serviceResult(await service.history({ id: task.id, limit: 30, before: body.before }))
        return { ...page, records: page.records.map(record => deliveryFor(record, owner)).filter(Boolean) }
      }
      case 'edit': {
        const expectedUpdatedAt = version(body)
        if (!isRecord(body.patch)) throw invalid('Change at least one task setting.')
        const patch = {}
        if (body.patch.title !== undefined) patch.title = text(body.patch.title, 'Give the task a name')
        if (body.patch.prompt !== undefined) patch.prompt = text(body.patch.prompt, 'Enter what the agent should do.')
        if (body.patch.timing !== undefined) patch.timing = when(body.patch.timing)
        if (body.patch.target !== undefined) patch.target = await targetFor(body.patch.target, owner)
        if (body.patch.active !== undefined) {
          if (typeof body.patch.active !== 'boolean') throw invalid('Choose whether the task is active.')
          patch.active = body.patch.active
        }
        if (Object.keys(patch).length === 0) throw invalid('Change at least one task setting.')
        const result = serviceResult(await service.edit({ id: task.id, action: 'update', patch, expectedUpdatedAt }, actorFor(owner, body.sessionId), signal))
        if (patch.target !== undefined) await saveReservation(result, owner)
        return taskFor(result, owner)
      }
      case 'delete': {
        const result = serviceResult(await service.edit({ id: task.id, action: 'delete', expectedUpdatedAt: version(body) }, actorFor(owner, body.sessionId), signal))
        await saveReservation(result, owner)
        return result
      }
      case 'run': {
        const result = serviceResult(await service.run({ id: task.id }, signal))
        return { status: result.code === 'schedule_execution_pending' ? 'pending' : 'delivered' }
      }
      case 'open': {
        if (!knownId(body.messageId) || !knownId(body.sessionId)) throw missing()
        const receipt = deliveryFor(await findDelivery(service, task.id, body.messageId), owner)
        if (!receipt?.canOpen || receipt.targetSessionId !== body.sessionId) throw missing()
        if (receipt.needsAdoption) await rt.adoptAgentSession(owner.id, body.sessionId)
        return { sessionId: body.sessionId }
      }
      default: throw invalid('Unknown automation action.')
    }
  }

  if (desktop) ctx.on?.('schedule/changed', () => { rt.publishLocalFeed?.('agent-automations', {}) })
  return { endpoint }
}
