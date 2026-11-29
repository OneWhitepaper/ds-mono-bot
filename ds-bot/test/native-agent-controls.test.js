import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as CommandGoal from '@deepseek-ai/dsh-command-goal'
import Commands from '@deepseek-ai/dsh-commands'
import Goals from '@deepseek-ai/dsh-goal'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import PlanMode from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { installNativeAgentControls } from '../src/host/native-agent-controls.js'

function harness(services = {}) {
  const listeners = new Map()
  const events = []
  const executions = []
  const agent = { session: { id: 'agent', header: {} } }
  const commands = {
    find: (_agent, name) => (name === 'goal' || name === 'plan' ? { name } : undefined),
    execute: async (...args) => {
      executions.push(args)
      return { result: { kind: 'success', text: 'Ran' } }
    },
  }
  const rt = {
    ctx: {
      on: (name, callback) => listeners.set(name, callback), effect() {},
      get: name => ({ commands, agents: { get: id => id === 'agent' ? agent : undefined }, ...services })[name],
    },
    load: async () => {}, agentOf: id => id === 'agent' ? 'record' : undefined, resolveAgent: async () => agent,
    publishLocalFeed: (...event) => events.push(event),
  }
  return { rt, agent, listeners, events, executions, controls: installNativeAgentControls(rt, true) }
}

test('only ordinary MoMo sessions can execute the two native DSH commands', async () => {
  const { controls, executions, agent } = harness()
  const signal = new AbortController().signal
  await assert.rejects(controls.endpoint('command', { sessionId: 'bot', line: '/goal write docs' }, signal), { code: 'bot/refused' })
  await assert.rejects(controls.endpoint('command', { sessionId: 'agent', line: '/unrelated' }, signal), { code: 'bot/invalid' })
  assert.deepEqual(await controls.endpoint('command', { sessionId: 'agent', line: '/plan write docs' }, signal), { kind: 'success', text: 'Ran' })
  assert.deepEqual(executions, [[agent, '/plan write docs', [], signal]])
})

test('plan reviews are private to the desktop and settle only on the exact offered choice', async () => {
  const { controls, agent, events, listeners } = harness()
  const ask = listeners.get('user-questions/request')
  const pending = ask({ agent, questions: [{ id: 'review', detail: '# Plan', options: [{ label: 'Approve' }, { label: 'Keep planning' }], intent: { kind: 'plan-review', approve: 'Approve' } }] }, () => assert.fail('must answer in MoMo'))
  const { review } = await controls.endpoint('state', { sessionId: 'agent' })
  assert.equal(review.detail, '# Plan')
  assert.deepEqual(events, [['agent-controls', { sessionId: 'agent' }]])
  await assert.rejects(controls.endpoint('review', { sessionId: 'agent', id: review.id, decision: 'unexpected' }), { code: 'bot/invalid' })
  await assert.rejects(controls.endpoint('review', { sessionId: 'agent', id: review.id, decision: 'approve' }, undefined, { remote: true }), { code: 'bot/refused' })
  await controls.endpoint('review', { sessionId: 'agent', id: review.id, decision: 'revise', feedback: 'Use fixtures' })
  assert.deepEqual(await pending, { answers: [{ id: 'review', selected: ['Keep planning'], custom: 'Use fixtures' }] })
  await assert.rejects(controls.endpoint('review', { sessionId: 'agent', id: review.id, decision: 'approve' }), { code: 'bot/stale' })
})

test('ordinary questions and plans outside the desktop Agent are untouched', async () => {
  const { agent, listeners } = harness()
  const ask = listeners.get('user-questions/request')
  assert.equal(await ask({ agent, questions: [{ id: 'q', question: 'What?' }] }, () => 'other provider'), 'other provider')
  assert.equal(await ask({ agent: { session: { id: 'bot' } }, questions: [{ intent: { kind: 'plan-review' } }] }, () => 'other provider'), 'other provider')
})

