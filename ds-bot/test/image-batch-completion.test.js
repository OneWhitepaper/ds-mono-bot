import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_IMAGE_OUTPUTS } from '../src/host/image-count.js'
import { completedImageBatch } from '../src/host/image-completion.js'

const generate = 'generate_image'
const edit = 'edit_image'
const imageMeta = (attachmentId = 'sha256:shared') => ({
  kind: 'momo-image-generation', source: 'cloud', image: {
    attachmentId, mediaType: 'image/png', bytes: 50, width: 4, height: 4,
  },
})
const call = (id, name = generate) => ({ type: 'tool-call', id, name, arguments: '{}' })
const fixture = (tool = generate, count = 2) => {
  const tail = []
  const number = 5
  const request = { tool, count, imagesOnly: true, number, seq: 100, tail }
  const append = (type, data, surface) => {
    const event = { seq: request.seq + tail.length + 1, type, data, ...surface }
    tail.push(event)
    return event
  }
  const assistant = (step, ...calls) => append('assistant/message', {
    turn: number, step, message: { content: [{ type: 'reasoning', text: 'Plan image calls' }, ...calls] },
  })
  const start = (step, { id: callId, name, arguments: args }) => append('tool/call', { turn: number, step, callId, name, arguments: args })
  const finish = (started, { meta = imageMeta(), isError = false } = {}) => {
    const { step, callId } = started.data
    return append('tool/result', {
      turn: number, step, meta, message: { toolCallId: callId, source: { kind: 'tool', callId }, isError },
    }, { surfaceOp: 'append', sourceEventSeqs: [started.seq] })
  }
  const nestedStart = (parent, id, name = tool, root = parent.data.callId) => append('tool/ptc-dispatch-start', {
    rootCallId: root, parentCallId: parent.data.callId, subCallId: id, name, arguments: { prompt: id },
  })
  const nestedFinish = started => append('tool/ptc-dispatch', { ...started.data, isError: false, meta: imageMeta() })
  return { request, tail, append, assistant, start, finish, nestedStart, nestedFinish }
}

function nativeBatch(tool = generate) {
  const f = fixture(tool)
  const first = call('one', tool)
  const second = call('two', tool)
  f.assistant(1, first, second)
  const firstStart = f.start(1, first)
  const secondStart = f.start(1, second)
  const firstResult = f.finish(firstStart)
  const secondResult = f.finish(secondStart)
  return { ...f, firstStart, secondStart, firstResult, secondResult }
}

function programBatch() {
  const f = fixture()
  const program = call('program', 'run_code')
  f.assistant(1, program)
  const outer = f.start(1, program)
  const first = f.nestedStart(outer, 'program:ptc:1')
  const second = f.nestedStart(outer, 'program:ptc:2')
  const secondResult = f.nestedFinish(second)
  const firstResult = f.nestedFinish(first)
  const parentResult = f.finish(outer, { meta: null })
  return { ...f, first, second, firstResult, secondResult, parentResult }
}

test('native parallel placement counts finalized calls even when image bytes deduplicate', () => {
  const f = nativeBatch()
  f.append('step/end', { turn: f.request.number, step: 1 })
  f.append('user/message', { source: { kind: 'time-context' } })
  f.append('step/start', { turn: f.request.number, step: 2 })
  f.append('request/header', {})
  f.append('system/message', {})
  assert.equal(completedImageBatch(f.request), true)
  assert.equal(completedImageBatch(nativeBatch(edit).request), true)
})

test('native images gathered over successive steps complete only the exact requested count', () => {
  const f = fixture()
  for (let step = 1; step <= 2; step++) {
    const imageCall = call(`image-${step}`)
    f.assistant(step, imageCall)
    f.finish(f.start(step, imageCall))
    assert.equal(completedImageBatch(f.request), step === 2)
  }
  assert.equal(completedImageBatch({ ...f.request, count: 1 }), false)
  assert.equal(completedImageBatch({ ...f.request, imagesOnly: false }), false)
})

test('a full batch at the spending cap cannot prove that a longer request was fulfilled', () => {
  const f = fixture(generate, MAX_IMAGE_OUTPUTS)
  const calls = Array.from({ length: MAX_IMAGE_OUTPUTS }, (_, i) => call(`image-${i}`))
  f.assistant(1, ...calls)
  for (const imageCall of calls) f.finish(f.start(1, imageCall))
  assert.equal(completedImageBatch(f.request), false)
})

test('ordinary, speculative, replayed, unsuccessful or unrelated native events cannot finish a batch', () => {
  const corruptions = [
    f => f.tail.pop(),
    f => f.tail.splice(f.tail.indexOf(f.firstStart), 1),
    f => f.firstStart.data.name = edit,
    f => f.firstStart.data.turn++,
    f => f.firstStart.data.step++,
    f => f.firstResult.data.message.isError = true,
    f => delete f.firstResult.data.message.isError,
    f => f.firstResult.data.error = { code: 'TOOL_ABORTED_BEFORE_DISPATCH' },
    f => f.firstResult.data.meta.image.attachmentId = '',
    f => f.firstResult.data.meta.image.mediaType = 'text/plain',
    f => f.firstResult.data.message.source.callId = 'mismatched',
    f => f.firstResult.sourceEventSeqs = [f.secondStart.seq],
    f => f.tail[0].data.message.content.push(call('undeclared-in-log', 'write')),
    f => f.tail[0].data.interrupted = true,
    f => f.append(f.firstResult.type, f.firstResult.data, { sourceEventSeqs: [f.firstStart.seq] }),
    f => f.append(f.firstStart.type, f.firstStart.data),
    f => f.append('tool/unknown', {}),
    f => f.append('user/message', { source: { kind: 'user' } }),
    f => f.append('turn/end', { turn: f.request.number }),
  ]
  for (const corrupt of corruptions) {
    const f = nativeBatch()
    corrupt(f)
    assert.equal(completedImageBatch(f.request), false, String(corrupt))
  }
})

test('only nested results enclosed by a finalized successful run_code count', () => {
  assert.equal(completedImageBatch(programBatch().request), true)
  const corruptions = [
    f => f.tail.pop(),
    f => f.parentResult.data.message.isError = true,
    f => f.first.data.rootCallId = 'mismatched',
    f => f.firstResult.data.parentCallId = 'mismatched',
    f => f.firstResult.data.name = edit,
    f => f.secondResult.data.arguments = { prompt: 'mismatched' },
    f => f.secondResult.data.isError = true,
    f => delete f.secondResult.data.isError,
    f => f.secondResult.data.error = { code: 'TOOL_ABORTED_BEFORE_DISPATCH' },
    f => f.append(f.first.type, f.first.data),
    f => f.tail.splice(f.tail.indexOf(f.secondResult), 1),
    f => f.append(f.secondResult.type, f.secondResult.data),
    f => f.nestedStart({ data: { callId: 'program' } }, 'program:ptc:extra', 'write'),
    f => {
      const extra = call('other-program', 'run_code')
      f.assistant(2, extra)
      f.finish(f.start(2, extra), { meta: null })
    },
  ]
  for (const corrupt of corruptions) {
    const f = programBatch()
    corrupt(f)
    assert.equal(completedImageBatch(f.request), false, String(corrupt))
  }
})
