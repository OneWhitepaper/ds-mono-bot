import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTrajectoryRows, safeTrajectoryBlock } from '../ui/src/classic-trajectory-model.js'

const event = (seq, type, data, time = 100 + seq) => ({ seq, time, type, data })
const text = value => [{ type: 'text', text: value }]
const message = (kind, value) => ({ source: { kind }, content: text(value) })

function bySeq(rows, seq) {
  return rows.find(row => row.seqs.includes(seq))
}

test('places the request after visible step inputs while keeping its journal and timing anchors', () => {
  const entries = [
    event(0, 'session/end-seed', {}),
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'step/start', { turn: 1, step: 1 }),
    event(3, 'system/message', { turn: 1, step: 1, message: message('system-prompt', 'Project rules') }),
    event(4, 'user/message', message('workspace-guidance', 'Use the project fixtures')),
    event(5, 'user/message', message('user', 'Check the results')),
    event(6, 'request/header', { header: { config: { provider: 'example', model: 'fixture-model' } } }),
    event(7, 'request/context', { provider: 'example', model: 'fixture-model', contextWindow: 64000 }),
    event(8, 'developer/message', { turn: 1, step: 1, message: { source: { kind: 'tool-policy' }, content: [{ type: 'tool-addition', toolName: 'inspect' }] } }),
    event(9, 'session/title', { title: 'Fixture title' }),
    event(10, 'assistant/message', { turn: 1, step: 1, message: message('model', 'The results match.') }, 145),
    event(11, 'step/end', { turn: 1, step: 1 }, 200),
    event(12, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, 201),
    event(13, 'system/message', { message: message('system-prompt', 'New project rules') }, 202),
  ]
  const rows = buildTrajectoryRows(entries.toReversed())
  assert.deepEqual(rows.map(({ seq, role, lane, turn, step }) => [seq, role, lane, turn, step]), [
    [3, 'system', 'input', 1, 1], [4, 'context', 'input', 1, 1], [5, 'user', 'input', 1, 1],
    [8, 'context', 'input', 1, 1], [2, 'model', 'model', 1, 1], [10, 'assistant', 'model', 1, 1],
    [13, 'system', 'input', null, null],
  ])
  const model = bySeq(rows, 6)
  assert.equal(model.label, 'Model request')
  assert.deepEqual(model.request, { turn: 1, step: 1 })
  assert.deepEqual(model.seqs, [2, 6, 7, 11])
  assert.equal(model.detail.route.contextWindow, 64000)
  assert.deepEqual([model.start, model.end, model.status], [102, 145, 'done'])
  assert.equal(bySeq(rows, 3).label, 'Initial system prompt')
  assert.equal(bySeq(rows, 8).label, 'Tools updated')
  assert.equal(bySeq(rows, 13).label, 'System prompt update')
  assert.match(bySeq(rows, 4).searchText, /workspace-guidance.*use the project fixtures/)
  assert.equal(bySeq(rows, 10).preview, 'The results match.')
  assert.equal(buildTrajectoryRows(entries.slice(0, 10)).at(-1).id, model.id, 'a pending request follows inputs that have arrived so far')
})

