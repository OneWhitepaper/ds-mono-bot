import { problem } from './workflows.js'

const PLUGIN_ID = 'momo-comfyui-local'
const IMAGE_EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }
const MAX_ATTACHMENT = 8 * 1024 * 1024
const asList = map => Object.values(map ?? {}).filter(item => typeof item?.id === 'string')
const subject = item => ({ id: item.id, name: item.name ?? item.title ?? item.id })
const isArchived = (rt, id) => {
  const archived = rt.ctx?.workspaceRegistry?.archivedSessionIds
  return archived?.has?.(id) || archived?.includes?.(id)
}
const workspaces = rt => rt.ctx?.workspaceRegistry?.list?.() ?? []

export function createSessionAdapter(getRuntime, readOnly) {
  const rtOf = () => {
    const rt = getRuntime()
    if (!rt) throw problem('The ComfyUI conversation tools are not mounted yet.', 503)
    return rt
  }

  function ownerOf(rt, sessionId, agent) {
    if (!sessionId || rt.taskOwners?.has(sessionId) || isArchived(rt, sessionId)
      || ['side', 'subagent'].includes(agent?.session?.header?.origin)) return null
    const group = rt.groupOwners?.get(sessionId)
    if (group) {
      const { botId, roomId } = group
      const room = rt.state?.rooms?.[roomId]
      if (room?.members?.includes(botId) && room.sessions?.[botId] === sessionId && rt.state?.bots?.[botId]) return { sessionId, botId, roomId }
      return null
    }
    const botId = rt.chatOwners?.get(sessionId)
    if (botId && rt.state?.bots?.[botId]) return { sessionId, botId }
    if (rt.pastOwners?.has(sessionId)) return null
    const visibleId = rt.agentExecutionOwner?.(sessionId) ?? sessionId
    if (isArchived(rt, visibleId) || ((rt.activeAgentExecution?.(visibleId) ?? visibleId) !== sessionId
      && !rt.isPendingAgentEditExecution?.(sessionId))) return null
    const owner = rt.agentOf?.(sessionId)
    if (!owner?.sessions?.includes(visibleId)) return null
    const registered = workspaces(rt).filter(workspace => workspace.sessionIds?.includes(visibleId))
    if (registered.length === 1) return {
      sessionId, agentId: owner.id, projectId: registered[0].id,
      ...(visibleId !== sessionId ? { visibleSessionId: visibleId } : {}),
    }
    return null
  }

  function authorized(source) {
    try {
      const rt = rtOf()
      if (rt.readOnly?.() !== undefined) return false
      const owner = ownerOf(rt, source.sessionId)
      return Boolean(owner && owner.botId === source.botId && owner.roomId === source.roomId && owner.projectId === source.projectId && owner.agentId === source.agentId
        && !(source.botId && rt.state?.plugins?.offFor?.[PLUGIN_ID]?.includes(source.botId)))
    } catch { return false }
  }

  async function assertWritable() {
    const reason = await readOnly()
    if (reason !== undefined) throw problem('This MoMo workspace is currently read-only.', 403)
  }

  async function subjects() {
    const rt = getRuntime()
    if (!rt) return { projects: [], bots: [], rooms: [] }
    await rt.load?.()
    const agentSessions = new Set(asList(rt.state.agents).flatMap(agent => agent.sessions ?? []))
    const projects = workspaces(rt).filter(workspace => workspace.sessionIds?.some(id => agentSessions.has(id) && !isArchived(rt, id)))
    const duplicates = new Set(projects.filter((project, index) => projects.findIndex(other => other.title === project.title) !== index).map(project => project.title))
    return {
      projects: projects.map(project => duplicates.has(project.title) ? { id: project.id, name: project.path } : subject(project)),
      bots: asList(rt.state.bots).map(subject),
      rooms: asList(rt.state.rooms).map(room => ({ ...subject(room), members: room.members })),
    }
  }

  function handoffAuthorized(source) {
    if (!source.roomId) return authorized(source)
    const rt = rtOf()
    const room = rt.state?.rooms?.[source.roomId]
    const bot = rt.state?.bots?.[source.botId]
    return Boolean(rt.readOnly?.() === undefined && bot && !rt.localAgentOf?.(bot)
      && room?.members?.includes(source.botId) && !rt.deletingRooms?.has(room.id)
      && !isArchived(rt, room.sessionId ?? room.id)
      && !rt.state?.plugins?.offFor?.[PLUGIN_ID]?.includes(source.botId))
  }

  async function handoffDestinations() {
    const rt = rtOf()
    await rt.load?.()
    const destinations = []
    for (const project of workspaces(rt)) {
      for (const id of project.sessionIds ?? []) {
        const sessionId = rt.activeAgentExecution?.(id) ?? id
        const source = ownerOf(rt, sessionId)
        if (source?.projectId === project.id && authorized(source)) {
          const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
          const title = agent?.session?.header?.title?.trim()
          destinations.push({ source, id, sessionId, kind: 'agent', label: title || project.title,
            description: project.title })
        }
      }
    }
    for (const [id, botId] of rt.chatOwners ?? []) {
      const bot = rt.state?.bots?.[botId]
      if (!bot || rt.localAgentOf?.(bot)) continue
      const source = ownerOf(rt, id)
      if (source?.botId !== botId || source.roomId || !authorized(source)) continue
      const conversation = bot.conversations?.find(item => item.sessionId === id)
      destinations.push({ source, id: conversation?.id ?? botId, sessionId: id, kind: 'bot', label: conversation?.title || bot.name,
        ...(conversation?.title ? { description: bot.name } : {}) })
    }
    for (const room of asList(rt.state?.rooms)) {
      for (const botId of room.members ?? []) {
        const source = { roomId: room.id, botId }
        if (!handoffAuthorized(source)) continue
        const bot = rt.state.bots[botId]
        destinations.push({
          source,
          id: JSON.stringify([room.id, botId]),
          sessionId: room.sessionId ?? room.id,
          kind: 'room',
          label: room.name ?? room.id,
          description: bot.name,
        })
      }
    }
    return destinations
  }

  function fromExecution(exec) {
    const agent = exec?.agent
    if (!agent || exec.environment !== undefined) return null
    const rt = rtOf()
    const owner = ownerOf(rt, agent.session?.id, agent)
    if (!owner) return null
    const turn = rt.live?.get(owner.sessionId)?.turn ?? rt.ctx?.get?.('agents')?.turnBoundaryOf?.(agent.session)?.lastTurn
    const callSeq = rt.callSeq?.(owner.sessionId, exec.callId)
    return { ...owner, ...(Number.isSafeInteger(turn) ? { turn } : {}), ...(Number.isSafeInteger(callSeq) ? { seq: callSeq } : {}) }
  }

  async function rootsFor(source) {
    if (!authorized(source)) throw problem('This conversation no longer has access to the task.', 403)
    const rt = rtOf()
    return rt.resolveWorkspaceRoots(source.sessionId, { allowMissingPrimary: true, botId: source.botId ?? '' })
  }

  function assertCanRun({ agent }) {
    const ctx = rtOf().ctx
    const plan = ctx.get?.('agentPresets')?.serviceFor?.(agent, 'planMode') ?? agent?.ctx?.get?.('planMode')
    const state = plan?.get(agent)
    if (state?.active || state?.pending) throw problem('Leave plan mode before running a ComfyUI workflow.', 403)
  }

  async function currentMessage(exec, source, end) {
    const session = exec.agent.session
    if (!Number.isSafeInteger(end)) return null
    const recent = await session.readEvents(Math.max(0, end - 1024), end)
    const turn = recent.findLastIndex(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (recent[turn]?.type !== 'turn/start') return null
    return recent.slice(turn + 1).findLast(event => {
      const origin = event.data?.source
      return event.type === 'user/message' && (origin?.kind === 'user'
        || source.roomId && origin?.kind === 'bot' && origin?.role === 'room' && origin?.roomId === source.roomId && origin?.userOriginated === true)
    })?.data
  }

  async function directRequest(exec, source) {
    const message = await currentMessage(exec, source, source.seq ?? exec.agent.session.seq)
    const origin = message?.source
    return origin?.kind === 'user' && origin.principal === undefined && origin.handoff !== true && !origin.rpcId?.startsWith('phone:')
  }

  async function attachmentFrom(exec, index, end) {
    if (!Number.isSafeInteger(index) || index < 1 || index > 8) throw problem('Choose an image attachment number from 1 through 8.')
    const source = fromExecution(exec)
    if (!source || !authorized(source)) throw problem('This conversation no longer has access to the task.', 403)
    if (!Number.isSafeInteger(end)) throw problem('The current message’s image attachments are unavailable.')
    const message = await currentMessage(exec, source, end)
    const refs = (message?.content ?? []).filter(block => block?.type === 'image' && block.attachment).map(block => block.attachment)
    const ref = refs[index - 1]
    const extension = ref && IMAGE_EXTENSIONS[ref.mediaType]
    if (!extension || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > MAX_ATTACHMENT) {
      throw problem('Attach a PNG, JPEG or WebP image up to 8 MiB to the current message.')
    }
    const stored = await rtOf().ctx.get('attachments')?.readImage(ref, AbortSignal.timeout(8000))
    if (stored?.data?.byteLength !== ref.bytes) throw problem('MoMo could not read the image attachment. Attach it again.')
    return { name: 'attachment-' + index + extension, bytes: Buffer.from(stored.data) }
  }

  async function deliver(job) {
    const { source } = job
    if (!authorized(source)) throw problem('This conversation no longer has access to the task.', 403)
    const rt = rtOf()
    const agent = rt.ctx.get?.('agents')?.get?.(source.sessionId) ?? await rt.resolveAgent?.(source.sessionId)
    const session = agent?.session
    if (!session || session.id !== source.sessionId || typeof session.readEvents !== 'function') throw problem('The original conversation is unavailable.', 409)
    const callId = 'momo-comfyui-' + job.id
    const files = job.outputs.map(item => ({ path: item.path, description: job.name }))
    let event = (await session.readEvents()).find(entry => entry.type === 'deliverables/presented' && entry.data?.callId === callId)
    if (!authorized(source)) throw problem('This conversation no longer has access to the task.', 403)
    if (!event) {
      const delivery = { turn: source.turn ?? 1, callId, files }
      event = source.roomId
        ? rt.appendGroupDelivery(session, delivery)
        : session.append('deliverables/presented', delivery)
    }
    await rt.ctx.sessions?.flush?.(session)
    if (!source.roomId) return
    const room = rt.state.rooms[source.roomId]
    const bot = rt.state.bots[source.botId]
    const book = 'group-' + source.roomId
    const findPost = () => rt.ledger.records(book).find(line => Number.isSafeInteger(line.seq)
      && line.presented?.some(item => item.sessionId === session.id && item.seq === event.seq))
    await rt.ledger.written?.(book)
    let line = findPost()
    if (!line) {
      if (!authorized(source)) throw problem('This conversation no longer has access to the task.', 403)
      const presented = files.map((file, index) => ({ ...file, sessionId: session.id, seq: event.seq, index }))
      await rt.postToRoom(room, bot, `ComfyUI finished “${job.name}”.`, { progress: true, quiet: true, presented })
        .catch(error => { if (!error?.delivered) throw error })
      await rt.ledger.written?.(book)
      line = findPost()
    }
    if (!line) throw problem('The group has not saved the result yet.', 409)
    return { messageId: 'line:' + line.seq, viewSessionId: room.id }
  }

  return {
    assertWritable, assertCanRun, authorized, fromExecution, rootsFor, subjects, handoffAuthorized, handoffDestinations, deliver, attachmentFrom,
    directRequest, redactSecrets: value => rtOf().redactSecrets?.(value) ?? value,
    conversationSource: agent => {
      try { return ownerOf(rtOf(), agent?.session?.id, agent) } catch { return null }
    },
  }
}
