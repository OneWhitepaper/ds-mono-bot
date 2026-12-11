import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildAgentTurnSections } from '../ui/src/agent-turn-presentation.js'

const assistant = (key, turn, step, text = '', reasoning = '') => ({
  kind: 'assistant', key, turn, step, texts: text ? [text] : [], images: [], reasoning, activity: [],
})
const event = (type, seq, turn, time, reason) => ({
  type, seq, time, data: { turn, ...(reason ? { reason: { kind: reason } } : {}) },
})
const facts = (reason = 'completed', turn = 1) => [
  event('turn/start', 2, turn, 1_000), event('turn/end', 20, turn, 2_370, reason),
]
const flatten = sections => sections.flatMap(section => section.kind === 'turn' ? section.items : [section])
const planSections = [{ name: 'plan', state: 'active', order: 100, contentIndex: 0 }]
const systemEvent = (seq, text, { sections, source = {}, surfaceOp = 'append', turn = 1 } = {}) => ({
  type: 'system/message', seq, time: seq * 1000, surfaceOp,
  data: { turn, step: seq, message: {
    source: { kind: 'system-prompt', ...source, ...(sections === undefined ? {} : { sections }) },
    content: text === '' ? [] : [{ type: 'text', text }],
  } },
})
const systemRow = event => ({
  kind: 'context', key: `context:${event.seq}`, seq: event.seq, turn: event.data.turn,
  source: event.data.message.source, content: event.data.message.content,
})
const replacement = (seq, startSeq, endSeq) => ({
  type: 'user/message', seq, surfaceOp: { op: 'replace', startSeq, endSeq }, data: { source: { kind: 'user' }, content: [] },
})
const visibleSystemSeqs = events => flatten(buildAgentTurnSections({
  committed: events.filter(event => event.type === 'system/message').map(systemRow), events,
})).filter(item => item.row.source?.kind === 'system-prompt').map(item => item.row.seq)

test('Agent process items preserve sequence and distinguish same-step commentary from an answer', () => {
  const rows = [
    { kind: 'user', key: 'user:1', texts: ['Investigate'] },
    { kind: 'context', key: 'context:3', turn: 1 },
    assistant('assistant:4', 1, 1, 'I will inspect the file.', 'First, inspect.'),
    { kind: 'tool', key: 'call:read', toolName: 'read_file', turn: 1, step: 1, phase: 'result' },
    assistant('assistant:7', 1, 2, 'The implementation is correct.', 'Compare the output.'),
    { kind: 'turn-tail', key: 'turn-tail:1', turn: 1 },
  ]
  const sections = buildAgentTurnSections({ committed: rows, events: facts(), sessionId: 'one' })
  assert.equal(sections[0].row, rows[0])
  assert.equal(sections[1].kind, 'turn')
  assert.deepEqual(sections[1].items.map(item => [item.key, item.mode, item.process]), [
    ['context:3', 'full', true],
    ['assistant:4:reasoning', 'reasoning', true],
    ['assistant:4:reply', 'reply', true],
    ['call:read', 'full', true],
    ['assistant:7:reasoning', 'reasoning', true],
    ['assistant:7:reply', 'reply', false],
    ['turn-tail:1', 'full', false],
  ])
  assert.equal(sections[1].status, 'completed')
  assert.equal(sections[1].durationMs, 1_370)
  assert.equal(sections[1].hasProcess, true)
  assert.equal(sections[1].alwaysOpen, false)
})

