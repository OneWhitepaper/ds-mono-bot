import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/capability-install-tools.js'

function fixture() {
  const agents = new Map()
  const events = new Map()
  const effects = []
  const calls = []
  const bot = { id: 'writer', sessionId: 'bot-chat', conversations: [{ sessionId: 'bot-project' }] }
  const rt = {
    state: { bots: { writer: bot } },
    ctx: {
      get: name => name === 'agents' ? { list: () => [...agents.values()] } : undefined,
      on: (name, fn) => { events.set(name, fn); return () => {} },
      effect: fn => { const off = fn(); if (off) effects.push(off) },
    },
    load: async () => {},
    selfOf: id => id.startsWith('bot-') || id === 'task' ? 'writer' : undefined,
    botOf: id => id === 'writer' ? bot : undefined,
    agentOf: id => ['agent-chat', 'child'].includes(id) ? { id: 'ordinary' } : undefined,
    chatOwners: new Map([['bot-chat', 'writer'], ['bot-project', 'writer'], ['task', 'writer']]),
    roomOwners: new Map([['room', 'room']]), groupOwners: new Map(),
    pastOwners: new Map([['past', {}]]), taskOwners: new Map([['task', {}]]),
    roomOf: id => id === 'room' ? {} : undefined,
    isLocalAgentSession: id => id === 'bot-cli',
    async resolveAgent(id) {
      const agent = agents.get(id)
      rt.scopeCapabilityInstallTools(agent)
      return agent
    },
    syncScopedTools() { rt.syncCapabilityInstallTools() },
    capabilityInstaller: {
      request: async (...args) => { calls.push(['request', ...args]); return { id: 'plan', status: 'review' } },
      endpoint: async (...args) => { calls.push(['endpoint', ...args]); return { operations: [] } },
    },
  }
  for (const id of ['bot-chat', 'bot-project', 'bot-cli', 'agent-chat', 'task', 'past', 'room', 'foreign', 'child']) {
    const tools = new Map()
    agents.set(id, { id, session: { id, header: id === 'child' ? { origin: 'subagent' } : {} }, ctx: {
      tools: { register: def => { tools.set(def.name, def); return () => tools.delete(def.name) } },
      effect: () => {},
    }, tools })
  }
  install(rt)
  return { rt, agents, events, effects, calls }
}

test('installation tools are scoped to owned foreground model Bot and ordinary Agent sessions', async () => {
  const { rt, agents, effects } = fixture()
  for (const id of agents.keys()) await rt.resolveAgent(id)
  for (const id of ['bot-chat', 'bot-project', 'agent-chat']) {
    assert.deepEqual([...agents.get(id).tools.keys()].sort(), ['capability_install', 'capability_install_status'])
  }
  for (const id of ['bot-cli', 'task', 'past', 'room', 'foreign', 'child']) assert.equal(agents.get(id).tools.size, 0, id)
  for (const dispose of effects) dispose()
  assert.equal(agents.get('agent-chat').tools.size, 0)
})

test('model install requests bind the actual executing session and cannot forward confirmation, credentials or broader scope', async () => {
  const { rt, agents, calls } = fixture()
  const agent = await rt.resolveAgent('agent-chat')
  const signal = new AbortController().signal
  const result = await agent.tools.get('capability_install').execute({
    input: 'npx -y @example/mcp@1.0.0', kind: 'mcp', sessionId: 'bot-chat', scope: 'shared', confirmed: true,
    credentials: { token: 'private' }, buildApproval: 'forged',
  }, { agent, signal, rootCallId: 'actual-call' })
  assert.match(result, /review/)
  assert.deepEqual(calls, [['request', { input: 'npx -y @example/mcp@1.0.0', kind: 'mcp', sessionId: 'agent-chat', scope: 'current' }, signal, { rootCallId: 'actual-call' }]])
  agents.delete('agent-chat')
})

test('status tools only inspect plans in their own current session', async () => {
  const { rt, calls } = fixture()
  const agent = await rt.resolveAgent('bot-project')
  const signal = new AbortController().signal
  await agent.tools.get('capability_install_status').execute({ id: 'plan', sessionId: 'agent-chat', confirmed: true }, { agent, signal })
  assert.deepEqual(calls, [['endpoint', 'status', { sessionId: 'bot-project', id: 'plan' }, signal, { model: true }]])
})

test('saved ownership changes revoke scoped tools and stale definitions refuse execution', async () => {
  const { rt, agents, calls } = fixture()
  const agent = await rt.resolveAgent('bot-chat')
  const tool = agent.tools.get('capability_install')
  rt.taskOwners.set('bot-chat', {})
  rt.syncScopedTools()
  assert.equal(agents.get('bot-chat').tools.size, 0)
  await assert.rejects(tool.execute({ input: 'npx example' }, { agent }), /foreground|conversation/i)
  assert.deepEqual(calls, [])
})

test('a temporarily unavailable tool scope does not break Agent resolution and is retried later', async () => {
  const { rt, agents } = fixture()
  const agent = agents.get('agent-chat')
  const register = agent.ctx.tools.register
  agent.ctx.tools.register = () => { throw new Error('Scope initializing') }
  assert.equal(await rt.resolveAgent('agent-chat'), agent)
  assert.equal(agent.tools.size, 0)
  agent.ctx.tools.register = register
  await rt.resolveAgent('agent-chat')
  assert.equal(agent.tools.size, 2)
})


test('the initial Bot session receives the installer before storing a separate session ID', async () => {
  const { rt, agents } = fixture()
  const initial = agents.get('bot-chat')
  delete rt.state.bots.writer.sessionId
  rt.state.bots.writer.id = 'bot-chat'
  await rt.resolveAgent('bot-chat')
  assert.deepEqual([...initial.tools.keys()].sort(), ['capability_install', 'capability_install_status'])
})
