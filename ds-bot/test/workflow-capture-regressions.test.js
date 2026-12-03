import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'
import { captureWorkflowTurn } from '../src/host/workflows/transcript.js'
import { resumeRun, startRun } from '../src/host/workflows/core/runner.js'

async function captured(actions) {
  const bots = {
    lead: { id: 'lead', name: 'Lead', sessionId: 'source' },
    kiwi: { id: 'kiwi', name: 'Kiwi' },
    rio: { id: 'rio', name: 'Rio' },
    private: { id: 'private', name: 'Private', private: true },
  }
  const agent = { status: 'idle', session: { id: 'source', header: { id: 'source', cwd: '/project' } } }
  const events = []
  const event = (type, data) => events.push({ seq: events.length + 1, type, time: events.length + 1, data })
  event('turn/start', { turn: 1 })
  event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Review the current report and save the result' }] })
  for (const [index, { name, args, output = 'Completed' }] of actions.entries()) {
    event('tool/call', { callId: `call-${index}`, name, arguments: JSON.stringify(args) })
    event('tool/result', { message: { toolCallId: `call-${index}`, content: [{ type: 'text', text: output }], isError: false } })
  }
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const rt = {
    state: { bots, agents: {}, rooms: {} },
    readOnly: () => undefined,
    botOf: id => bots[id],
    findBot: name => Object.values(bots).find(bot => bot.id === name || bot.name === name),
    resolveWork: reference => {
      const to = { WK123: 'kiwi', WK124: 'kiwi', WR123: 'rio', WP123: 'private' }[reference]
      return to ? { id: reference, work: { from: 'lead', to } } : undefined
    },
    ctx: { get: name => name === 'agents' ? { get: id => id === 'source' ? agent : undefined } : undefined },
    sessionEndpoint: async () => ({ cursor: events.at(-1).seq, records: events.map(event => ({ event })), hasMore: false }),
  }
  const context = await resolveWorkflowContext(rt, 'source')
  const turn = await captureWorkflowTurn(rt, context)
  return draftCapturedWorkflow(rt, context, turn)
}

const write = (path, content) => ({ name: 'write', args: { file_path: path, content } })

test('captured browser observations do not become manual actions and still refresh composed text', async () => {
  const example = 'The old browser session has several report tabs open. '.repeat(5)
  const { workflow } = await captured([
    { name: 'mcp__browser__agent_browser_tabs', args: { action: 'list' } },
    { name: 'mcp__browser__agent_browser_snapshot', args: {} },
    write('summary.txt', example), write('done.txt', 'Finished'),
  ])
  assert.deepEqual(workflow.steps.map(step => step.kind), ['ai', 'file', 'file'])
  assert.match(workflow.steps[0].prompt, /what you read or look at now/)
  assert.equal(workflow.steps[0].example, example)
  assert.equal(workflow.steps[1].path, 'summary.txt')
  assert.deepEqual(workflow.steps[1].content, { $step: workflow.steps[0].id })
})

test('captured browser changes retain the action arguments in their manual instructions', async () => {
  const { workflow } = await captured([
    { name: 'mcp__browser__agent_browser_check', args: { selector: '#include-tax', checked: false } },
    write('done.txt', 'Finished'),
  ])
  assert.equal(workflow.steps[0].kind, 'ai')
  assert.match(workflow.steps[0].prompt, /agent_browser_check with \{"selector":"#include-tax","checked":false\}/)
})

test('captured manual shell observations refresh later composed text instead of reusing the saved report', async () => {
  const example = 'The original report describes last week and must be refreshed from the current input. '.repeat(4)
  const { workflow } = await captured([
    { name: 'bash', args: { command: 'cat report.txt' }, output: 'A report read during the original turn' },
    write('summary.txt', example), write('done.txt', 'Finished'),
  ])
  assert.deepEqual(workflow.steps.map(step => step.kind), ['ai', 'ai', 'file', 'file'])
  assert.match(workflow.steps[1].prompt, /what you read or look at now/)
  assert.equal(workflow.steps[1].example, example)
  assert.deepEqual(workflow.steps[2].content, { $step: workflow.steps[1].id })
})

test('captured adjacent delegations share one wait and do not invent replies or review rounds', async () => {
  const { workflow, draft } = await captured([
    { name: 'delegate_work', args: { to: 'Kiwi', goal: 'Review the figures' }, output: 'Delegated work #WK123' },
    { name: 'delegate_work', args: { to: 'Rio', goal: 'Review the writing' }, output: 'Delegated work #WR123' },
    write('done.txt', 'Finished'),
  ])
  assert.deepEqual(workflow.steps.map(step => step.kind), ['delegate', 'file'])
  assert.deepEqual(workflow.steps[0].tasks.map(task => task.bot.name), ['Kiwi', 'Rio'])
  assert.equal(workflow.steps[0].review, undefined)
  assert.deepEqual(draft.steps[0].back, [])
  let saved
  const written = []
  const sent = []
  const deps = {
    exec: {
      teammates: async () => [{ id: 'kiwi', name: 'Kiwi' }, { id: 'rio', name: 'Rio' }],
      delegate: async input => {
        sent.push(input)
        return { ok: true, receipts: input.botIds.map(botId => ({ botId, name: botId, requestId: botId })) }
      },
      assignment: async id => ({ status: id === 'rio' && sent.length === 2 ? 'running' : 'completed', result: 'Current review' }),
      file: async input => { written.push(input); return { ok: true, output: input.path } },
    },
    save: state => { saved = structuredClone(state) },
    events: { started() {}, ended() {} },
  }
  const first = await startRun({ name: 'review', botId: 'lead', threadId: 'source', sha256: 'revision', workflow }, deps)
  assert.equal(first.requiresInput.type, 'teammates')
  assert.deepEqual(sent.map(input => input.botIds), [['kiwi'], ['rio']])
  assert.deepEqual(written, [])
  const waiting = await resumeRun(saved, 'back', deps)
  assert.equal(waiting.requiresInput.type, 'teammates')
  deps.exec.assignment = async () => ({ status: 'completed', result: 'Current review' })
  assert.equal((await resumeRun(saved, 'back', deps)).status, 'ok')
  assert.equal(sent.length, 2)
  assert.equal(written[0].path, 'done.txt')
})

test('capture leaves unverified and private delegation targets as manual steps', async () => {
  for (const [to, output] of [['Kiwi', 'Delegated work #UNKNOWN'], ['Private', 'Delegated work #WP123']]) {
    const { workflow } = await captured([{ name: 'delegate_work', args: { to, goal: 'Review the report' }, output }, write('done.txt', 'Finished')])
    assert.deepEqual(workflow.steps.map(step => step.kind), ['ai', 'file'])
  }
})

test('capture keeps distinct same-teammate requests instead of dropping the second goal', async () => {
  const { workflow } = await captured([
    { name: 'delegate_work', args: { to: 'Kiwi', goal: 'Review the figures' }, output: 'Delegated work #WK123' },
    { name: 'delegate_work', args: { to: 'Kiwi', goal: 'Review the writing separately' }, output: 'Delegated work #WK124' },
    write('done.txt', 'Finished'),
  ])
  assert.deepEqual(workflow.steps.map(step => step.kind), ['delegate', 'delegate', 'file'])
  assert.equal(workflow.steps[0].tasks[0].message, 'Review the figures')
  assert.equal(workflow.steps[1].tasks[0].message, 'Review the writing separately')
})