test('Agent never infers that an answer is commentary across user-facing boundaries or unknown steps', () => {
  const tool = { kind: 'tool', key: 'call:tool', toolName: 'read_file', phase: 'result', turn: 1, step: 2 }
  const closed = { ...assistant('assistant:closed', 1, 2, 'The confirmed answer.'), isClosingReply: true }
  const partial = assistant('assistant:partial', 1, 2, 'One finding is available.')
  const differentStep = assistant('assistant:earlier', 1, 1, 'A separate response.')
  const noStep = assistant('assistant:no-step', 1, undefined, 'A response from an earlier page.')
  const image = { ...assistant('assistant:image', 1, 2, 'Here is an image.'), images: [{ url: 'local-result' }] }
  const replyIsVisible = (reply, boundary) => {
    const committed = [reply, ...(boundary ? [boundary] : []), tool]
    const items = flatten(buildAgentTurnSections({ committed, events: facts('error') }))
    assert.equal(items.find(item => item.row === reply && item.mode === 'reply')?.process, false)
  }
  for (const reply of [closed, differentStep, noStep, image]) replyIsVisible(reply)
  for (const boundary of [
    { kind: 'user', key: 'user:input', turn: 1 },
    { kind: 'answer', key: 'answer:input', turn: 1 },
    { kind: 'deliverables', key: 'deliverables:files', turn: 1 },
    { kind: 'model-retry', key: 'retry:model', turn: 1 },
    { kind: 'tool', key: 'call:question', toolName: 'ask_user_question', phase: 'start', turn: 1, step: 2 },
  ]) replyIsVisible(partial, boundary)
})

test('row references remain immutable and final images stay in the visible reply', () => {
  const row = Object.freeze({ ...assistant('assistant:3', 1, 1, '', 'Inspect the result.'), images: Object.freeze([{ url: 'local-result' }]) })
  const rows = Object.freeze([row])
  const sections = buildAgentTurnSections({ committed: rows, events: Object.freeze(facts()) })
  assert.equal(sections[0].items.length, 2)
  assert.ok(sections[0].items.every(item => item.row === row))
  assert.deepEqual(sections[0].items.map(item => item.mode), ['reasoning', 'reply'])
  assert.equal(row.images[0].url, 'local-result')
  assert.equal(row.reasoning, 'Inspect the result.')
})

test('live tools keep their parent and key when their durable result commits', () => {
  const context = { kind: 'context', key: 'context:3', turn: 1 }
  const liveTool = { kind: 'tool', key: 'call:stable', turn: 1, step: 1, phase: 'preparing' }
  const committedTool = { ...liveTool, phase: 'result' }
  const events = [event('turn/start', 2, 1, 1_000)]
  const before = buildAgentTurnSections({ committed: [context], live: [liveTool], events, sessionId: 'stable', running: true })
  const after = buildAgentTurnSections({ committed: [context, committedTool], events, sessionId: 'stable', running: true })
  assert.equal(before[0].key, after[0].key)
  assert.equal(before[0].items[1].key, after[0].items[1].key)
  assert.equal(before[0].status, 'running')
  assert.equal(before[0].alwaysOpen, true)
})

test('interleaved input and answers stay in position and keep all affected process segments open', () => {
  const first = assistant('assistant:3', 1, 1, 'Please confirm.', 'Need confirmation.')
  const input = { kind: 'user', key: 'user:4', seq: 4, turn: 1, texts: ['Proceed'] }
  const tool = { kind: 'tool', key: 'call:write', turn: 1, step: 2 }
  const answer = { kind: 'answer', key: 'answer:6', seq: 6, turn: 1 }
  const last = assistant('assistant:7', 1, 3, 'Done.')
  const sections = buildAgentTurnSections({ committed: [first, input, tool, answer, last], events: facts() })
  assert.deepEqual(sections.map(section => section.kind), ['turn', 'row', 'turn', 'row', 'turn'])
  assert.equal(sections[1].row, input)
  assert.equal(sections[3].row, answer)
  assert.ok(sections.filter(section => section.kind === 'turn').every(section => section.alwaysOpen))
  assert.deepEqual(sections.filter(section => section.kind === 'turn').map(section => section.showHeader), [true, false, false])
  assert.equal(new Set(sections.map(section => section.key)).size, sections.length)
  assert.deepEqual(flatten(sections).filter(item => item.mode !== 'reasoning').map(item => item.row), [first, input, tool, answer, last])
})

