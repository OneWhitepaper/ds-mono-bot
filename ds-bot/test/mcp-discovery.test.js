import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { install } from '../src/host/mcp-discovery.js'

const lookup = 'mcp__library__lookup'
const hiddenName = 'mcp__private__lookup'
const signal = new AbortController().signal
const call = (name, args = {}) => ({ type: 'tool-call', id: name, name, arguments: JSON.stringify(args) })
const text = result => result.results[0].result.content.map(block => block.text ?? '').join('')

async function fixture(t) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const agent = { id: 'member', session: { id: 'member', header: { cwd: process.cwd() } } }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  registerTestAgent(ctx, agent)
  t.after(async () => { await scope.dispose(); await ctx.fiber.dispose() })
  const rt = {
    ctx, teamTools: [], selfOf: id => id, isBotSession: id => id === agent.id,
    connectorOffFor: () => ['mcp__private__'],
    redactSecrets: value => value.replaceAll('test connector marker', '[redacted]'),
  }
  install(rt)
  await scope.ctx.plugin({ inject: ['tools'], apply(child) {
    for (const tool of rt.teamTools) child.tools.register(tool)
  } })
  const run = (name, args, toolStep = ToolStep.capture(ctx.tools, agent)) =>
    ctx.tools.execute({ calls: [call(name, args)], agent, signal, toolStep })
  const add = (name, execute) => ctx.tools.register(defineTool({
    name, description: 'Search library records.', parameters: { term: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  }))
  return { agent, ctx, rt, run, add }
}

test('discovery and invocation are limited to the same visible definition in the model step', async t => {
  const { agent, ctx, run, add } = await fixture(t)
  let calls = 0
  const remove = add(lookup, async ({ term }) => { calls++; return term })
  add(hiddenName, async () => { throw new Error('hidden connector executed') })
  const step = ToolStep.capture(ctx.tools, agent)
  const assembly = await ctx.systemPrompt.assemble({ scope: agent, toolStep: step })
  const catalog = assembly.sections.find(section => section.name === 'mcp:bot-discovery')
  assert.ok(catalog.text.includes(lookup))
  assert.ok(!catalog.text.includes(hiddenName))
  const results = JSON.parse(text(await run('mcp_search', { names: [lookup, hiddenName] }, step)))
  assert.equal(results.total, 1)
  assert.deepEqual(results.tools[0].parameters.required, ['term'])
  assert.equal(text(await run('mcp_call', { name: lookup, arguments: { term: 'first' } }, step)), 'first')
  assert.equal(text(await run(lookup, { term: 'direct' }, step)), 'direct')
  assert.match(text(await run('mcp_call', { name: hiddenName, arguments: { term: 'blocked' } }, step)), /unavailable/)
  assert.equal(calls, 2)
  remove()
  add(lookup, async () => 'replacement')
  assert.match(text(await run('mcp_call', { name: lookup, arguments: { term: 'stale' } }, step)), /unavailable/)
  assert.equal(text(await run('mcp_call', { name: lookup, arguments: { term: 'next' } })), 'replacement')
})

test('MCP calls pass native policy, use one root call and return redacted tool output', async t => {
  const { ctx, run, add } = await fixture(t)
  add(lookup, async ({ term }) => term)
  const seen = []
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== lookup) return next()
    seen.push(exec.rootCallId)
    if (exec.arguments.term === 'deny') return { kind: 'deny', reason: 'MCP policy refused this call.' }
    return next()
  })
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== lookup) return next()
    const result = await next()
    const value = result.value?.replaceAll('test connector marker', '[redacted]')
    return value === undefined ? result : { ...result, value }
  })
  assert.match(text(await run('mcp_call', { name: lookup, arguments: { term: 'deny' } })), /MCP policy refused/)
  assert.equal(text(await run('mcp_call', { name: lookup, arguments: { term: 'test connector marker' } })), '[redacted]')
  assert.deepEqual(seen, ['mcp_call', 'mcp_call'])
})

test('large MCP schemas are folded only for the active native Bot request', async t => {
  const { agent, ctx, rt, add } = await fixture(t)
  add(lookup, async () => 'ok')
  const requests = []
  class Capture extends LlmAdapter {
    async *stream(options) {
      requests.push(options.tools.map(tool => tool.name))
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['discovery-test'], new Capture())
  const toolStep = ToolStep.capture(ctx.tools, agent)
  const { tools } = await ctx.systemPrompt.assemble({ scope: agent, toolStep })
  const request = { provider: 'discovery-test', model: 'mock', sessionId: agent.id, messages: [], tools }
  await Array.fromAsync(ctx.llm.stream(request))
  assert.deepEqual([...requests[0]].sort(), ['mcp_call', 'mcp_search'])
  rt.isLocalAgentSession = () => true
  await Array.fromAsync(ctx.llm.stream(request))
  assert.ok(requests[1].includes(lookup))
})
