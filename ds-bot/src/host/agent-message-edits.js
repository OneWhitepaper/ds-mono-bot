import { createHash, randomUUID } from 'node:crypto'
import { isReferenceRequest } from '../shared/file-sources.js'
import { serviceOf } from './services.js'

const failure = (code, message) => Object.assign(new Error(message), { code: `session/edit-${code}` })
const unavailable = () => failure('unavailable', 'This message is no longer available to edit.')
const stale = () => failure('stale', 'The active version of this conversation changed. Open it again to edit the message.')
const busy = () => failure('busy', 'Wait for the current reply and queued messages before editing.')
const interrupted = () => failure('pending', 'The edit could not be confirmed yet. Retry to continue the same edit.')
const isOwnerMessage = event => event?.type === 'user/message' && event.surfaceOp === 'append'
  && event.data?.source?.kind === 'user' && event.data.source.principal === undefined
const revisionView = ({ executionId, parentExecutionId, beforeSeq, inheritedEventCount }) => ({
  executionId, parentExecutionId, beforeSeq,
  ...(inheritedEventCount === undefined ? {} : { inheritedEventCount }),
})
const entries = agent => Object.entries(agent?.conversationEdits ?? {})
const editsFor = (agent, sessionId) => Object.hasOwn(agent?.conversationEdits ?? {}, sessionId) ? agent.conversationEdits[sessionId] : undefined

export function indexAgentEditExecutions(agent, recordActive, recordRetired) {
  for (const [sessionId, entry] of entries(agent)) {
    const archived = !agent.sessions?.includes(sessionId)
    for (const revision of [...(entry.versions ?? []), entry.pending]) {
      if (typeof revision?.executionId !== 'string') continue
      if (archived) recordRetired(revision.executionId, sessionId)
      else recordActive(revision.executionId, sessionId)
    }
  }
}

