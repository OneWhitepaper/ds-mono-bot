import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { redactDeep } from './secrets.js'
import { inlineToolSchemaRefs } from './tool-schema.js'

const MCP_NAME = /^mcp__([a-zA-Z0-9_-]+?)__[a-zA-Z0-9_.-]+$/u
const helpers = new Set(['mcp_search', 'mcp_call'])
const maxArguments = 65_536
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const localDispatch = tool => tool.host === 'independent' || tool.host === 'explicit' || tool.resolveHost === undefined
const rawServer = tool => MCP_NAME.exec(tool.name)?.[1]
const helperError = () => new Error('This MCP tool is unavailable for the current Bot and model step. Use mcp_search to check.')

export function install(rt) {
  const { ctx } = rt
  if (rt.config?.mcpDiscovery === false || typeof ctx.tools?.getAll !== 'function' || typeof ctx.systemPrompt?.section !== 'function') return
  const active = new WeakMap()
  const eligible = id => rt.isBotSession?.(id) === true && !rt.isLocalAgentSession?.(id)
  const sanitize = (id, value) => {
    const clean = rt.redactSecrets ? redactDeep(value, rt.redactSecrets) : value
    return rt.redactGroupVault?.(id, clean) ?? clean
  }
  const visible = (id, name) => {
    const botId = rt.selfOf?.(id)
    return eligible(id) && !rt.hiddenToolsFor?.(id)?.has(name) && !rt.isPluginToolBlockedForBot?.(botId, name)
      && !(rt.connectorOffFor?.(botId) ?? []).some(prefix => prefix && name.startsWith(prefix))
  }

  function toolSet(agent, step) {
    const id = agent?.session?.id
    if (!eligible(id) || (step && step.agent !== agent)) return []
    const tools = ctx.tools.getAll(agent)
    if (tools.some(tool => tool.name === 'run_code')) return []
    if (![...helpers].every(name => tools.some(tool => tool.name === name && admitted(tool, step) && visible(id, name)))) return []
    return tools.filter(tool => rawServer(tool) && localDispatch(tool) && visible(id, tool.name) && admitted(tool, step))
  }

  function admitted(tool, step) {
    return step === undefined || step.declares(tool)
  }

  function available(agent, step) {
    try { return toolSet(agent, step) } catch { return [] }
  }

  const pipeline = new ToolExecutionPipeline(ctx, {
    get: (name, agent, step) => {
      if (!agent || !step || !MCP_NAME.test(name) || !visible(agent.session?.id, name)) return undefined
      const definition = ctx.tools.get(name, agent)
      return definition && localDispatch(definition) && step.declares(definition) ? definition : undefined
    },
  })

  rt.teamTools.push(defineTool({
    name: 'mcp_search',
    description: 'Find MCP tools available to this Bot. Search by server or keyword, or request complete argument schemas by exact tool names.',
    parameters: {
      query: { type: 'string' },
      server: { type: 'string' },
      names: { type: 'array', items: { type: 'string' } },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const id = exec.agent?.session?.id
      const query = bounded(args.query, 160).toLowerCase().split(/\s+/u).filter(Boolean)
      const server = bounded(args.server, 64).toLowerCase()
      const wanted = new Set((args.names ?? []).slice(0, 8))
      const matches = available(exec.agent, exec.toolStep).filter(tool => {
        if (wanted.size && !wanted.has(tool.name)) return false
        if (server && rawServer(tool).toLowerCase() !== server) return false
        const searchable = `${tool.name} ${bounded(tool.description, 2000)}`.toLowerCase()
        return query.every(word => searchable.includes(word))
      }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      const text = 'No matching MCP tools.'
      if (matches.length > 0) {
        const rows = matches.slice(0, 20).map(tool => {
          const row = { name: tool.name, description: bounded(tool.description, 180) }
          if (!wanted.size) return row
          const parameters = inlineToolSchemaRefs(tool.parameters)
          const length = JSON.stringify(parameters)?.length ?? 0
          return length <= 8192 ? { ...row, parameters } : { ...row, note: 'The argument schema is too large to show here.' }
        })
        return JSON.stringify(sanitize(id, { tools: rows, total: matches.length }))
      }
      return sanitize(id, text)
    },
  }), defineTool({
    name: 'mcp_call',
    description: 'Invoke a visible MCP tool by its exact name. Use mcp_search by name to get its argument schema.',
    parameters: {
      name: { type: 'string', required: true },
      arguments: { type: 'object', additionalProperties: true },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => value.content,
    },
    async execute(args, exec) {
      const id = exec.agent?.session?.id
      if (!exec.toolStep || !available(exec.agent, exec.toolStep).some(tool => tool.name === args.name)) throw helperError()
      const callArgs = args.arguments ?? {}
      if (Buffer.byteLength(JSON.stringify(callArgs)) > maxArguments) throw new Error('The MCP arguments are too large.')
      const pending = await pipeline.prepare({
        name: args.name, arguments: callArgs, agent: exec.agent, signal: exec.signal, toolStep: exec.toolStep,
        callId: `${exec.callId}:mcp`, rootCallId: exec.rootCallId,
        parent: { token: exec.token, host: exec.host },
      })
      const dispatched = pending.kind === 'dispatch' ? await pipeline.dispatch(pending.exec) : pending
      const result = await pipeline.complete(pending.exec, dispatched)
      for (const context of result.additionalContexts ?? []) exec.deferContext(context)
      if (result.isError) {
        const message = sanitize(id, bounded(result.error?.message, 2000) || 'The MCP tool failed.')
        const code = result.error?.info?.code
        if (typeof code === 'string') throw new HarnessError(message, code)
        throw new Error(message)
      }
      if (result.concludesTurn) exec.concludeTurn()
      return { content: result.content }
    },
  }))

  ctx.systemPrompt.section({
    name: 'mcp:bot-discovery',
    order: ctx.systemPrompt.getSectionOrder?.('MCP_SERVERS') ?? 3100,
    interpolate: false,
    text: (context) => {
      const agent = context.toolStep?.agent ?? context.agent ?? context.scope
      const tools = available(agent, context.toolStep)
      if (context.toolStep) active.set(agent, new Set(tools.map(tool => tool.name)))
      if (tools.length === 0) return ''
      const names = tools.map(tool => tool.name).sort().slice(0, 28).join(', ')
      return sanitize(agent.session.id, 'Use mcp_search to find MCP tools and inspect their schemas, and mcp_call to invoke them. Available: ' + names
        + (tools.length > 28 ? '. Search to see more.' : '.'))
    },
  })

  ctx.on('llm/stream', function foldMcpSchemas(options, next) {
    if (rt.isCacheAffinityRewritten?.(options) || !Array.isArray(options.tools) || !eligible(options.sessionId)) return next()
    const agent = ctx.get?.('agents')?.get?.(options.sessionId)
    const listed = agent && active.get(agent)
    const names = new Set(options.tools.map(tool => tool.name))
    const fold = listed?.size > 0 && !names.has('run_code') && [...helpers].every(name => names.has(name))
    const tools = options.tools.filter(tool => fold ? !listed.has(tool.name) : !helpers.has(tool.name))
    return tools.length === options.tools.length ? next() : ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, tools }))
  })
}
