import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'
import { currentSession } from './threads.js'

const refused = () => Object.assign(new Error('Install capabilities in an owned foreground conversation.'), { code: 'bot/refused' })

export function install(rt) {
  const { ctx } = rt
  const held = new Map()
  let stopped = false

  const eligible = agent => {
    const id = agent?.session?.id
    if (typeof id !== 'string' || agent.session.header?.origin === 'subagent') return false
    if (rt.taskOwners?.has(id) || rt.pastOwners?.has(id) || rt.roomOwners?.has(id) || rt.groupOwners?.has(id)
      || rt.roomOf?.(id) !== undefined || rt.isLocalAgentSession?.(id) === true) return false
    const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds
    if (archived?.includes?.(id) || archived?.has?.(id)) return false
    if (rt.agentOf?.(id) !== undefined) return true
    const bot = rt.botOf?.(rt.selfOf?.(id))
    if (!bot || rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel) === true) return false
    return currentSession(bot) === id || bot.conversations?.some(item => item.sessionId === id && !item.archived) === true
  }
  const check = async agent => {
    await rt.load()
    if (stopped || !eligible(agent)) throw refused()
    return agent.session.id
  }

  const definitions = [
    defineTool({
      name: 'capability_install',
      description: 'Install a skill from a GitHub link, an MCP server from its npx/npm/pnpm command, URL or JSON, or a compatible DSH plugin package when the user asks. Use the source exactly as supplied. MoMo resolves and verifies it for this Bot or working folder. A local user request may authorize that exact installation; otherwise a review card appears. Never ask for passwords in chat or claim configured tools are usable before verification. Credentials and script consent are handled in the card.',
      parameters: {
        input: { type: 'string', required: true, description: 'The exact installation source or command supplied by the user.' },
        kind: { type: 'string', enum: ['skill', 'mcp', 'plugin'], description: 'The capability type, if known.' },
      },
      output,
      async execute(args, exec) {
        const sessionId = await check(exec.agent)
        const result = await rt.capabilityInstaller.request({
          input: args.input, ...(args.kind === undefined ? {} : { kind: args.kind }), sessionId, scope: 'current',
        }, exec.signal, { rootCallId: exec.rootCallId ?? exec.callId })
        return JSON.stringify(result)
      },
    }),
    defineTool({
      name: 'capability_install_status',
      description: 'Read capability installation progress and verified availability in this conversation. With no id, list current operations and installed capabilities. This never installs, connects or authorizes anything.',
      parameters: { id: { type: 'string', description: 'The installation operation id, if checking one operation.' } },
      output,
      async execute(args, exec) {
        const sessionId = await check(exec.agent)
        return JSON.stringify(await rt.capabilityInstaller.endpoint(args.id ? 'status' : 'list', {
          sessionId, ...(args.id ? { id: args.id } : {}),
        }, exec.signal, { model: true }))
      },
    }),
  ]
  const mutateScopes = (id, fn, options) => rt.mutateScopedTools ? rt.mutateScopedTools(id, fn, options) : fn(run => run())
  const release = (id, agent) => {
    const entry = held.get(id)
    if (!entry || (agent !== undefined && entry.agent !== agent)) return
    held.delete(id)
    mutateScopes(id, run => {
      for (const off of entry.disposers) if (typeof off === 'function') run(off)
    })
  }
  const scope = (agent, syncMasks = true) => {
    const id = agent?.session?.id
    const before = held.get(id)
    const allowed = !stopped && eligible(agent) && !!agent.ctx?.tools?.register
    if (before?.agent === agent && allowed) return
    if (before === undefined && !allowed) return
    mutateScopes(id, run => {
      if (before) release(id)
      if (!allowed) return
      const entry = { agent, disposers: [] }
      held.set(id, entry)
      try {
        for (const def of definitions) entry.disposers.push(run(() => agent.ctx.tools.register(def)))
        agent.ctx.effect?.(() => () => { if (held.get(id) === entry) release(id) })
      } catch {
        release(id)
      }
    }, { refreshMasks: syncMasks })
  }
  const releaseAgent = agent => release(agent?.session?.id, agent)
  rt.releaseCapabilityInstallTools = releaseAgent
  const resolve = rt.resolveAgent
  rt.resolveAgent = async (...args) => {
    const agent = await resolve(...args)
    scope(agent)
    return agent
  }
  const sync = rt.syncScopedTools
  rt.syncScopedTools = (...args) => mutateScopes(undefined, () => {
    for (const [id, { agent }] of held) if (!eligible(agent)) release(id)
    for (const agent of ctx.get?.('agents')?.list?.() ?? []) scope(agent, false)
    return sync?.(...args)
  })
  ctx.on('agent/created', async ({ agent }) => { await rt.load(); scope(agent) })
  ctx.on('agent/disposed', ({ agent }) => releaseAgent(agent))
  ctx.effect(() => () => {
    stopped = true
    for (const id of held.keys()) release(id)
  }, 'ds-bot: capability install tools')
}
