import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveWorkflowContext } from '../src/host/workflows/context.js'
import { captureWorkflowTurn } from '../src/host/workflows/transcript.js'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'

const text = value => [{ type: 'text', text: value }]
const event = (seq, type, data) => ({ seq, time: seq * 100, type, data })
const call = (seq, id, name, args) => event(seq, 'tool/call', { callId: id, name, arguments: JSON.stringify(args) })
const result = (seq, id, isError = false) => event(seq, 'tool/result', { message: { source: { callId: id }, content: text(isError ? 'File not found: required.txt' : 'Completed'), isError } })
const end = seq => event(seq, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
const correction = () => [
  event(1, 'turn/start', { turn: 4 }),
  event(2, 'user/message', { source: { kind: 'user' }, content: text('Repair the missing prerequisite and retry the saved workflow') }),
  call(3, 'workflow', 'run_workflow', { id: 'fixture-workflow' }), result(4, 'workflow'),
  call(5, 'missing', 'read', { file_path: 'required.txt' }), result(6, 'missing', true),
  call(7, 'setup', 'write', { file_path: 'required.txt', content: 'QA-SETUP' }), result(8, 'setup'),
  call(9, 'resume', 'run_workflow', { resume: 'fixture-one-use-resume', verified: true, action: 'retry' }), result(10, 'resume'),
  end(11),
]

function runtime(events) {
  const session = { id: 'source', header: { id: 'source', cwd: '/project' } }
  const agent = { status: 'idle', session }
  return {
    state: { bots: { owner: { id: 'owner', name: 'Owner', sessionId: 'source' } }, agents: {}, rooms: {} },
    readOnly: () => undefined,
    ctx: { get: name => name === 'agents' ? { get: id => id === 'source' ? agent : undefined } : undefined },
    sessionEndpoint: async () => ({ cursor: events.at(-1).seq, records: events.map(event => ({ event })), hasMore: false }),
  }
}

async function capture(events, options = { fromSeq: 5, toSeq: 9 }) {
  const rt = runtime(events)
  const context = await resolveWorkflowContext(rt, 'source')
  const captured = await captureWorkflowTurn(rt, context, options)
  return { rt, context, captured }
}

test('a bounded learning correction omits a complete failed local read and keeps the verified repair', async () => {
  const events = correction()
  const before = structuredClone(events)
  const { rt, context, captured } = await capture(events)
  assert.deepEqual(captured.messages.filter(message => message.tool).map(message => message.tool.itemId), ['setup'])
  const { workflow } = draftCapturedWorkflow(rt, context, captured)
  assert.equal(workflow.steps.length, 1)
  assert.equal(workflow.steps[0].kind, 'file')
  assert.equal(workflow.steps[0].path, 'required.txt')
  assert.equal(workflow.steps[0].content, 'QA-SETUP')
  assert.deepEqual(captured.fragment, { fromSeq: 5, toSeq: 9 })
  assert.equal(captured.turn, 4)
  assert.equal(captured.firstSeq, 1)
  assert.equal(captured.lastSeq, 11)
  assert.deepEqual(events, before, 'source transcript and provenance are unchanged')
})

test('ordinary full-turn capture remains strict about a failed read', async () => {
  await assert.rejects(capture(correction(), {}), { code: 'workflow/incomplete-calls' })
  await assert.rejects(capture(correction(), { startedAfter: 0 }), { code: 'workflow/incomplete-calls' })
})

test('a failed local read alone cannot become learned corrective actions', async () => {
  const events = correction().slice(0, 6)
  events.push(end(7))
  await assert.rejects(capture(events, { fromSeq: 5, toSeq: 7 }), { code: 'workflow/no-actions' })
})

for (const name of ['write', 'bash', 'custom_tool', 'read_file']) test(`bounded learning still refuses a failed ${name}`, async () => {
  const events = correction()
  events[4] = call(5, 'missing', name, name === 'bash' ? { command: 'cat required.txt' } : { file_path: 'required.txt' })
  await assert.rejects(capture(events), { code: 'workflow/incomplete-calls' })
})

test('failed-read omission still validates its local file path', async () => {
  const events = correction()
  events[4] = call(5, 'missing', 'read', { file_path: '../outside.txt' })
  await assert.rejects(capture(events), { code: 'workflow/scope-changed' })
  events[4] = call(5, 'missing', 'read', {})
  await assert.rejects(capture(events), { code: 'workflow/incomplete-calls' })
})

for (const invalid of ['missing', 'duplicate', 'straddled']) test(`bounded learning refuses ${invalid} failed-read pairing`, async () => {
  const events = correction()
  if (invalid === 'missing') events[5] = event(6, 'assistant/message', { message: { content: text('No completed read result') } })
  if (invalid === 'duplicate') events[7] = result(8, 'missing', true)
  const bounds = invalid === 'straddled' ? { fromSeq: 5, toSeq: 6 } : undefined
  await assert.rejects(capture(events, bounds), { code: 'workflow/incomplete-calls' })
})

test('bounded learning keeps complete successful PTC ancestors while omitting their failed read leaf', async () => {
  const events = correction()
  events[2] = call(3, 'program', 'run_code', { code: 'Fixture public tool dispatch' })
  events[3] = event(4, 'assistant/message', { message: { content: text('Checking the missing prerequisite') } })
  events[4] = event(5, 'tool/ptc-dispatch-start', { parentCallId: 'program', subCallId: 'missing', name: 'read', arguments: { file_path: 'required.txt' } })
  events[5] = event(6, 'tool/ptc-dispatch', { parentCallId: 'program', subCallId: 'missing', name: 'read', content: text('File not found'), isError: true })
  events[6] = event(7, 'tool/ptc-dispatch-start', { parentCallId: 'program', subCallId: 'setup', name: 'write', arguments: { file_path: 'required.txt', content: 'QA-SETUP' } })
  events[7] = event(8, 'tool/ptc-dispatch', { parentCallId: 'program', subCallId: 'setup', name: 'write', content: text('Written'), isError: false })
  events[8] = event(9, 'assistant/message', { message: { content: text('The corrected workflow completed') } })
  events[9] = result(10, 'program')
  const { captured } = await capture(events)
  assert.deepEqual(captured.messages.filter(message => message.tool).map(message => message.tool.itemId), ['setup'])
  events[9] = result(10, 'program', true)
  await assert.rejects(capture(events), { code: 'workflow/incomplete-calls' })
  events[9] = event(10, 'assistant/message', { message: { content: text('Missing parent result') } })
  await assert.rejects(capture(events), { code: 'workflow/incomplete-calls' })
})
