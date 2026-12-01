import { randomUUID } from 'node:crypto'

const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })
const commandModules = { goal: '@deepseek-ai/dsh-command-goal', plan: '@deepseek-ai/dsh-plan-mode' }
const commandNames = Object.keys(commandModules)
const commandPattern = /^\/(goal|plan)(?=$|[\t\n\r ])/u
const answerError = (code, message) => Object.assign(new Error(message), { name: 'UserQuestionError', code })

export function installNativeAgentControls(rt, desktop = process.env.DS_BOT_APP === '1') {
  const { ctx } = rt
  const reviews = new Map()
  const owned = sessionId => typeof sessionId === 'string' && rt.agentOf?.(sessionId) !== undefined
    && rt.isBotSession?.(sessionId) !== true && rt.roomOf?.(sessionId) === undefined
  const belongs = (agent, sessionId) => agent?.session?.id === sessionId
    && agent.session.header?.origin !== 'subagent' && owned(sessionId)
  const publish = sessionId => rt.publishLocalFeed?.('agent-controls', { sessionId })
  const stopReview = () => answerError('ASK_ABORTED', 'Plan review was interrupted.')
  const readState = async (sessionId, signal) => {
    const agent = ctx.get?.('agents')?.get(sessionId)
    const commands = ctx.get?.('commands')
    if (agent) {
      if (!belongs(agent, sessionId)) throw refused('Choose an ordinary MoMo agent session.')
      return {
        commands: commands ? commandNames.filter(name => commands.find(agent, name) !== undefined) : [],
        goal: ctx.get?.('goals')?.get(agent) ?? null,
        review: reviews.get(sessionId)?.view ?? null,
      }
    }
    const query = ctx.get?.('sessionQuery')
    const presets = ctx.get?.('agentPresets')
    if (!query?.observeSession || !presets?.compositionInventory) return { commands: [], goal: null, review: null }
    // Opening a chat must not activate the agent or arm an existing goal.
    const observation = await query.observeSession(sessionId, { signal, projectionMode: 'all' })
    try {
      if (!owned(sessionId) || observation.header?.id !== sessionId || observation.header.origin === 'subagent') {
        throw refused('Choose an ordinary MoMo agent session.')
      }
      const values = observation.projections?.values
      const presetId = values?.agentPreset ?? observation.header?.agentPreset ?? presets.defaultId
      const preset = (await presets.compositionInventory()).find(row => row.id === presetId && row.broken === undefined)
      const goal = values?.goal
      return {
        commands: commands ? commandNames.filter(name => preset?.rows.some(row => row.enabled === true && row.moduleName === commandModules[name])) : [],
        goal: goal?.goal ? { ...goal.goal, roundsStarted: goal.roundsStarted, activation: 'disarmed' } : null,
        review: null,
      }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  if (desktop) {
    ctx.on('user-questions/request', (request, next) => {
      const sessionId = request.agent?.session?.id
      const [question] = request.questions ?? []
      if (request.questions?.length !== 1 || question?.intent?.kind !== 'plan-review' || !belongs(request.agent, sessionId)) return next()
      if (request.signal?.aborted) throw stopReview()
      const approve = question.intent.approve
      const revise = question.options?.find(option => option.label !== approve)?.label
      if (typeof approve !== 'string' || typeof revise !== 'string' || typeof question.detail !== 'string' || reviews.has(sessionId)) return next()
      const view = { id: randomUUID(), detail: question.detail }
      return new Promise((resolve, reject) => {
        const abort = () => finish(stopReview())
        const finish = (error, answer) => {
          if (reviews.get(sessionId)?.view !== view) return
          reviews.delete(sessionId)
          request.signal?.removeEventListener('abort', abort)
          publish(sessionId)
          if (error) reject(error)
          else resolve({ answers: [answer] })
        }
        const entry = { view, finish, questionId: question.id, approve, revise }
        reviews.set(sessionId, entry)
        request.signal?.addEventListener('abort', abort, { once: true })
        publish(sessionId)
      })
    }, { prepend: true })
    ctx.on('goal/activation-changed', ({ sessionId }) => { if (owned(sessionId)) publish(sessionId) })
    ctx.on('session/event', (session, event) => {
      if (owned(session?.id) && (event.type === 'goal/change' || event.type === 'agent-preset/selected'
        || (event.type === 'user/message' && event.data?.source?.kind === 'goal'))) publish(session.id)
    })
    ctx.on('agent/disposed', ({ agent }) => reviews.get(agent?.session?.id)?.finish(stopReview()))
    ctx.effect(() => () => { for (const review of reviews.values()) review.finish(stopReview()) }, 'ds-bot: end native plan reviews')
  }

  async function endpoint(name, body, signal, meta = {}, stage) {
    if (!desktop || meta.remote === true) throw refused('Native agent controls are available in the desktop window.')
    await rt.load()
    const { sessionId } = body
    if (!owned(sessionId)) throw refused('Choose an ordinary MoMo agent session.')
    const requestSignal = signal ?? AbortSignal.timeout(30_000)
    requestSignal.throwIfAborted()
    if (name === 'state') return readState(sessionId, requestSignal)
    if (name === 'review') {
      const review = reviews.get(sessionId)
      if (!review || body.id !== review.view.id) throw stale('This plan is no longer awaiting review.')
      if (!['approve', 'revise', 'dismiss'].includes(body.decision)) throw invalid('Choose a plan review action.')
      if (body.feedback !== undefined && typeof body.feedback !== 'string') throw invalid('Invalid plan review feedback.')
      const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : ''
      if (feedback.length > 8_000 || (feedback !== '' && body.decision !== 'revise')) throw invalid('Invalid plan review feedback.')
      if (body.decision === 'dismiss') {
        review.finish(answerError('ASK_CANCELLED', 'The user dismissed plan review.'))
      } else {
        const selected = body.decision === 'approve' ? review.approve : review.revise
        review.finish(null, { id: review.questionId, selected: [selected], ...(feedback ? { custom: feedback } : {}) })
      }
      return true
    }
    if (name === 'command') {
      const line = typeof body.line === 'string' ? body.line.trim() : ''
      const command = commandPattern.exec(line)?.[1]
      if (!command || line.length > 64 * 1024) throw invalid('Only /goal and /plan are supported here.')
      const agent = await rt.resolveAgent(sessionId)
      requestSignal.throwIfAborted()
      if (!belongs(agent, sessionId)) throw refused('Choose an ordinary MoMo agent session.')
      const commands = ctx.get?.('commands')
      if (commands?.find(agent, command) === undefined) throw refused(`/${command} is not available for this agent preset.`)
      return await (stage ?? (execute => execute([])))(async (attachments) => {
        if (!belongs(agent, sessionId)) throw refused('Choose an ordinary MoMo agent session.')
        const execution = await commands.execute(agent, line, attachments, requestSignal)
        if (execution === undefined) throw refused(`/${command} is not available for this agent preset.`)
        if (execution.result.kind === 'error') throw refused(execution.result.text ?? `/${command} could not run.`)
        return execution.result
      })
    }
    throw invalid(`Unknown agent control ${name}.`)
  }

  return { endpoint }
}