test('an opening user message recorded after turn/start still permits completed process folding', () => {
  const input = { kind: 'user', key: 'user:1', seq: 1, turn: 1, texts: ['Hello'] }
  const sections = buildAgentTurnSections({
    committed: [input, { kind: 'context', key: 'context:2', turn: 1 }, assistant('assistant:3', 1, 1, 'Hi.')],
    events: [event('turn/start', 0, 1, 1_000), event('turn/end', 4, 1, 2_000, 'completed')],
  })
  assert.equal(sections[0].row, input)
  assert.equal(sections[1].status, 'completed')
  assert.equal(sections[1].alwaysOpen, false)
})

test('a complete system prompt after turn/start stays out of Chat without changing its raw event or row', () => {
  const raw = systemEvent(1, 'Complete model instructions.', { sections: planSections, source: { reset: true }, turn: 0 })
  const system = Object.freeze(systemRow(raw))
  const input = { kind: 'user', key: 'user:2', seq: 2, turn: 0, texts: ['Hello'] }
  const context = { kind: 'context', key: 'context:3', seq: 3, turn: 0, source: { kind: 'runtime-context' } }
  const reply = assistant('assistant:4', 0, 0, 'Hello there.')
  const sections = buildAgentTurnSections({
    committed: [system, input, context, reply],
    events: [event('turn/start', 0, 0, 1_000), raw, event('turn/end', 5, 0, 2_000, 'completed')],
  })
  assert.deepEqual(sections.map(section => section.kind), ['row', 'turn'])
  assert.equal(sections[0].row, input)
  assert.deepEqual(sections[1].items.map(item => item.row), [context, reply])
  assert.equal(sections[1].alwaysOpen, false)
  assert.equal(sections[1].status, 'completed')
  assert.equal(system.content[0].text, 'Complete model instructions.')
  assert.equal(raw.data.message.source.reset, true)
})

test('only validated section-attributed append updates with a retained nonempty system baseline enter Chat', () => {
  const initial = systemEvent(1, 'Initial prompt.', { sections: planSections, source: { reset: true } })
  const whole = systemEvent(2, 'Unsectioned prompt append.')
  const update = systemEvent(3, 'Plan changed.', { sections: planSections })
  const retired = systemEvent(4, '', { sections: [{ name: 'plan', state: 'retired' }] })
  const malformed = systemEvent(5, 'Malformed section metadata.', { sections: [{ name: 'plan' }] })
  const unknownSource = systemEvent(6, 'Unknown source.', { sections: planSections, source: { kind: undefined } })
  const events = [initial, whole, update, retired, malformed, unknownSource]
  assert.deepEqual(visibleSystemSeqs(events), [3, 4])
  const unknownRows = flatten(buildAgentTurnSections({ committed: [systemRow(unknownSource)], events: [initial, unknownSource] }))
  assert.equal(unknownRows.length, 0, 'an unrecognized raw system source cannot escape prompt filtering as an opaque context row')
  assert.deepEqual(visibleSystemSeqs([update]), [], 'a page-limited initial sectioned node is not an in-history update')
  assert.deepEqual(visibleSystemSeqs([systemEvent(0, ''), update]), [], 'an empty predecessor does not establish a prompt')
  const absent = buildAgentTurnSections({ committed: [systemRow(update)] })
  assert.equal(absent.length, 0, 'missing raw public events cannot prove an update')
})

test('visible in-history system updates retain their original position outside foldable process items', () => {
  const initial = systemEvent(1, 'Initial prompt.')
  const update = systemEvent(4, 'Plan changed.', { sections: planSections })
  const before = assistant('assistant:3', 1, 1, 'First answer.')
  const after = assistant('assistant:5', 1, 2, 'Second answer.')
  const updateRow = systemRow(update)
  const sections = buildAgentTurnSections({ committed: [before, updateRow, after], events: [initial, update, ...facts()] })
  assert.deepEqual(sections.map(section => section.kind), ['turn', 'row', 'turn'])
  assert.equal(sections[1].row, updateRow)
  assert.equal(sections[1].process, false)
  assert.deepEqual(sections.filter(section => section.kind === 'turn').map(section => section.showHeader), [true, false])
})