export function installAgentMessageEdits(rt, { agentOf, agentScheduleOwnerOf, agentById, writeCheck }) {
  const { ctx } = rt
  const writes = new Map()
  const ownerOf = sessionId => rt.agentExecutionOwner(sessionId)
  const isPendingAgentEditExecution = executionId => {
    const sessionId = ownerOf(executionId)
    return sessionId !== undefined && editsFor(agentOf(sessionId), sessionId)?.pending?.executionId === executionId
  }
  const getAgentConversationVersions = sessionId => {
    const agent = agentScheduleOwnerOf(sessionId)
    if (agent === undefined || ownerOf(sessionId) !== sessionId) return []
    return [{ executionId: sessionId }, ...(editsFor(agent, sessionId)?.versions ?? []).map(revisionView)]
  }
  const activeAgentExecution = sessionId => getAgentConversationVersions(sessionId).at(-1)?.executionId ?? sessionId
  const agentConversationVersions = agent => Object.fromEntries((agent.sessions ?? []).flatMap(sessionId => {
    const versions = getAgentConversationVersions(sessionId)
    return versions.length < 2 ? [] : [[sessionId, { executionId: versions.at(-1).executionId, versions }]]
  }))

  function lockConversation(sessionId, fn) {
    const write = (writes.get(sessionId) ?? Promise.resolve()).then(fn)
    const tail = write.catch(() => {})
    writes.set(sessionId, tail)
    return write.finally(() => {
      if (writes.get(sessionId) === tail) writes.delete(sessionId)
    })
  }

  function assertConversation(agent, sessionId) {
    writeCheck()
    if (!agent?.sessions?.includes(sessionId) || agentById(agent.id) !== agent
      || ctx.workspaceRegistry?.archivedSessionIds?.includes(sessionId)) throw unavailable()
  }

  function saveEdit(agent, sessionId, previous, next) {
    const check = () => {
      assertConversation(agent, sessionId)
      if (editsFor(agent, sessionId) !== previous) throw stale()
    }
    const apply = () => {
      agent.conversationEdits = { ...agent.conversationEdits, [sessionId]: next }
    }
    return rt.save({
      required: true,
      syncRename: true,
      stage() {
        check()
        const before = agent.conversationEdits
        apply()
        return () => { agent.conversationEdits = before }
      },
      beforeCommit: check,
      commit: apply,
    })
  }

  async function readSource(executionId, seq) {
    const source = await rt.observeSession?.(executionId, observation => {
      const event = observation.events[seq]
      if (event?.seq !== seq || !isOwnerMessage(event)) throw unavailable()
      return event.data
    }, { projectionMode: 'none' })
    if (source === undefined || !Array.isArray(source.content)) throw unavailable()
    if (isReferenceRequest(source.source.rpcId)) {
      throw failure('unavailable', 'To edit a message with shared library files, attach the files again in the composer.')
    }
    if (!source.content.some(block => block?.type === 'text' && typeof block.text === 'string')
      || source.content.some(block => !['text', 'image', 'file'].includes(block?.type)
        || (block.type !== 'text' && typeof block.attachment?.attachmentId !== 'string'))) throw unavailable()
    return source.content
  }

  async function buildPrompt(executionId, source, text) {
    const attachments = serviceOf(ctx, 'attachments')
    const uploads = serviceOf(ctx, 'fileUploads')
    const signal = AbortSignal.timeout(30_000)
    const content = []
    const files = []
    let textAdded = false
    for (const block of source) {
      if (block.type === 'text') {
        if (!textAdded) content.push({ type: 'text', text })
        textAdded = true
      } else if (block.type === 'image') {
        if (typeof attachments?.readImage !== 'function') throw unavailable()
        const { ref, data } = await attachments.readImage(block.attachment, signal)
        content.push({ type: 'image', mediaType: ref.mediaType, data: Buffer.from(data).toString('base64'), ...(ref.name ? { name: ref.name } : {}) })
      } else {
        if (typeof attachments?.readFileStream !== 'function' || typeof uploads?.uploadStream !== 'function') throw unavailable()
        const { name } = block.attachment
        const { receiptId } = await uploads.uploadStream({
          sessionId: executionId, name, data: attachments.readFileStream(block.attachment, signal), signal,
        })
        files.push({ name, receiptId, targetSessionId: executionId, contentIndex: content.length + files.length })
      }
    }
    return { content, files }
  }

  async function assertIdle(executionId) {
    const inbox = await rt.readSessionInbox(executionId)
    if (inbox === undefined) throw unavailable()
    if (inbox.status !== 'idle' || inbox.nextStep.length > 0 || inbox.nextTurn.length > 0) throw busy()
    if (rt.hasSubagents?.(executionId) || rt.runningJobs?.(executionId)?.length > 0
      || rt.own(rt.state.questions, executionId) !== undefined) throw busy()
  }

  async function commitEdit(agent, sessionId, entry, original) {
    const { pending } = entry
    const { executionId, parentExecutionId, beforeSeq, requestId, signature, text } = pending
    const promptId = `momo-edit:${executionId}`
    const accepted = async () => rt.findAdmittedForSend({ sessionId: executionId, requestId: promptId, targetOnly: true })
    let delivered = await accepted()
    const finish = async () => {
      if (delivered.sessionId !== executionId) throw interrupted()
      const proof = await rt.confirmAgentEditPrompt(delivered, promptId, executionId)
      if (!proof?.durable || proof.sessionId !== executionId) throw interrupted()
      const agentExecution = rt.liveAgent?.(executionId) ?? await rt.resolveAgent(executionId)
      const inheritedEventCount = agentExecution?.session?.inheritedEventCount ?? beforeSeq
      await saveEdit(agent, sessionId, entry, {
        versions: [...entry.versions, { executionId, parentExecutionId, beforeSeq, inheritedEventCount, requestId, signature }],
      })
      return { sessionId, executionId }
    }
    if (delivered.admitted) return finish()
    try {
      await assertIdle(parentExecutionId)
      original ??= await readSource(parentExecutionId, beforeSeq)
      await rt.forkAgentExecution({ sessionId: parentExecutionId, beforeUserSeq: beforeSeq, executionId })
      // Hold the child in MoMo's scope during attachment admission and until
      // the saved version points at an execution with a durable prompt.
      const { content, files } = await buildPrompt(executionId, original, text)
      assertConversation(agent, sessionId)
      delivered = await rt.sendAgentEditPrompt(executionId, content, promptId, files)
    } catch (error) {
      delivered = await accepted()
      if (delivered.admitted) return finish()
      // A newly allocated but unused execution is never published as a version.
      // Archive it before unindexing, retaining the pending record if cleanup fails.
      await rt.discardAgentExecution(executionId)
      await saveEdit(agent, sessionId, entry, { versions: entry.versions })
      throw error
    }
    return finish()
  }

  function withAgentConversationWrite(requestedId, fn) {
    const sessionId = ownerOf(requestedId)
    if (sessionId === undefined) return fn(requestedId)
    return lockConversation(sessionId, async () => {
      const agent = agentOf(sessionId)
      assertConversation(agent, sessionId)
      const entry = editsFor(agent, sessionId)
      if (entry?.pending) await commitEdit(agent, sessionId, entry)
      const active = activeAgentExecution(sessionId)
      if (requestedId !== sessionId && requestedId !== active) throw stale()
      if (ctx.workspaceRegistry?.archivedSessionIds?.includes(active)) throw unavailable()
      return fn(active)
    })
  }

  function editAgentMessage(sessionId, { executionId, seq, text, requestId } = {}) {
    return lockConversation(sessionId, async () => {
      const agent = agentOf(sessionId)
      assertConversation(agent, sessionId)
      if (typeof rt.forkAgentExecution !== 'function' || typeof rt.sendAgentEditPrompt !== 'function'
        || typeof rt.confirmAgentEditPrompt !== 'function') throw unavailable()
      if (typeof executionId !== 'string' || !Number.isSafeInteger(seq) || seq < 0
        || typeof requestId !== 'string' || !/^[\w./:-]{1,128}$/u.test(requestId)
        || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 256 * 1024) {
        throw failure('invalid', 'Enter a valid edit to resend the message.')
      }
      const signature = createHash('sha256').update(JSON.stringify([executionId, seq, text])).digest('hex')
      let entry = editsFor(agent, sessionId)
      const existing = entry?.versions.find(version => version.requestId === requestId)
        ?? (entry?.pending?.requestId === requestId ? entry.pending : undefined)
      if (existing !== undefined) {
        if (existing.signature !== signature) throw failure('conflict', 'This edit request already contains a different message.')
        if (existing === entry.pending) return commitEdit(agent, sessionId, entry)
        return { sessionId, executionId: existing.executionId }
      }
      if (entry?.pending) {
        await commitEdit(agent, sessionId, entry)
        entry = editsFor(agent, sessionId)
      }
      if (executionId !== activeAgentExecution(sessionId)) throw stale()
      await assertIdle(executionId)
      const original = await readSource(executionId, seq)
      const next = {
        versions: entry?.versions ?? [],
        pending: { executionId: `session-${randomUUID()}`, parentExecutionId: executionId, beforeSeq: seq, requestId, signature, text },
      }
      await saveEdit(agent, sessionId, entry, next)
      return commitEdit(agent, sessionId, next, original)
    })
  }

  let disposed = false
  const off = typeof rt.onAdopted === 'function' ? rt.onAdopted(() => {
    for (const agent of Object.values(rt.state.agents)) {
      for (const [sessionId, entry] of entries(agent)) {
        if (!entry?.pending || !agent.sessions.includes(sessionId)) continue
        void Promise.resolve().then(() => rt.load()).then(() => lockConversation(sessionId, () => {
          if (disposed || rt.readOnly() !== undefined || editsFor(agentById(agent.id), sessionId) !== entry) return
          return commitEdit(agent, sessionId, entry)
        })).catch(error => rt.warn?.('ds-bot: restoring pending Agent edit in %s failed: %s', sessionId, error?.code ?? error?.name))
      }
    }
  }) : () => {}
  ctx.effect?.(() => () => { disposed = true; off() }, 'ds-bot: Agent message edits')

  Object.assign(rt, { activeAgentExecution, getAgentConversationVersions, agentConversationVersions, isPendingAgentEditExecution, withAgentConversationWrite, editAgentMessage })
  return lockConversation
}