test('links nested tool calls by the immediate parent and keeps orphan settlements in place', () => {
  const p = (name, rootCallId, parentCallId, subCallId) => ({ name, rootCallId, parentCallId, subCallId })
  const entries = [
    event(3, 'tool/call', { turn: 2, step: 3, callId: 'parent', name: 'run_code', arguments: '{"text":"work"}' }),
    event(4, 'tool/ptc-dispatch-start', p('inner_program', 'parent', 'parent', 'child')),
    event(5, 'tool/ptc-dispatch-start', p('read_file', 'parent', 'child', 'grandchild')),
    event(6, 'tool/ptc-dispatch', { ...p('read_file', 'parent', 'child', 'grandchild'), isError: true, content: text('Cannot open file') }),
    event(7, 'tool/ptc-dispatch', { ...p('inner_program', 'parent', 'parent', 'child'), content: text('Child outcome') }),
    event(8, 'tool/result', { turn: 2, step: 3, message: { toolCallId: 'parent', content: text('Program outcome') } }),
    event(9, 'tool/ptc-dispatch', { ...p('list_files', 'missing', 'missing', 'orphan'), content: text('Files listed') }),
  ]
  const rows = buildTrajectoryRows(entries)
  const [parent, child, nested, orphan] = rows
  assert.deepEqual(rows.map(r => [r.seq, r.role, r.turn, r.step, r.status]), [
    [3, 'tool', 2, 3, 'done'], [4, 'tool', 2, 3, 'done'], [5, 'tool', 2, 3, 'error'], [9, 'tool', null, null, 'done'],
  ])
  assert.equal(child.parentId, parent.id)
  assert.equal(nested.parentId, child.id)
  assert.equal(orphan.parentId, undefined)
  assert.deepEqual([nested.start, nested.end, nested.seqs, nested.preview], [105, 106, [5, 6], 'Cannot open file'])
  assert.deepEqual([orphan.start, orphan.end], [null, 109])
  assert.equal(bySeq(rows, 8), parent)
  const suffix = buildTrajectoryRows(entries.slice(4))
  assert.equal(bySeq(suffix, 7).id, child.id, 'prepending the call does not change its logical key')
  assert.equal(bySeq(suffix, 7).parentId, bySeq(suffix, 8).id)
})

test('pairs reused native call IDs within their recorded steps', () => {
  const entries = [
    event(10, 'tool/call', { turn: 1, step: 1, callId: 'call-0', name: 'read_file', arguments: '{}' }),
    event(11, 'tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-0', content: text('First result') } }),
    event(12, 'tool/call', { turn: 1, step: 2, callId: 'call-0', name: 'read_file', arguments: '{}' }),
    event(13, 'tool/result', { turn: 1, step: 2, message: { toolCallId: 'call-0', content: text('Second result') } }),
  ]
  const rows = buildTrajectoryRows(entries)
  assert.deepEqual(rows.map(row => [row.step, row.seqs, row.preview]), [
    [1, [10, 11], 'First result'], [2, [12, 13], 'Second result'],
  ])
  assert.notEqual(rows[0].id, rows[1].id)
  assert.equal(buildTrajectoryRows(entries.slice(-1))[0].id, rows[1].id)
})

test('keeps native tool failure details paired with their original call', () => {
  const rows = buildTrajectoryRows([
    event(1, 'tool/call', { turn: 1, step: 1, callId: 'missing-file', name: 'read_file', arguments: '{}' }),
    event(2, 'tool/result', { turn: 1, step: 1, message: { source: { callId: 'missing-file' }, isError: true,
      error: { code: 'ENOENT', message: 'Fixture file was not found', apiKey: 'fake-private-value' }, content: [] } }),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'error')
  assert.equal(rows[0].detail.result.error.code, 'ENOENT')
  assert.equal(rows[0].preview, 'Fixture file was not found')
  assert.doesNotMatch(JSON.stringify(rows), /fake-private-value/)
})

test('records attempts, retry transitions and stops without inventing missing timing', () => {
  const entries = [
    event(20, 'system/message', { message: message('system-prompt', 'A system entry in a clipped page') }),
    event(21, 'step/start', { turn: 3, step: 2 }),
    event(22, 'assistant/attempt', { turn: 3, step: 2, stream: [{ type: 'chunk', time: 121, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'Provider failed' } } } }] }),
    event(23, 'llm/retry', { turn: 3, step: 2, retry: 1, failure: { message: 'Provider failed' } }),
    event(24, 'llm/retry-started', { turn: 3, step: 2, retry: 1 }),
    event(25, 'user/message', message('compact-checkpoint', 'Rebuilt during retry')),
    event(26, 'assistant/message', { turn: 3, step: 2, message: message('model', 'Partial output'), interrupted: true }),
    event(27, 'tool/call', { turn: 3, step: 2, callId: 'pending', name: 'inspect' }),
    event(28, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    event(29, 'request/header', { header: { config: { model: 'later' } } }),
  ]
  const partial = buildTrajectoryRows(entries.slice(0, 5))
  assert.equal(bySeq(partial, 21).status, 'running')
  assert.equal(bySeq(partial, 21).end, null)
  const rows = buildTrajectoryRows(entries)
  assert.equal(bySeq(rows, 20).label, 'System prompt')
  assert.deepEqual(rows.map(row => row.seq), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
  assert.deepEqual([bySeq(rows, 21).status, bySeq(rows, 21).end], ['stopped', 126])
  assert.equal(bySeq(rows, 22).role, 'error')
  assert.equal(bySeq(rows, 23).role, 'error')
  assert.equal(bySeq(rows, 24).role, 'model')
  assert.equal(bySeq(rows, 26).status, 'stopped')
  assert.deepEqual([bySeq(rows, 27).status, bySeq(rows, 27).end], ['stopped', null])
  assert.equal(bySeq(rows, 28).status, 'stopped')
  assert.deepEqual([bySeq(rows, 29).turn, bySeq(rows, 29).step, bySeq(rows, 29).request], [null, null, undefined])
})