test('surface replacements retire prompt baselines and inherit positions across chained replacements', () => {
  const initial = systemEvent(1, 'A')
  const second = systemEvent(4, 'B')
  const third = systemEvent(6, 'C')
  const rewrite = systemEvent(8, 'New A', { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } })
  const afterRewrite = systemEvent(9, 'Visible update.', { sections: planSections })
  assert.deepEqual(visibleSystemSeqs([initial, rewrite, afterRewrite]), [9])
  const compacted = [initial, replacement(7, 1, 1), systemEvent(9, 'First prompt after compaction.', { sections: planSections })]
  assert.deepEqual(visibleSystemSeqs(compacted), [], 'compacting away every nonempty system node removes the update baseline')
  const chain = [initial, second, third, rewrite, replacement(9, 3, 5), replacement(10, 9, 6),
    replacement(11, 8, 8), systemEvent(12, 'Fresh prompt.', { sections: planSections })]
  assert.deepEqual(visibleSystemSeqs(chain), [], 'replacement 9 inherits position 3 before chronological endpoint 6')
})

test('missing replacement prefixes suppress guessed updates until older history resolves their surface order', () => {
  const prefix = [systemEvent(1, 'A'), systemEvent(3, 'B'), systemEvent(5, 'New A', { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } })]
  const tail = [systemEvent(6, 'New B', { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } }),
    systemEvent(7, 'Newer A', { surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 } }),
    systemEvent(8, 'Known update.', { sections: planSections })]
  assert.deepEqual(visibleSystemSeqs(tail), [])
  assert.deepEqual(visibleSystemSeqs([...prefix, ...tail]), [8])
  assert.deepEqual(visibleSystemSeqs([systemEvent(8, 'B'), replacement(12, 5, 9), systemEvent(13, 'Uncertain update.', { sections: planSections })]), [])
})

test('an opening input precedes only its contiguous same-turn context prefix while preserving context order', () => {
  const first = { kind: 'context', key: 'context:first', turn: 1, source: { kind: 'runtime-context' } }
  const second = { kind: 'context', key: 'context:second', turn: 1, source: { kind: 'time-context' } }
  const input = { kind: 'user', key: 'user:opening', turn: 1, texts: ['Hello'] }
  const reply = assistant('assistant:4', 1, 1, 'Hello there.')
  const sections = buildAgentTurnSections({ committed: [first, second, input, reply], events: facts() })
  assert.equal(sections[0].row, input)
  assert.deepEqual(sections[1].items.map(item => item.row), [first, second, reply])
  assert.equal(sections[1].alwaysOpen, false)
  assert.deepEqual([first, second, input, reply].map(row => row.key), ['context:first', 'context:second', 'user:opening', 'assistant:4'])
})

test('opening-context ordering never crosses unknown rows, history gaps, answers, real process, retries or other turns', () => {
  const context = { kind: 'context', key: 'context:prefix', turn: 1 }
  const input = { kind: 'user', key: 'user:opening', turn: 1, texts: ['Hello'] }
  const barriers = [
    { kind: 'event', key: 'event:unknown' }, { kind: 'part-start', key: 'part:gap' },
    { kind: 'answer', key: 'answer:card', turn: 1 }, { kind: 'tool', key: 'call:real', turn: 1 },
    assistant('assistant:real', 1, 1, 'Already started.'), { kind: 'model-retry', key: 'retry:real', turn: 1 },
    { kind: 'context', key: 'context:other-turn', turn: 2 },
  ]
  for (const barrier of barriers) {
    const rows = [context, barrier, input]
    const ordered = flatten(buildAgentTurnSections({ committed: rows, events: facts() })).filter(item => item.mode !== 'reasoning').map(item => item.row)
    assert.deepEqual(ordered, rows, barrier.kind)
  }
  const incomplete = flatten(buildAgentTurnSections({ committed: [context, input] })).map(item => item.row)
  assert.deepEqual(incomplete, [context, input], 'a missing real turn/start never permits opening-input inference')
  const afterEvidence = [assistant('assistant:began', 1, 1, 'Working.'), context, input]
  assert.deepEqual(flatten(buildAgentTurnSections({ committed: afterEvidence, events: facts() })).map(item => item.row), afterEvidence)
})

