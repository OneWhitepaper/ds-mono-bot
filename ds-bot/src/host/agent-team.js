import { createHash, randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { REPLY_KIND, SOURCE_KIND } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { resolveWorkflowContext } from './workflows/context.js'
import { isMissingSessionError } from './threads.js'

const TERMINAL = new Set(['done', 'failed', 'stopped'])
const INACTIVE_WORK = new Set([...TERMINAL, 'stopping', 'paused', 'needs_verification'])
const WRITES = new Set(['delegate', 'answer', 'cancel', 'resume'])
const error = (message, code = 'refused') => Object.assign(new Error(message), { code: 'bot/' + code })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
const safe = (rt, text, max = 8000) => String(rt.redactSecrets?.(String(text ?? '')) ?? text ?? '').slice(0, max)
const requesterOf = work => work?.originKind === 'agent' && work.meta?.agentRequester?.kind === 'agent' ? work.meta.agentRequester : undefined

export function createAgentTeamService(rt) {
  const inflight = new Map()
  const mutations = new Map()
  const sending = new Set()
  const workflowDispatch = new WeakSet()
  const triggers = new WeakMap()
  const staleWakes = new WeakMap()
  let disposed = false
  let reconciling
  const dbOf = write => {
    if (disposed) throw error('Team delegation is no longer available.')
    if (write && rt.readOnly?.() !== undefined) throw error(rt.readOnly(), 'read-only')
    const db = write ? rt.coordDb : (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb)
    if (!db || db.isClosed?.() || (write && db.readonly)) throw error('Team coordination is unavailable.', 'read-only')
    return db
  }
  const pendingModelAgent = sessionId => rt.isPendingAgentEditExecution?.(sessionId) === true
    ? rt.ctx.get?.('agents')?.get?.(sessionId)
    : undefined
  const activeRequester = (requester, modelAgent) => {
    const sessionId = requester?.sessionId
    const logicalId = rt.agentExecutionOwner?.(sessionId) ?? sessionId
    const executionId = rt.activeAgentExecution?.(logicalId) ?? logicalId
    const owner = rt.state.agents?.[requester?.agentId]
    const archived = rt.ctx.workspaceRegistry?.archivedSessionIds
    const agent = rt.ctx.get?.('agents')?.get?.(sessionId)
    const provider = agent?.session?.requestHeader?.()?.config?.provider ?? agent?.model?.current?.()?.provider
    return owner?.sessions?.includes(logicalId) === true
      && (executionId === sessionId || (agent !== undefined && modelAgent === agent && pendingModelAgent(sessionId) === agent))
      && !(owner.sideSessions ?? []).some(side => side.id === sessionId)
      && !(owner.retiredSessions ?? []).includes(logicalId)
      && ![sessionId, logicalId].some(id => archived?.includes?.(id) || archived?.has?.(id))
      && rt.isLocalAgentSession?.(sessionId) !== true && !(provider ?? '').startsWith('local-')
      && !['side', 'subagent'].includes(agent?.session?.header?.origin)
  }
  const activeWorkRequester = requester => activeRequester(requester, pendingModelAgent(requester?.sessionId))
  const allWorks = () => {
    try { return dbOf(false).listWorks({ limit: null }).filter(work => requesterOf(work)) } catch { return [] }
  }
  const find = id => {
    const db = dbOf(false)
    const value = String(id ?? '').replace(/^#/, '')
    const work = db.getWork(value) ?? db.getWorkByRef(value)
    return requesterOf(work) ? work : undefined
  }
  async function identity(sessionId, { write = false, signal, agent } = {}) {
    let context
    try { context = await resolveWorkflowContext(rt, sessionId, { write, signal, modelAgent: agent }) } catch (cause) {
      if (isMissingSessionError(cause) || cause.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || cause.name === 'WorkspaceUnknownSessionError') throw error('The originating Agent session no longer exists.', 'requester-unavailable')
      if (['workflow/ineligible-session', 'workflow/stale-context'].includes(cause.code)) throw error('Choose an active top-level MoMo Agent session.', 'requester-unavailable')
      throw error(cause.code === 'workflow/read-only' ? cause.message : 'The originating Agent session could not be verified.', cause.code === 'workflow/read-only' ? 'read-only' : 'unavailable')
    }
    if (context.kind !== 'agent' || !context.captureSupported || (agent && context.agent !== agent)) throw error('Choose an active top-level MoMo Agent session.', 'requester-unavailable')
    const requester = { kind: 'agent', agentId: context.agentId, sessionId: context.sessionId, displayName: context.name || 'MoMo Agent', key: 'agent:' + context.agentId + ':' + context.sessionId }
    if (!activeRequester(requester, agent)) throw error('Choose an active top-level MoMo Agent session.', 'requester-unavailable')
    return { requester, context }
  }
  const workIdentity = (requester, options) => identity(requester.sessionId, { ...options, agent: pendingModelAgent(requester.sessionId) })
  function ownWork(id, requester) {
    const work = find(id)
    const saved = requesterOf(work)
    if (!work || saved.key !== requester.key || saved.sessionId !== requester.sessionId || saved.agentId !== requester.agentId) throw error('That delegated work is not available in this session.', 'not-found')
    return work
  }
  const questionOf = work => dbOf(false).listWaits({ workId: work.workId, kind: 'ask', status: 'open', limit: 100 })
    .find(wait => wait.meta?.agentRequesterKey === requesterOf(work)?.key)
  function resultOf(work) {
    const raw = rt.readResultFile?.(work.resultRef) ?? work.resultSummary ?? work.error?.message ?? ''
    const text = safe(rt, raw, Number.MAX_SAFE_INTEGER)
    const complete = work.apiMeta?.resultLength === undefined || String(raw).length >= work.apiMeta.resultLength
    return { text, length: complete ? text.length : Math.max(text.length, work.apiMeta.resultLength), complete }
  }
  const revisionOf = work => work.mutationRevision
  function view(work, { offset = 0, limit = 8000 } = {}) {
    const requester = requesterOf(work)
    const question = questionOf(work)
    const target = rt.botOf(work.botId)
    const writable = rt.readOnly?.() === undefined && activeRequester(requester) && target !== undefined && target.private !== true
    const receipt = work.apiMeta?.agentReceipt ?? { status: 'pending' }
    const result = target && target.private !== true ? resultOf(work) : { text: '', length: 0, complete: false }
    const shown = result.text.slice(offset, offset + limit)
    return {
      id: work.workId, workRef: work.workRef, requester: { ...requester }, targetBotId: work.botId,
      anchorTurn: Number.isSafeInteger(work.meta?.requestTurn) && work.meta.requestTurn > 0 ? work.meta.requestTurn : null,
      requestCallId: typeof work.meta?.requestCallId === 'string' && work.meta.requestCallId.trim() !== '' ? work.meta.requestCallId : null,
      targetName: safe(rt, work.meta?.targetName ?? rt.botOf(work.botId)?.name ?? 'Bot', 120),
      workerSessionId: work.sessionId, taskId: work.apiMeta?.taskId ?? null, status: work.status, revision: revisionOf(work),
      goal: safe(rt, work.meta?.goal ?? work.title), pendingQuestion: question && target && target.private !== true ? safe(rt, question.meta.question) : null,
      reason: safe(rt, work.pauseReason ?? work.error?.message ?? '', 1000) || null, result: shown,
      resultOffset: offset, resultLength: result.length, resultComplete: result.complete,
      resultTruncated: offset > 0 || offset + shown.length < result.length || !result.complete,
      resultNextOffset: offset + shown.length < result.text.length ? offset + shown.length : null,
      canAnswer: writable && Boolean(question) && !TERMINAL.has(work.status),
      canCancel: writable && !TERMINAL.has(work.status),
      canResume: writable && ((!question && ['paused', 'needs_verification'].includes(work.status)) || receipt.status === 'needs_verification'),
      createdAt: work.createdAt, updatedAt: work.updatedAt,
      receiptDelivery: { status: receipt.status, ...(receipt.key ? { key: receipt.key } : {}), ...(receipt.error ? { error: safe(rt, receipt.error, 1000) } : {}) },
    }
  }
  const views = () => allWorks().map(view)
  const peers = () => Object.values(rt.state.bots ?? {}).filter(bot => bot.private !== true).map(bot => ({ id: bot.id, name: bot.name, role: bot.role ?? '', status: rt.statusOf?.(bot.id) ?? 'idle' }))
  function checkRevision(work, revision) {
    if (!Number.isSafeInteger(revision) || revision !== revisionOf(work)) throw error('That work changed. Refresh it and try again.', 'stale')
  }
  function receipt(work) {
    return 'Delegated work #' + work.workRef + ' to ' + safe(rt, work.meta.targetName, 120) + '. Its result returns to this Agent session automatically. End your turn; do not poll or repeat the request.'
  }
  function updateReceipt(workId, value) {
    const db = dbOf(true)
    if (JSON.stringify(db.getWork(workId)?.apiMeta?.agentReceipt) === JSON.stringify(value)) return
    db.updateApiMeta(workId, { agentReceipt: value })
    rt.inboxChanged?.()
  }
  async function stopTree(work, reason, by) {
    const db = dbOf(true)
    const remaining = db.listWorks({ rootWorkId: work.workId, activeOnly: true, limit: null })
    db.stopWork(work.workId, { reason, by, cascadeChildren: true, summary: reason })
    for (const item of remaining) {
      if (!TERMINAL.has(db.getWork(item.workId)?.status)) db.stopWork(item.workId, { reason, by, cascadeChildren: true })
      await rt.abortWorkExecution?.(item.workId, { reason, by })
    }
  }
  async function bind(work, { wake = true } = {}) {
    const target = rt.botOf(work.botId)
    if (!target || target.private === true || !activeWorkRequester(requesterOf(work))) throw error('Choose an available teammate.')
    const existing = (target.tasks ?? []).find(task => task.workId === work.workId)
    const task = existing ?? await rt.spawnAgentHandoffTask?.(target, { workId: work.workId, workRef: work.workRef, requester: requesterOf(work), title: work.title, goal: work.meta.goal })
    if (!task?.sessionId) throw error('The teammate task could not be created.')
    if (!activeWorkRequester(requesterOf(work)) || rt.botOf(work.botId)?.private === true) throw error('The requester or teammate is no longer available.')
    const db = dbOf(true)
    db.transaction(() => {
      db.rebindSession(work.workId, task.sessionId)
      db.updateApiMeta(work.workId, { taskId: task.id, agentAdmission: 'bound' })
      db.receiveMessage({
        workId: work.workId, kind: 'request', dedupKey: 'agent-request:' + work.workId,
        senderAddress: requesterOf(work).key, bodyPreview: safe(rt, work.meta.goal, 400),
        payload: {
          role: 'request', text: work.meta.goal,
          renderedText: '[Work #' + work.workRef + ' from ' + requesterOf(work).displayName + ' · Agent session request; reply closes work; call ask_back if blocked]\n' + work.meta.goal,
          work: work.workId, workRef: work.workRef,
          source: { senderName: requesterOf(work).displayName, agentRequester: requesterOf(work), workRef: work.workRef },
        },
      })
    })
    if (wake) await rt.kickScheduler?.({ botId: target.id, workId: work.workId, throwOnError: true })
  }
  async function delegate(args, exec) {
    const { requester } = await identity(exec.agent?.session?.id, { write: true, signal: exec.signal, agent: exec.agent })
    const target = rt.findBot?.(args.to)
    if (!target || target.private === true) throw error('Choose an available teammate from list_bots.')
    if (args.deliver_to === 'user' || args.reply_to === 'user') throw error('Agent delegation returns to its originating session.')
    const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
    if (!goal || goal.length > 64000) throw error('Specify a concrete goal or question up to 64000 characters.')
    const name = typeof args.request_id === 'string' ? args.request_id.trim() : ''
    if (name.length > 200) throw error('The request_id is at most 200 characters.')
    const callId = typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined
    const id = name ? 'agent-work:' + digest([requester.key, name]).slice(0, 32)
      : callId ? 'agent-work:' + digest([requester.key, 'tool-call', callId]).slice(0, 32) : 'agent-work:' + randomUUID()
    const fingerprint = digest([target.id, goal, args.when === 'queue' ? 'queue' : 'now', args.follow_up_to ?? null])
    const db = dbOf(true)
    const known = db.getWork(id)
    if (known) {
      if (requesterOf(known)?.key !== requester.key || known.meta?.requestFingerprint !== fingerprint) throw error('That request_id or tool call was already used for a different request.')
      if (inflight.has(id)) await inflight.get(id)
      return receipt(db.getWork(id))
    }
    const trigger = triggers.get(exec.agent)
    if (trigger?.reply && !trigger.user && !workflowDispatch.has(exec.agent) && args.follow_up_to !== trigger.reply) throw error('This is a completed result. Report it; only a distinct next task may cite ' + trigger.reply + ' in follow_up_to.')
    const turn = rt.live?.get(requester.sessionId)?.turn ?? rt.ctx.get?.('agents')?.turnBoundaryOf?.(exec.agent.session)?.lastTurn
    const requestTurn = Number.isSafeInteger(turn) && turn > 0 ? turn : undefined
    const task = (async () => {
      const workRef = rt.nextWorkReference?.()
      if (!workRef) throw error('Tracked team work references are unavailable.')
      const { work } = db.createWork({
        workId: id, workRef, botId: target.id, kind: 'task', logicalAddress: 'task:' + id, status: 'idle',
        originKind: 'agent', priority: args.when === 'queue' ? 'background' : 'interactive',
        visibility: 'direct', executionKind: rt.isLocalAgentRef?.(target.model) ? 'local_cli' : 'dsh',
        workspaceDir: target.workDir ?? rt.teamFolder?.(), title: goal.replace(/\s+/g, ' ').slice(0, 80),
        meta: { agentRequester: requester, targetName: target.name, goal, requestFingerprint: fingerprint, ...(name ? { requestId: name } : {}), ...(callId ? { requestCallId: callId } : {}), ...(requestTurn !== undefined ? { requestTurn } : {}) },
        apiMeta: { agentAdmission: 'prepared', agentReceipt: { status: 'pending' } },
      })
      try { await bind(work) } catch (cause) {
        const current = db.getWork(id)
        if (current && !TERMINAL.has(current.status) && current.status !== 'running') db.pauseWork(id, { status: 'needs_verification', reason: 'agent_admission_interrupted', detail: { message: 'Verify whether this request reached the teammate before continuing.' } })
        throw cause
      }
      rt.inboxChanged?.()
      return receipt(db.getWork(id))
    })()
    inflight.set(id, task)
    try { return await task } finally { if (inflight.get(id) === task) inflight.delete(id) }
  }
  async function mutate(action, args, requester, { requireRevision = false, modelAgent } = {}) {
    await identity(requester.sessionId, { write: true, agent: modelAgent })
    const db = dbOf(true)
    let work = ownWork(args.id ?? args.work_id ?? args.target, requester)
    if (requireRevision) checkRevision(work, args.revision)
    if (!rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) throw error('The teammate is no longer available.')
    if (action === 'cancel') {
      if (!TERMINAL.has(work.status)) {
        const reason = String(args.reason ?? 'Cancelled by the originating Agent.').trim().slice(0, 1000)
        await stopTree(work, reason, requester.key)
      }
    } else if (action === 'answer') {
      const question = questionOf(work)
      if (!question || TERMINAL.has(work.status)) throw error('That work is not waiting for your answer.', 'stale')
      const answer = typeof args.answer === 'string' ? args.answer.trim() : ''
      if (!answer || answer.length > 64000) throw error('Write an answer up to 64000 characters.')
      db.resolveWait({ waitId: question.waitId, status: 'resolved', resolution: { by: requester.key }, inboxMessage: {
        kind: 'answer', senderAddress: requester.key, bodyPreview: safe(rt, answer, 400),
        payload: { role: 'answer', work: work.workId, workRef: work.workRef, text: answer,
          renderedText: '[Work #' + work.workRef + ' · ' + requester.displayName + ' answered · continue and return the result]\n' + answer,
          source: { senderName: requester.displayName, agentRequester: requester, workRef: work.workRef } },
      } })
      updateReceipt(work.workId, { status: 'pending' })
      await rt.kickScheduler?.({ workId: work.workId, botId: work.botId })
    } else if (action === 'resume') {
      if (args.verified !== true) throw error('Verify the interrupted action before resuming this work.')
      if (work.apiMeta?.agentReceipt?.status === 'needs_verification' && (TERMINAL.has(work.status) || questionOf(work))) {
        updateReceipt(work.workId, { status: 'pending', key: work.apiMeta.agentReceipt.key, retryVerified: true })
        await deliverReceipt(db.getWork(work.workId))
        return view(db.getWork(work.workId))
      }
      if (!['paused', 'needs_verification'].includes(work.status) || questionOf(work)) throw error('That work cannot be resumed.', 'stale')
      if (!work.sessionId) await bind(work, { wake: false })
      const outcome = db.resumeWork(work.workId, { resumeChain: true, resetProgress: true, reason: 'agent_verified_resume' })
      if (outcome?.resumed !== true) throw error('That work could not be resumed.', 'stale')
      await rt.kickScheduler?.({ workId: work.workId, botId: work.botId })
    }
    work = db.getWork(work.workId)
    rt.inboxChanged?.()
    return view(work)
  }
  async function askBack(args, exec) {
    const db = dbOf(true)
    const work = find(args.work_id)
    if (!work || work.sessionId !== exec.agent?.session?.id || rt.selfOf?.(work.sessionId) !== work.botId || TERMINAL.has(work.status)) throw error('That work is not assigned to this Bot.')
    if (!rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) throw error('The teammate is no longer public.')
    if (!activeWorkRequester(requesterOf(work))) throw error('The originating Agent session is no longer available.')
    const question = typeof args.question === 'string' ? args.question.trim() : ''
    if (!question || question.length > 64000) throw error('Write a question up to 64000 characters.')
    const pending = questionOf(work)
    if (pending && pending.meta.question !== question) throw error('That work is already waiting for an answer to its current question.')
    db.transaction(() => {
      const { wait } = db.addWait({ workId: work.workId, kind: 'ask', targetId: requesterOf(work).key, required: true,
        meta: { agentRequesterKey: requesterOf(work).key, question } })
      db.updateApiMeta(work.workId, { agentReceipt: { status: 'pending', key: 'agent-question:' + wait.waitId } })
    })
    await deliverReceipt(db.getWork(work.workId))
    rt.yieldToolTurn?.(exec, 'waiting_ask_back')
    return 'Sent your question on work #' + work.workRef + ' to ' + requesterOf(work).displayName + '. Your turn is paused until its originating Agent answers or cancels.'
  }
  const receiptKey = work => {
    const question = questionOf(work)
    return question ? 'agent-question:' + question.waitId : TERMINAL.has(work.status) ? 'agent-result:' + work.workId + ':' + work.status : undefined
  }
  async function stopUnavailable(work, reason) {
    if (dbOf(false).listWorks({ rootWorkId: work.workId, activeOnly: true, limit: null }).length) await stopTree(work, reason, 'system')
    updateReceipt(work.workId, { status: 'undeliverable', error: reason })
  }
  const inactiveRequest = () => error('This Agent request is no longer active.', 'requester-unavailable')
  const isContextSource = source => isContextOnlySource(source) || (source?.kind === SOURCE_KIND && source.role === 'task-handoff')
  const workerSource = source => !isContextSource(source)
    && (source?.kind === SOURCE_KIND || (source?.kind === REPLY_KIND && source.coordDirectContinuation === true))
  const workIdOfSource = source => workerSource(source) ? source.coordWorkId ?? rt.workOf?.(source) : undefined
  const canRunWorker = (work, root, sessionId, source, preStep) => {
    if (!work || !root || INACTIVE_WORK.has(work.status) || TERMINAL.has(root.status) || root.status === 'stopping') return false
    // Part switching can forward input before rebinding the durable work row.
    if (work.sessionId !== sessionId && rt.resolveLogicalSession?.(work.logicalAddress) !== sessionId
      && (!work.claimToken || !rt.hasActiveWorkClaim?.(work.workId, work.claimToken, sessionId))) return false
    // The adapter may still have to adopt a restored direct continuation.
    if (preStep && source?.coordDirectContinuation === true) return true
    const matchesClaim = (token, key) => (source?.coordClaimToken === undefined || source.coordClaimToken === token)
      && (source?.coordDeliveryKey === undefined || source.coordDeliveryKey === key)
    if (matchesClaim(work.claimToken, work.activeDeliveryKey)) return true
    const restored = work.meta?.requeuedClaim
    return work.status === 'queued' && source?.retried !== true && restored
      && matchesClaim(restored.claimToken, restored.deliveryKey)
  }

  async function workerError(sessionId, workId, source, { dedicated = false, preStep = false } = {}) {
    if (!workId) return
    let db
    try { db = dbOf(false) } catch (cause) { if (rt.coordDbError?.()) throw cause; return }
    const work = db.getWork(workId)
    const root = requesterOf(work) ? work : work && db.getWork(work.rootWorkId)
    const requester = requesterOf(root)
    if (!requester) return dedicated ? inactiveRequest() : undefined
    if (!canRunWorker(work, root, sessionId, source, preStep)) return inactiveRequest()
    const unavailable = () => {
      const target = rt.botOf(root.botId)
      return !activeWorkRequester(requester) || !target || target.private === true
    }
    let failure
    try {
      if (!unavailable()) await workIdentity(requester)
    } catch (cause) {
      failure = cause
    }
    // Requester verification may yield while cancellation or reassignment changes the claim.
    if (!canRunWorker(db.getWork(workId), db.getWork(root.workId), sessionId, source, preStep)) return inactiveRequest()
    if (unavailable() || failure?.code === 'bot/requester-unavailable') {
      await stopUnavailable(root, failure?.message ?? 'The originating Agent session or public teammate is no longer available.')
      return failure ?? inactiveRequest()
    }
    if (failure) dbOf(true).pauseWork(root.workId, { status: 'needs_verification', reason: 'agent_requester_unverified' })
    return failure
  }

  function assignedTaskWork(sessionId) {
    const task = rt.taskBySession?.(sessionId)?.task
    const workId = task?.workId ?? (task?.origin === 'bot-handoff' ? task.exchangeId : undefined)
    return { workId, dedicated: task?.origin === 'agent-handoff' }
  }

  async function guardWorker(agent, turn) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    const live = rt.live?.get(sessionId)
    const source = live?.turn !== undefined && (turn === undefined || live.turn === turn) ? live.info : undefined
    const workId = workIdOfSource(source)
    const task = assignedTaskWork(sessionId)
    const failure = await workerError(sessionId, workId, source, { dedicated: workId === task.workId && task.dedicated })
      ?? (workId !== task.workId ? await workerError(sessionId, task.workId, undefined, task) : undefined)
    if (failure) throw failure
  }

  async function guardWorkerStep({ agent, turn, step, messages = [] }) {
    const sessionId = agent?.session?.id
    if (!sessionId) return
    if (step > 1) await guardWorker(agent, turn)

    const task = assignedTaskWork(sessionId)
    const surviving = []
    let checkedAssignment = false
    for (const message of messages) {
      const workId = workIdOfSource(message.source)
      if (workId) {
        const assigned = workId === task.workId
        if (await workerError(sessionId, workId, message.source, { preStep: step === 1, dedicated: assigned && task.dedicated })) continue
        if (assigned) checkedAssignment = true
      }
      surviving.push(message)
    }
    if (surviving.length !== messages.length) {
      // The Harness continuation closes over this claimed batch. Rejecting an
      // empty wake consumes it; throwing would put its messages back in the inbox.
      messages.splice(0, messages.length, ...surviving)
      if (step === 1 && !surviving.some(message => !isContextSource(message.source))) {
        if (!rt.taskOwners?.has(sessionId)) staleWakes.set(agent, turn)
        return { kind: 'reject' }
      }
    }
    if (step === 1 && !checkedAssignment && await workerError(sessionId, task.workId, undefined, task)) return { kind: 'reject' }
  }
  async function deliverReceipt(work) {
    if (sending.has(work.workId) || disposed) return
    const requester = requesterOf(work)
    const db = dbOf(true)
    const target = rt.botOf(work.botId)
    if (!activeWorkRequester(requester) || !target || target.private === true) {
      await stopUnavailable(work, !activeWorkRequester(requester) ? 'The originating Agent session is no longer available.' : 'The teammate is no longer public.')
      return
    }
    const key = receiptKey(work)
    if (!key) return
    const previous = work.apiMeta?.agentReceipt
    if (previous?.key === key && previous.status === 'delivered' && previous.consumed === true) return
    let enqueued = previous?.key === key && previous.enqueued === true, stale = false
    const current = () => {
      const value = db.getWork(work.workId)
      if (!value || requesterOf(value)?.key !== requester.key || receiptKey(value) !== key) { stale = true; return undefined }
      return value
    }
    sending.add(work.workId)
    try {
      if (previous?.key !== key) updateReceipt(work.workId, { status: 'pending', key })
      let status = await rt.queryDeliveryStatus?.(requester.sessionId, { idempotencyKey: key })
      if (!current()) return
      if (!status || !['not_found', 'queued', 'running', 'completed', 'failed', 'aborted'].includes(status.status)) throw error('Delivery evidence is unavailable or unreadable.')
      const { context } = await workIdentity(requester, { write: true })
      work = current()
      if (!work) return
      if (!activeWorkRequester(requester) || !rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) throw error('The originating Agent session or public teammate is no longer available.', 'requester-unavailable')
      if (status.status === 'queued') {
        // Hydrating a cold Agent releases restored input. A still parked live item
        // can be woken using the same identity, with no duplicate pending message.
        const agent = context.agent
        const parked = [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].find(message => message.source?.idempotencyKey === key)
        if (agent.status !== 'running' && parked && typeof agent.inbox?.remove === 'function' && typeof agent.send === 'function') {
          const boundary = (agent.inbox.nextStep ?? []).includes(parked) ? 'next-step' : 'next-turn'
          enqueued = true
          agent.inbox.remove(parked.id)
          agent.send(parked, boundary, true)
          await rt.ctx.sessions?.flush?.(agent.session)
          if (!current()) return
        }
        status = await rt.queryDeliveryStatus(requester.sessionId, { idempotencyKey: key })
        if (!current()) return
      }
      if (status?.consumed === true || ['queued', 'running'].includes(status?.status)) {
        if (!['queued', 'running', 'completed', 'failed', 'aborted'].includes(status?.status)) throw error('Delivery evidence is unavailable or unreadable.')
        if (!activeWorkRequester(requester) || !rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) throw error('The originating Agent session or public teammate is no longer available.', 'requester-unavailable')
        updateReceipt(work.workId, { status: 'delivered', key, enqueued: true, consumed: status.consumed === true })
        return
      }
      if (status?.status !== 'not_found' && !(status?.status === 'aborted' && previous?.retryVerified === true)) throw error('The previous receipt input was interrupted; verify it before retrying.')
      if (enqueued && previous?.retryVerified !== true) throw error('The receipt was enqueued but its outcome is unknown; verify it before retrying.')
      const question = questionOf(work)
      const result = question ? { text: safe(rt, question.meta.question, 64000), complete: true } : resultOf(work)
      const body = result.text
      const long = body.length > 8000 ? await rt.attachLong?.(body, 'Agent work ' + work.workRef + ' result.txt') : undefined
      if (!current()) return
      if (!activeWorkRequester(requester) || !rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) throw error('The originating Agent session or public teammate is no longer available.', 'requester-unavailable')
      const truncated = body.length > 8000
      const files = long?.files ?? []
      const displayBody = files.length ? long.text : body.slice(0, 8000) + (truncated ? '\n[Result truncated. Read the rest with read_team_work({work_id:"' + work.workRef + '",offset:8000,limit:8000}) before acting on it.]' : '')
      const incomplete = result.complete ? '' : '\n[Only a partial result could be recovered. The complete saved result is unavailable; verify it with the teammate before acting.]'
      const label = safe(rt, work.meta.targetName, 120)
      const header = question
        ? '[Work #' + work.workRef + ' · ' + label + ' asks before continuing · call answer_work or cancel_work]'
        : '[Work #' + work.workRef + ' ' + work.status + ' · ' + label + ' · closed; report the result, do not delegate an acknowledgement]'
      const message = createUserMessage({ content: [{ type: 'text', text: header + '\n' + displayBody + incomplete }, ...files.map(attachment => ({ type: 'file', attachment }))], source: {
        kind: SOURCE_KIND, form: 'relay', role: question ? 'ask_back' : 'reply', idempotencyKey: key,
        replyTo: work.workId, workRef: work.workRef, senderName: label, senderSessionId: work.botId,
        agentRequester: requester, resultLength: result.length ?? body.length, resultTruncated: truncated, resultComplete: result.complete,
        ...(question ? { askWork: work.workId } : {}),
      } })
      if (!current() || !activeWorkRequester(requester)) return
      context.agent.followup(message)
      enqueued = true
      await rt.ctx.sessions?.flush?.(context.agent.session)
      if (!current()) return
      updateReceipt(work.workId, { status: 'delivered', key, enqueued: true, consumed: false })
    } catch (cause) {
      if (!current()) return
      if (cause.code === 'bot/requester-unavailable') await stopUnavailable(work, cause.message)
      else updateReceipt(work.workId, { status: 'needs_verification', key, ...(enqueued ? { enqueued: true } : {}), error: safe(rt, cause.message, 1000) })
    } finally {
      sending.delete(work.workId)
      if (stale && !disposed) queueMicrotask(() => void reconcile().catch(() => {}))
    }
  }
  async function reconcile() {
    if (disposed || rt.readOnly?.() !== undefined) return
    if (reconciling) return reconciling
    reconciling = (async () => {
      for (const work of allWorks()) {
        if (disposed) break
        try { await workIdentity(requesterOf(work)) } catch (cause) {
          if (cause.code === 'bot/requester-unavailable') await stopUnavailable(work, cause.message)
          else if (!TERMINAL.has(work.status) && work.pauseReason !== 'agent_requester_unverified') dbOf(true).pauseWork(work.workId, { status: 'needs_verification', reason: 'agent_requester_unverified' })
          continue
        }
        if (!work.sessionId && !TERMINAL.has(work.status) && !inflight.has(work.workId) && work.status !== 'needs_verification') {
          dbOf(true).pauseWork(work.workId, { status: 'needs_verification', reason: 'agent_admission_interrupted', detail: { message: 'Verify whether this request reached the teammate before continuing.' } })
        }
        await deliverReceipt(dbOf(false).getWork(work.workId))
      }
    })().finally(() => { reconciling = undefined })
    return reconciling
  }
  async function action(action, args, resolved, ui = false) {
    const { requester } = resolved
    if (action === 'list') return { items: allWorks().filter(work => requesterOf(work).key === requester.key).map(view), peers: peers() }
    if (action === 'read') {
      const offset = args.offset ?? 0, limit = args.limit ?? 8000
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16000) throw error('Use a nonnegative result offset and a page limit from 1 to 16000.')
      return view(ownWork(args.id ?? args.work_id, requester), { offset, limit })
    }
    const workId = ownWork(args.id ?? args.work_id ?? args.target, requester).workId
    const previous = mutations.get(workId)
    const operation = Promise.resolve(previous).catch(() => {}).then(() => mutate(action, args, requester, {
      requireRevision: ui,
      ...(ui ? {} : { modelAgent: resolved.context.agent }),
    }))
    mutations.set(workId, operation)
    try { return await operation } finally { if (mutations.get(workId) === operation) mutations.delete(workId) }
  }
  const service = {
    views, peers, reconcile, askBack, activeRequester, guardWorker, guardWorkerStep,
    consumeStaleWake(agent, turn) {
      if (staleWakes.get(agent) !== turn) return false
      return staleWakes.delete(agent)
    },
    isAgentWork: id => { try { return Boolean(find(id)) } catch { return false } },
    receiptFor(context, reference, targetId) {
      const work = find(reference)
      const requester = requesterOf(work)
      if (!work || context.kind !== 'agent' || requester.sessionId !== context.sessionId || requester.agentId !== context.agentId || (targetId && work.botId !== targetId) || !rt.botOf(work.botId) || rt.botOf(work.botId)?.private === true) return undefined
      return { id: work.workId, work: { ...work, to: work.botId }, status: TERMINAL.has(work.status) ? work.status === 'done' ? 'closed' : work.status === 'stopped' ? 'cancelled' : 'failed' : undefined }
    },
    async withWorkflowDelegation(context, operation) {
      const was = workflowDispatch.has(context.agent)
      workflowDispatch.add(context.agent)
      try { return await operation() } finally { if (!was) workflowDispatch.delete(context.agent) }
    },
    noteMessages(agent, messages) {
      const fresh = messages.filter(message => message.source?.kind === 'user' || message.source?.kind === 'momo-workflow-invocation')
      const reply = messages.find(message => message.source?.kind === SOURCE_KIND && message.source?.agentRequester?.sessionId === agent.session?.id && message.source?.role === 'reply')
      if (fresh.length || reply) triggers.set(agent, { user: fresh.length > 0, reply: reply?.source.workRef })
    },
    async modelAction(name, args, exec) {
      if (name === 'delegate') return delegate(args, exec)
      const resolved = await identity(exec.agent?.session?.id, { write: WRITES.has(name), signal: exec.signal, agent: exec.agent })
      return action(name, args, resolved)
    },
    async endpoint(name, args, signal, meta = {}) {
      if (meta.localUI !== true || meta.remote === true) throw error('Agent team work is available on authenticated local pages only.')
      if (!['list', 'read', 'answer', 'cancel', 'resume'].includes(name)) throw error('Unknown Agent team action.')
      const resolved = await identity(args.sessionId, { write: WRITES.has(name), signal })
      return action(name, args, resolved, true)
    },
    dispose() { disposed = true },
  }
  return service
}