test('cold sessions advertise their actual preset capabilities without waking the agent', async () => {
  let preset = 'minimal'
  let disposed = 0
  const { controls, rt } = harness({
    agents: { get: () => undefined },
    agentPresets: { compositionInventory: async () => [
      { id: 'minimal', rows: [] },
      { id: 'standard', rows: [{ moduleName: '@deepseek-ai/dsh-command-goal', enabled: true }, { moduleName: '@deepseek-ai/dsh-plan-mode', enabled: true }] },
    ] },
    sessionQuery: { observeSession: async () => ({
      header: { id: 'agent', agentPreset: preset },
      projections: { values: { goal: preset === 'standard' ? { goal: { objective: 'Keep working', phase: 'active' }, roundsStarted: 1 } : null } },
      [Symbol.dispose]: () => { disposed += 1 },
    }) },
  })
  rt.resolveAgent = () => assert.fail('opening a chat must not activate the agent')
  assert.deepEqual(await controls.endpoint('state', { sessionId: 'agent' }), { commands: [], goal: null, review: null })
  preset = 'standard'
  assert.deepEqual(await controls.endpoint('state', { sessionId: 'agent' }), {
    commands: ['goal', 'plan'], goal: { objective: 'Keep working', phase: 'active', roundsStarted: 1, activation: 'disarmed' }, review: null,
  })
  assert.equal(disposed, 2)
})

test('production Harness runs native goal commands and a complete plan review with an isolated mock model', { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'momo-native-agent-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(cwd, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Commands)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(Goals)
  await ctx.plugin(CommandGoal)
  await ctx.plugin(PlanMode, { section: 'Review the mock plan before changing anything.' })
  let calls = 0
  class MockAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }

    async *stream() {
      calls += 1
      if (calls < 3) {
        const block = { type: 'tool-call', id: `review_${calls}`, name: 'exit_plan_mode', arguments: JSON.stringify({ plan: `# Draft ${calls}\nUse fixtures.` }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        const text = 'Mock plan approved.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }
  ctx.llm.registerAdapter(['native-controls-test'], new MockAdapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const sessionId = SessionId('momo-mock-agent')
  const agent = await loop.create(sessionId, { provider: 'native-controls-test', model: 'mock', cwd })
  const notices = []
  const { endpoint } = installNativeAgentControls({
    ctx, load: async () => {}, agentOf: id => id === sessionId ? 'agent-record' : undefined,
    resolveAgent: async () => agent, publishLocalFeed: (...event) => notices.push(event),
  }, true)
  const state = () => endpoint('state', { sessionId })
  const command = line => endpoint('command', { sessionId, line })
  assert.deepEqual((await state()).commands, ['goal', 'plan'])
  assert.match((await command('/goal Keep work focused')).text, /Goal created/)
  assert.equal((await state()).goal?.objective, 'Keep work focused')
  await command('/goal pause')
  assert.equal((await state()).goal?.phase, 'paused')
  await command('/goal resume')
  assert.equal((await state()).goal?.phase, 'active')
  await command('/goal clear')
  assert.equal((await state()).goal, null)
  assert.equal(calls, 0, 'control-only commands must not send a prompt')

  await command('/plan Plan a small change')
  const waitFor = async (read, label) => {
    for (let i = 0; i < 150; i += 1) {
      const hit = await read()
      if (hit) return hit
      await delay(20)
    }
    assert.fail(label)
  }
  const first = await waitFor(async () => (await state()).review, 'the native tool did not open its first review')
  assert.match(first.detail, /# Draft 1/)
  await endpoint('review', { sessionId, id: first.id, decision: 'revise', feedback: 'Check fixture coverage' })
  const next = await waitFor(async () => (await state()).review, 'the native tool did not open its revised plan')
  assert.match(next.detail, /# Draft 2/)
  await endpoint('review', { sessionId, id: next.id, decision: 'approve' })
  await waitFor(() => agent.status === 'idle' && calls === 3, 'the approved plan did not conclude')

  const events = agent.session.snapshotEvents()
  assert.deepEqual(events.filter(event => event.type === 'plan/mode').map(event => event.data.active), [true, false])
  assert.ok(events.some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('Check fixture coverage')))
  assert.ok(events.some(event => event.type === 'command/done'))
  assert.ok(notices.every(([event, data]) => event === 'agent-controls' && Object.keys(data).join() === 'sessionId'))
})