test('retains context replacements, failed turns without steps, and zero turn IDs', () => {
  const entries = [
    event(0, 'turn/start', { turn: 0 }),
    event(1, 'system/message', { message: message('system-prompt', 'Original rules') }),
    { ...event(2, 'user/message', message('compact-checkpoint', 'Retained summary')), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
    event(3, 'compaction/summary', { summary: text('Earlier work summarized') }),
    event(4, 'turn/end', { turn: 0, reason: { kind: 'error', error: { message: 'No route available' } } }),
  ]
  entries[4].time = null
  const rows = buildTrajectoryRows(entries)
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 4])
  assert.deepEqual(rows.map(r => r.turn), [0, 0, 0, 0])
  assert.deepEqual(rows.map(r => r.step), [null, null, null, null])
  assert.equal(bySeq(rows, 2).role, 'context')
  assert.equal(bySeq(rows, 3).preview, 'Earlier work summarized')
  assert.deepEqual([bySeq(rows, 4).role, bySeq(rows, 4).status, bySeq(rows, 4).preview, bySeq(rows, 4).start], ['error', 'error', 'No route available', null])
})

test('masks every projected text and detail, including structured arguments and split stream data', () => {
  const entries = [
    event(0, 'system/message', { message: message('system-prompt', 'Authorization: Bearer fake-hidden-in-prose') }),
    event(1, 'tool/call', { callId: 'read', name: 'read_file', arguments: '{"\\u0061piKey":"fake-hidden-in-json","path":"instructions.md"}' }),
    event(2, 'tool/result', { message: { toolCallId: 'read', content: text('Visible report') }, meta: { password: 'fake-hidden-in-result', imageData: 'fake-binary-value' } }),
    event(3, 'assistant/attempt', { stream: [{ type: 'text-chunks', texts: ['Authorization: Bearer ', 'fake-hidden-in-split-chunk'] }] }),
  ]
  const before = structuredClone(entries)
  const rows = buildTrajectoryRows(entries)
  assert.deepEqual(entries, before)
  const exposed = JSON.stringify(rows)
  assert.doesNotMatch(exposed, /fake-hidden|fake-binary-value/)
  assert.match(exposed, /\[redacted\]/)
  assert.match(bySeq(rows, 2).searchText, /visible report/)
  assert.match(bySeq(rows, 2).searchText, /instructions\.md/)
  assert.deepEqual(safeTrajectoryBlock({ type: 'tool-call', name: 'read_file', arguments: entries[1].data.arguments }), {
    type: 'tool-call', name: 'read_file', arguments: { apiKey: '[redacted]', path: 'instructions.md' },
  })
})