test('legacy assistant extensions receive each complete row once outside the folded process', () => {
  const context = { kind: 'context', key: 'context:3', turn: 1 }
  const reply = assistant('assistant:4', 1, 1, 'Visible extension reply.', 'Extension-owned reasoning.')
  const sections = buildAgentTurnSections({ committed: [context, reply], events: facts(), customAssistant: true })
  assert.deepEqual(sections[0].items.map(item => [item.key, item.mode, item.process]), [
    ['context:3', 'full', true], ['assistant:4', 'full', false],
  ])
  assert.equal(sections[0].items[1].row, reply)
  assert.equal(sections[0].alwaysOpen, false)
  const unknown = { ...reply, turn: undefined }
  const outside = buildAgentTurnSections({ committed: [unknown], customAssistant: true })
  assert.equal(outside.length, 1)
  assert.equal(outside[0].row, unknown)
  assert.equal(outside[0].key, reply.key)
  assert.equal(outside[0].mode, 'full')
})

test('an assistant without a turn keeps matching split keys and both its reasoning and body', () => {
  const row = assistant('assistant:page', undefined, undefined, 'Visible older reply.', 'Older reasoning.')
  const sections = buildAgentTurnSections({ committed: [row] })
  assert.deepEqual(sections.map(section => [section.kind, section.key, section.mode, section.process]), [
    ['row', 'assistant:page:reasoning', 'reasoning', false],
    ['row', 'assistant:page:reply', 'reply', false],
  ])
  assert.ok(sections.every(section => section.row === row))
})

test('retry, error, workflow tails, deliverables and changes are never process-only items', () => {
  const rows = ['model-retry', 'turn-error', 'turn-tail', 'deliverables', 'changes', 'native-command', 'event', 'compaction']
    .map((kind, index) => ({ kind, key: `${kind}:${index}`, turn: 1 }))
  const sections = buildAgentTurnSections({ committed: rows, events: facts('error') })
  assert.ok(flatten(sections).every(item => !item.process && item.mode === 'full'))
  assert.ok(sections.filter(section => section.kind === 'turn').every(section => section.alwaysOpen))
})

test('Agent keeps interactive calls and nested prompts outside the work disclosure', () => {
  const calls = ['read_file', 'ask_user_question', 'ask_user', 'request_secret', 'show_view', 'present']
    .map(toolName => ({ kind: 'tool', key: `call:${toolName}`, toolName, turn: 1, step: 1, phase: 'result' }))
  const nestedQuestion = { name: 'ask_user_question', callId: 'nested-question', phase: 'start' }
  const program = { ...calls[0], key: 'call:program', toolName: 'run_code', block: { name: 'run_code', subCalls: [nestedQuestion] } }
  const sections = buildAgentTurnSections({ committed: [...calls, program], events: facts() })
  assert.deepEqual(flatten(sections).map(item => [item.key, item.process]), [
    ['call:read_file', true], ['call:ask_user_question', false], ['call:ask_user', false],
    ['call:request_secret', false], ['call:show_view', false], ['call:present', false], ['call:program', false],
  ])
})

test('only a real completed end permits default folding; stopping or losing running state never fabricates success', () => {
  const row = { kind: 'context', key: 'context:3', turn: 1 }
  for (const [reason, status] of [
    ['completed', 'completed'], ['done', 'completed'], ['aborted', 'stopped'], ['interrupted', 'stopped'],
    ['error', 'failed'], ['blocked', 'closed'], ['max-tokens', 'closed'], ['forked', 'closed'], ['future-end', 'closed'],
  ]) {
    const section = buildAgentTurnSections({ committed: [row], events: facts(reason) })[0]
    assert.equal(section.status, status, reason)
    assert.equal(section.alwaysOpen, status !== 'completed', reason)
  }
  const events = [event('turn/start', 2, 1, 1_000)]
  assert.equal(buildAgentTurnSections({ committed: [row], events, running: false })[0].status, 'unknown')
  assert.equal(buildAgentTurnSections({ committed: [row], events, running: true })[0].status, 'running')
})