export function install(rt) {
  const service = createAgentTeamService(rt)
  rt.agentTeam = service
  const held = new Map()
  const definitions = [
    ['list_bots', 'List the public Bots available to this Agent session. This does not grant Bot management rights.', {}, 'list'],
    ['list_team_work', 'List tracked work this exact Agent session delegated; results return automatically, so do not poll.', {}, 'list'],
    ['read_team_work', 'Read a tracked result owned by this exact Agent session. Results are paginated; use resultNextOffset until null and check resultComplete before acting on a long report.', { work_id: { type: 'string', required: true }, offset: { type: 'number' }, limit: { type: 'number' } }, 'read'],
    ['delegate_work', 'Ask a public Bot to perform a concrete current task. Its result returns only to this Agent session. Do not delegate thanks, acknowledgements or wrap-ups.', { to: { type: 'string', required: true }, goal: { type: 'string', required: true }, request_id: { type: 'string' }, follow_up_to: { type: 'string' }, when: { type: 'string', enum: ['now', 'queue'] } }, 'delegate'],
    ['answer_work', 'Answer an ask_back question on work this exact Agent session delegated.', { work_id: { type: 'string', required: true }, answer: { type: 'string', required: true } }, 'answer'],
    ['cancel_work', 'Cancel work this exact Agent session delegated, including its descendants. Completed side effects are not undone.', { target: { type: 'string', required: true }, reason: { type: 'string' } }, 'cancel'],
    ['resume_work', 'Resume this session’s paused delegated work only after verifying the interrupted action.', { work_id: { type: 'string', required: true }, verified: { type: 'boolean', required: true } }, 'resume'],
  ].map(([name, description, parameters, action]) => defineTool({ name, description, parameters, output,
    async execute(args, exec) {
      try {
        const result = await service.modelAction(action, args, exec)
        return typeof result === 'string' ? result : JSON.stringify(name === 'list_bots' ? { peers: result.peers } : result)
      } catch (cause) { return safe(rt, cause.message) }
    },
  }))
  const unmount = agent => {
    const disposers = held.get(agent)
    if (!disposers) return
    held.delete(agent)
    for (const dispose of disposers) dispose?.()
  }
  async function sync(agent) {
    if (!agent?.session?.id) return
    let eligible = false
    try {
      const context = await resolveWorkflowContext(rt, agent.session.id, { modelAgent: agent })
      eligible = context.kind === 'agent' && context.captureSupported && context.agent === agent
    } catch { /* Unknown, archived, side and Bot Sessions receive no Agent tools. */ }
    if (!eligible) { unmount(agent); return }
    if (held.has(agent)) return
    const registry = agent.ctx?.get?.('tools') ?? agent.ctx?.tools
    if (!registry?.register) return
    const disposers = []
    held.set(agent, disposers)
    try { for (const definition of definitions) disposers.push(registry.register(definition)) } catch { unmount(agent) }
  }
  let queued = false, stopped = false
  const schedule = () => {
    if (queued || stopped) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (stopped) return
      void service.reconcile().catch(() => rt.warn?.('ds-bot: Agent team receipts need verification'))
      for (const agent of rt.ctx.get?.('agents')?.list?.() ?? []) void sync(agent)
    })
  }
  const offCreated = rt.ctx.on('agent/created', ({ agent }) => sync(agent))
  const offDisposed = rt.ctx.on('agent/disposed', ({ agent }) => unmount(agent))
  const offStep = rt.ctx.on('agent/pre-step', async (input, next) => {
    await sync(input.agent)
    const blocked = await service.guardWorkerStep(input)
    if (blocked) return blocked
    service.noteMessages(input.agent, input.messages ?? [])
    return next()
  })
  const offTool = rt.ctx.on('tools/pre-execute', async (exec, next) => {
    await service.guardWorker(exec.agent)
    return next()
  })
  const offSettled = rt.onWorkSettled?.(schedule)
  const offSaved = rt.onSaved?.(schedule)
  const offAdopted = rt.onAdopted?.(schedule)
  rt.ctx.effect(() => () => {
    stopped = true
    offCreated?.(); offDisposed?.(); offStep?.(); offTool?.(); offSettled?.(); offSaved?.(); offAdopted?.()
    for (const agent of held.keys()) unmount(agent)
    service.dispose()
  }, 'ds-bot: Agent team delegation')
  schedule()
}