test('pairs native source call IDs with their tool calls and preserves clipped result identity', () => {
  const entries = [
    event(1, 'tool/call', { turn: 1, step: 1, callId: 'native', name: 'read_file', arguments: '{"path":"report.txt"}' }, 100),
    event(2, 'tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'native' }, toolCallId: 'legacy-mismatch', content: text('Report read') } }, 150),
    event(3, 'tool/call', { turn: 1, step: 2, callId: 'native', name: 'read_file', arguments: '{}' }, 200),
    event(4, 'tool/result', { turn: 1, step: 2, callId: 'native', message: { content: text('Second result') } }, 260),
  ]
  const rows = buildTrajectoryRows(entries)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => [row.name, row.seqs, row.start, row.end, row.status]), [
    ['read_file', [1, 2], 100, 150, 'done'],
    ['read_file', [3, 4], 200, 260, 'done'],
  ])
  assert.equal(rows[0].detail.arguments.path, 'report.txt')
  assert.equal(rows[0].detail.result.content[0].text, 'Report read')
  assert.equal(buildTrajectoryRows(entries.slice(1, 2))[0].id, rows[0].id)
})

test('retains reported usage and first-token timing across settled retry attempts', () => {
  const rows = buildTrajectoryRows([
    event(1, 'step/start', { turn: 1, step: 1 }, 1000),
    event(2, 'assistant/attempt', { turn: 1, step: 1, stream: [
      { type: 'text-chunks', index: 0, time0: 1100, dt: [10], texts: ['', 'Retry prefix'] },
      { type: 'chunk', time: 1120, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM' } } } },
    ] }, 1130),
    event(3, 'llm/retry', { turn: 1, step: 1, retry: 1 }, 1140),
    event(4, 'assistant/message', {
      turn: 1, step: 1, message: message('model', 'Recovered output'),
      usage: { inputTokens: 128, outputTokens: 64, cacheReadTokens: 32 },
      stream: [
        { type: 'reasoning-chunks', index: 0, time0: 1200, dt: [], texts: ['Thinking'] },
        { type: 'chunk', time: 1290, chunk: { type: 'finish', reason: { kind: 'completed' } } },
      ],
    }, 1300),
  ])
  const assistant = bySeq(rows, 4)
  assert.deepEqual(assistant.detail.usage, { inputTokens: 128, outputTokens: 64, cacheReadTokens: 32 })
  assert.deepEqual(assistant.detail.timing, { stepStartTime: 1000, firstTokenTime: 1110, completedTime: 1300 })
  assert.deepEqual(bySeq(rows, 1).detail.timing, { stepStartTime: 1000, firstTokenTime: 1110, completedTime: 1300 })
  assert.equal(JSON.stringify(rows).includes('Retry prefix'), false, 'raw attempt deltas are not copied into details')
})

test('keeps missing timing and usage unavailable on clipped assistant history', () => {
  const [row] = buildTrajectoryRows([event(20, 'assistant/message', { turn: 2, step: 1, message: message('model', 'Clipped output') }, 2000)])
  assert.deepEqual(row.detail.timing, { stepStartTime: null, firstTokenTime: null, completedTime: 2000 })
  assert.equal(Object.hasOwn(row.detail, 'usage'), false)
})

test('keeps durable output inspectable when optional historical stream timing is malformed', () => {
  const [row] = buildTrajectoryRows([event(20, 'assistant/message', {
    turn: 2, step: 1, message: message('model', 'Retained historical output'),
    stream: [{ type: 'text-chunks', time0: 1900, texts: ['', 'Historical output'], dt: null }],
  }, 2000)])
  assert.equal(row.detail.content[0].text, 'Retained historical output')
  assert.deepEqual(row.detail.timing, { stepStartTime: null, firstTokenTime: null, completedTime: 2000 })
})

test('preserves long readable details and attachment references while reporting bounded omissions', () => {
  const body = 'Readable body '.repeat(2000)
  const [long] = buildTrajectoryRows([event(1, 'user/message', message('user', body))])
  assert.equal(long.detail.content[0].text, body)
  assert.equal(long.detailOmitted, undefined)

  const blocks = Array.from({ length: 100 }, (_, index) => ({ type: 'image', attachment: { id: `image-${index}`, name: `Image ${index}.png` } }))
  const [bounded] = buildTrajectoryRows([event(2, 'user/message', { source: { kind: 'user' }, content: blocks })])
  assert.equal(bounded.detail.content[0].attachment.id, 'image-0')
  assert.equal(bounded.detail.content[79].attachment.id, 'image-79')
  assert.equal(bounded.detailOmitted, true)
})

test('pairs standalone compaction lifecycle with summary, route and usage without swallowing its replacement', () => {
  const entries = [
    event(1, 'compaction/start', { compactionId: 'manual', turn: null }, 100),
    event(2, 'compaction/summary', {
      compactionId: 'manual', summary: text('Earlier work summarized'), provider: 'test', model: 'summarizer',
      usage: { inputTokens: 100, outputTokens: 20 }, shadowedTokenCount: 80,
    }, 130),
    { ...event(3, 'user/message', { ...message('compact-checkpoint', 'Earlier work summarized'), source: { kind: 'compact-checkpoint', compactionId: 'manual' } }, 131), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } },
    event(4, 'compaction/end', { compactionId: 'manual', turn: null }, 150),
  ]
  const rows = buildTrajectoryRows(entries)
  assert.equal(rows.length, 2)
  const request = bySeq(rows, 1)
  assert.ok(request, 'the recorded compaction start remains inspectable')
  assert.deepEqual([request.role, request.lane, request.turn, request.step, request.seqs, request.start, request.end, request.status],
    ['model', 'model', null, null, [1, 2, 4], 100, 150, 'done'])
  assert.equal(request.preview, 'Earlier work summarized')
  assert.deepEqual(request.detail.usage, { inputTokens: 100, outputTokens: 20 })
  assert.equal(request.detail.model, 'summarizer')
  assert.equal(bySeq(rows, 3).label, 'Context replacement')
  assert.equal(request.request, undefined, 'compaction is not an ordinary numbered model step')
  assert.equal(bySeq(buildTrajectoryRows(entries.slice(1)), 2).id, request.id)
})

