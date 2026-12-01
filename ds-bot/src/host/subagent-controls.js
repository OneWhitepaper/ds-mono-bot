// Human controls use the public subagent service, whose admission and model/image
// validation differ from ordinary Sessions and side conversations.
import { randomUUID } from 'node:crypto'
import { splitRef } from './text.js'

const SESSION_ID = /^[\w-]{1,128}$/
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function installSubagentControls(rt) {
  const service = () => rt.ctx.get?.('subagents')
  const authorize = async (body, signal) => {
    const { rootSessionId, parentSessionId, sessionId } = body
    if (![rootSessionId, parentSessionId, sessionId].every(id => typeof id === 'string' && SESSION_ID.test(id))) throw invalid('The subagent root, parent and Session ids are required')
    const rootOwned = rt.agentOf?.(rootSessionId) !== undefined || rt.isBotSession?.(rootSessionId) === true
      || rt.roomOf?.(rootSessionId) !== undefined
    if (!rootOwned || rt.agentOf?.(sessionId) !== undefined || rt.isBotSession?.(sessionId) === true) throw refused('That child does not belong to an owned subagent tree')
    const subagents = service()
    if (typeof subagents?.listDescendants !== 'function') throw refused('Subagent controls are unavailable on this host')
    const rows = await subagents.listDescendants(rootSessionId, signal)
    const row = rows.find(item => item.kind === 'child' && item.id === sessionId && item.parentId === parentSessionId)
    if (!row || !['one-shot', 'continuable'].includes(row.mode)) throw refused('That child is not an accessible local subagent')
    return { subagents, row }
  }
  const writeCheck = () => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw refused(reason)
  }
  async function sendSubagent(body, signal) {
    writeCheck()
    const { subagents, row } = await authorize(body, signal)
    if (row.mode !== 'continuable') throw refused('This one-shot subagent cannot accept follow-up messages')
    if (body.files?.length) throw invalid('Subagent follow-ups support text and images; file attachments are not supported')
    if (typeof subagents.prompt !== 'function') throw refused('Subagent follow-up messages are unavailable on this host')
    return await subagents.prompt({
      childSessionId: body.sessionId,
      requestId: body.requestId ?? randomUUID(),
      delivery: body.mode === 'steer' ? 'steer' : 'queue',
      content: body.content,
    }, signal)
  }
  async function subagentEndpoint(action, body, signal) {
    const { subagents, row } = await authorize(body, signal)
    if (action === 'session-subagent-controls') {
      const live = rt.ctx.get?.('agents')?.get?.(body.sessionId)
      let current = live?.model?.current?.()
      const query = rt.ctx.get?.('sessionQuery')
      if (!current && typeof query?.observeSession === 'function') {
        const observed = await query.observeSession(body.sessionId, { signal })
        try {
          const model = observed.projections?.values?.modelSelection
          current = model?.next ?? model?.pending ?? model?.lastUsed ?? null
        } finally { observed[Symbol.dispose]?.() }
      }
      return { available: true, continuable: row.mode === 'continuable', current: current ?? null, running: row.activity === 'running' }
    }
    writeCheck()
    if (action === 'session-subagent-stop') {
      if (typeof subagents.interruptByUser !== 'function') throw refused('Subagent interruption is unavailable on this host')
      return await subagents.interruptByUser(body.sessionId)
    }
    if (row.mode !== 'continuable') throw refused('This one-shot subagent cannot change models')
    const selection = typeof body.ref === 'string' ? splitRef(body.ref) : body
    if (!selection?.provider || !selection.model) throw invalid('Choose a subagent model')
    if (typeof subagents.selectModelByUser !== 'function') throw refused('Subagent model selection is unavailable on this host')
    return await subagents.selectModelByUser({ childSessionId: body.sessionId, provider: selection.provider, model: selection.model,
      ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort !== '' ? { reasoningEffort: body.reasoningEffort } : {}),
    }, signal)
  }
  Object.assign(rt, { sendSubagent, subagentEndpoint })
}