test('repeated edits leave no process section for a seed-only turn and preserve real turn outcomes', () => {
  const initial = systemEvent(1, 'Initial prompt.', { turn: 1 })
  const editSetup = systemEvent(7, 'Edit seed prompt update.', { sections: planSections, turn: 2 })
  const ends = [5, 9, 12, 16, 20, 24].map((seq, index) => (
    event('turn/end', seq, index + 1, seq * 1_000, ['completed', 'forked', 'forked', 'completed', 'error', 'aborted'][index])
  ))
  const events = Object.freeze([
    event('turn/start', 0, 1, 0), initial, ends[0],
    event('turn/start', 6, 2, 6_000), editSetup, ends[1],
    event('turn/start', 10, 3, 10_000), ends[2],
    event('turn/start', 13, 4, 13_000), ends[3],
    event('turn/start', 17, 5, 17_000), ends[4],
    event('turn/start', 21, 6, 21_000), ends[5],
  ].map(Object.freeze))
  const tail = end => ({ kind: 'turn-tail', key: `tail:${end.seq}`, turn: end.data.turn, turnInfo: { end } })
  const retainedReply = assistant('assistant:4', 1, 1, 'Retained answer.')
  const revisedUser = { kind: 'user', key: 'user:14', turn: 4, texts: ['Revised request.'] }
  const revisedReply = assistant('assistant:15', 4, 1, 'New answer.')
  const committed = [
    systemRow(initial), retainedReply, tail(ends[0]), systemRow(editSetup), tail(ends[1]), tail(ends[2]),
    revisedUser, revisedReply, tail(ends[3]),
    { kind: 'turn-error', key: 'turn-error:20', turn: 5 }, tail(ends[4]),
    { kind: 'turn-status', key: 'turn-status:24', turn: 6 }, tail(ends[5]),
  ]
  const sections = buildAgentTurnSections({ committed, events })
  assert.deepEqual(sections.filter(section => section.kind === 'turn' && section.showHeader)
    .map(section => [section.turn, section.status]), [[1, 'completed'], [4, 'completed'], [5, 'failed'], [6, 'stopped']])
  assert.deepEqual(sections.filter(section => section.kind === 'row').map(section => section.key),
    ['tail:9', 'tail:12', 'user:14'], 'tail extensions stay mounted, while the seed-only prompt has no chat row')
  assert.deepEqual(flatten(sections).filter(item => item.row.kind === 'assistant').map(item => item.row), [retainedReply, revisedReply])
  assert.equal(events[4], editSetup, 'the event remains accessible to diagnostics')
})

test('a fork within real turn activity preserves its prompt update and work log', () => {
  const initial = systemEvent(1, 'Initial prompt.')
  const update = systemEvent(8, 'Plan changed.', { sections: planSections })
  const tool = { kind: 'tool', key: 'call:inspect', turn: 1 }
  const end = event('turn/end', 20, 1, 20_000, 'forked')
  const tail = { kind: 'turn-tail', key: 'tail:20', turn: 1, turnInfo: { end } }
  const sections = buildAgentTurnSections({
    committed: [systemRow(initial), tool, systemRow(update), tail],
    events: [facts()[0], initial, update, end],
  })
  assert.deepEqual(flatten(sections).map(item => item.key), [tool.key, 'context:8', tail.key])
  assert.equal(sections[0].alwaysOpen, true)
  assert.ok(sections.filter(section => section.kind === 'turn').every(section => !section.showHeader))
})