test('keeps compaction running until recorded completion and preserves failed or clipped boundaries', () => {
  const entries = [
    event(1, 'compaction/start', { compactionId: 'automatic', turn: 3 }, 100),
    event(2, 'compaction/summary', { compactionId: 'automatic', summary: text('Summary ready') }, 130),
    event(3, 'compaction/end', { compactionId: 'automatic', turn: 3, error: 'Could not install replacement' }, 150),
  ]
  const [pending] = buildTrajectoryRows(entries.slice(0, 2))
  assert.deepEqual([pending.turn, pending.step, pending.status, pending.end], [3, null, 'running', null])
  const [failed] = buildTrajectoryRows(entries)
  assert.deepEqual([failed.status, failed.end], ['error', 150])
  assert.equal(failed.detail.error, 'Could not install replacement')
  const [clipped] = buildTrajectoryRows(entries.slice(2))
  assert.equal(clipped.id, failed.id)
  assert.deepEqual([clipped.start, clipped.end, clipped.status], [null, 150, 'error'])
  assert.equal(clipped.preview, 'Could not install replacement')
  const [summaryOnly] = buildTrajectoryRows(entries.slice(1, 2))
  assert.deepEqual([summaryOnly.start, summaryOnly.end, summaryOnly.status], [null, null, undefined])
  assert.equal(summaryOnly.detail.summary[0].text, 'Summary ready')
})