test('a paginated fork tail does not hide a prompt update without the beginning of the turn', () => {
  const baseline = systemEvent(2, 'Prior prompt.', { turn: 0 })
  const update = systemEvent(8, 'Plan changed.', { sections: planSections })
  const end = event('turn/end', 20, 1, 20_000, 'forked')
  const tail = { kind: 'turn-tail', key: 'tail:20', turn: 1, turnInfo: { end } }
  const sections = buildAgentTurnSections({ committed: [systemRow(update), tail], events: [baseline, update] })
  assert.deepEqual(sections.map(section => [section.kind, section.key]), [['row', 'context:8'], ['row', tail.key]])
})

test('unknown contexts and historical gaps never inherit an adjacent turn', () => {
  const prelude = { kind: 'context', key: 'context:0' }
  const first = { kind: 'tool', key: 'call:first', turn: 1 }
  const gap = { kind: 'part-start', key: 'part:gap' }
  const missing = { kind: 'context', key: 'context:unknown' }
  const last = assistant('assistant:8', 1, 2, 'Final result.')
  const sections = buildAgentTurnSections({ committed: [prelude, first, gap, missing, last], events: facts() })
  assert.deepEqual(sections.map(section => section.kind), ['row', 'turn', 'row', 'row', 'turn'])
  assert.equal(sections[0].row, prelude)
  assert.equal(sections[3].row, missing)
  assert.ok(sections.filter(section => section.kind === 'turn').every(section => section.alwaysOpen))
  assert.deepEqual(sections.filter(section => section.kind === 'turn').map(section => section.showHeader), [true, false])
})

test('a paginated end with a substituted start never reports an invented zero duration', () => {
  const end = { seq: 10, time: 2_000, data: { turn: 4, reason: { kind: 'completed' } } }
  const tail = { kind: 'turn-tail', key: 'turn-tail:4', turn: 4, turnInfo: { turn: 4, status: 'closed', start: end, end } }
  const section = buildAgentTurnSections({ committed: [{ kind: 'tool', key: 'call:older', turn: 4 }, tail] })[0]
  assert.equal(section.hasStart, false)
  assert.equal(section.hasEnd, true)
  assert.equal(section.status, 'completed')
  assert.equal(section.durationMs, undefined)
  assert.equal(section.alwaysOpen, true)
})

test('projected turn facts can supply genuine timing without rescanning absent raw events', () => {
  const tail = {
    kind: 'turn-tail', key: 'turn-tail:5', turn: 5,
    turnInfo: { turn: 5, start: { seq: 1, time: 1_000 }, end: { seq: 3, time: 2_500, data: { reason: { kind: 'completed' } } }, data: new Map([['turn-process', {}]]) },
  }
  const section = buildAgentTurnSections({ committed: [assistant('assistant:2', 5, 1, 'Hello'), tail] })[0]
  assert.equal(section.hasStart, true)
  assert.equal(section.startTime, 1_000)
  assert.equal(section.endTime, 2_500)
  assert.equal(section.durationMs, 1_500)
})

test('running status belongs to the exact latest open turn and session keys remain isolated', () => {
  const rows = [{ kind: 'tool', key: 'call:one', turn: 1 }, { kind: 'tool', key: 'call:two', turn: 2 }]
  const events = [event('turn/start', 1, 1, 1_000), event('turn/start', 3, 2, 2_000)]
  const sections = buildAgentTurnSections({ committed: rows, events, sessionId: 'session-a', running: true })
  assert.equal(sections[0].status, 'unknown')
  assert.equal(sections[1].status, 'running')
  const other = buildAgentTurnSections({ committed: rows, events, sessionId: 'session-b', running: true })
  assert.notEqual(sections[0].key, other[0].key)
})

test('malformed timing and unrecognized row types are preserved without inventing elapsed time', () => {
  const row = { kind: 'future-control', key: 'future:1', turn: 1 }
  const events = [event('turn/start', 1, 1, 5_000), event('turn/end', 2, 1, 2_000, 'completed')]
  const sections = buildAgentTurnSections({ committed: [row], events })
  assert.equal(sections[0].items[0].row, row)
  assert.equal(sections[0].items[0].process, false)
  assert.equal(sections[0].durationMs, undefined)
})
