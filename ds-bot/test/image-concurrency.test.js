import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createImageGeneration, createImageTool } from '../src/host/image-generation.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='
const OTHER_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAADklEQVR4nGNg+A+FMAYAQ84H+fei4u8AAAAASUVORK5CYII='
const bytes = Buffer.from(PNG, 'base64')
const reference = { attachmentId: 'reference', mediaType: 'image/png', width: 2, height: 2, bytes: bytes.length }
const otherBytes = Buffer.from(OTHER_PNG, 'base64')
const otherReference = { ...reference, attachmentId: 'other-reference', bytes: otherBytes.length }
const separateText = '把第一张图的背景改为早上，然后把第二张图的白色背景改为绿色'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture({ kind = 'agent', count = 2, edit = false, separate = false, source = 'cloud' } = {}) {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [
      { type: 'text', text: separate ? separateText : edit ? `Use this image as reference. Generate ${count} separate images with different backgrounds.` : `Generate ${count} separate images of flowers.` },
      ...(edit ? [{ type: 'image', attachment: reference }] : []),
      ...(separate ? [{ type: 'image', attachment: otherReference }] : []),
    ] } },
  ]
  const session = { id: 'image-concurrency', header: { id: 'image-concurrency', cwd: '/fixture' }, get seq() { return events.length }, readEvents: async (start, end) => events.slice(start, end) }
  const agent = { session, model: { current: () => ({ provider: 'fixture-chat', model: 'fixture' }) } }
  const requests = []
  const stored = []
  const credentials = new Map()
  const dispatch = async (prompt, signal, images) => {
    const done = deferred()
    const entry = { prompt, images, done, signal }
    requests.push(entry)
    const abort = () => done.reject(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    try { return await done.promise } finally { signal?.removeEventListener('abort', abort) }
  }
  const rt = {
    state: { agents: kind === 'agent' ? { fixture: { id: 'fixture', sessions: [session.id] } } : {}, bots: kind === 'bot' ? { fixture: { id: 'fixture', sessionId: session.id } } : {}, rooms: {} },
    load: async () => {}, save: async () => {}, readOnly: () => undefined,
    ctx: { get(name) {
      if (name === 'agents') return { get: id => id === session.id ? agent : undefined }
      if (name === 'attachments') return {
        saveImage: async input => { stored.push(input); return { ...reference, attachmentId: `output-${stored.length}` } },
        readImage: async ref => ({ data: ref.attachmentId === otherReference.attachmentId ? otherBytes : bytes }),
      }
      if (name === 'credentials') return {
        describe: async ref => ({ configured: credentials.has(ref) }), resolve: async ref => ({ value: credentials.get(ref) }),
        set: async (ref, value) => credentials.set(ref, value), unset: async ref => credentials.delete(ref),
      }
    } },
    momoImageRequest: async (name, body, signal) => name === 'image-models'
      ? { status: 'ready', models: [{ id: 'fixture-image', supportsEdits: true }] }
      : dispatch(body.prompt, signal, body.images),
  }
  const service = createImageGeneration(rt, { fetch: async (_url, options) => {
    const body = options.body
    const fields = typeof body === 'string' ? JSON.parse(body) : Object.fromEntries(body.entries())
    assert.equal(Number(fields.n), 1, 'each independent image keeps the compatible single-image provider contract')
    const data = await dispatch(fields.prompt, options.signal, fields['image[]'])
    return new Response(JSON.stringify({ data: [{ b64_json: data.data }] }), { headers: { 'content-type': 'application/json' } })
  } })
  const configure = () => service.endpoint('set', {
    selection: { source, model: 'fixture-image' },
    ...(source === 'custom' ? { custom: { baseUrl: 'https://images.example.test/v1', model: 'fixture-image', apiKey: 'fixture-key', supportsEdits: true } } : {}),
  })
  const tool = createImageTool(service, edit ? 'edit_image' : 'generate_image')
  const run = (index, signal = new AbortController().signal) => tool.execute({ prompt: `flower ${index}` }, { agent, callId: `image-${index}`, signal })
  const editAt = (id, args) => tool.execute({ prompt: 'Fixture visual prompt', ...args }, { agent, callId: id, signal: new AbortController().signal })
  return { agent, events, requests, stored, rt, service, tool, configure, run, editAt }
}

test('both existing image tools opt into public Harness concurrent scheduling', () => {
  for (const name of ['generate_image', 'edit_image']) {
    const tool = createImageTool({ run() {} }, name)
    assert.equal(tool.isConcurrencySafe?.({ prompt: 'a flower' }), true, name)
  }
})

for (const kind of ['bot', 'agent']) {
  for (const source of ['cloud', 'custom']) {
    for (const count of [2, 6, 10]) {
      test(`${kind} ${source} admits ${count} distinct images before any provider response and blocks overflow`, async () => {
        const f = fixture({ kind, source, count })
        await f.configure()
        const tasks = Array.from({ length: count + 1 }, (_, index) => f.run(index))
        const outcomes = Promise.allSettled(tasks)
        await setImmediate()
        const dispatched = f.requests.length
        for (const request of f.requests) request.done.resolve({ data: PNG })
        const settled = await outcomes
        assert.equal(dispatched, count, 'all authorized outputs overlap while the provider is pending')
        assert.equal(settled.filter(item => item.status === 'fulfilled').length, count)
        assert.equal(settled.filter(item => item.status === 'rejected').length, 1)
        assert.equal(f.stored.length, count)
        assert.equal(new Set(settled.filter(item => item.status === 'fulfilled').map(item => item.value.image.attachmentId)).size, count)
      })
    }
  }
}

test('parallel edit variations all use the original reference bytes', async () => {
  const f = fixture({ edit: true, count: 3 })
  await f.configure()
  const tasks = [0, 1, 2].map(index => f.run(index))
  const outcomes = Promise.allSettled(tasks)
  await setImmediate()
  const sent = f.requests.map(request => request.images)
  for (const request of f.requests) request.done.resolve({ data: PNG })
  const settled = await outcomes
  assert.equal(sent.length, 3)
  assert.deepEqual(sent, Array.from({ length: 3 }, () => [{ mediaType: 'image/png', data: PNG }]))
  assert.ok(settled.every(item => item.status === 'fulfilled'))
})

test('separate edits can only dispatch once per requested original and keep the matching user instruction', async () => {
  const f = fixture({ edit: true, separate: true })
  await f.configure()
  const invalid = Promise.allSettled([
    f.editAt('no-target', {}), f.editAt('unknown-target', { reference_index: 3 }),
  ])
  await setImmediate()
  for (const request of f.requests) request.done.resolve({ data: PNG })
  assert.deepEqual((await invalid).map(result => result.status), ['rejected', 'rejected'])
  assert.equal(f.requests.length, 0)

  const outcomes = Promise.allSettled([
    f.editAt('second', { reference_index: 2 }), f.editAt('first', { reference_index: 1 }),
    f.editAt('second-again', { reference_index: 2 }),
  ])
  await setImmediate()
  const sent = f.requests.map(({ prompt, images }) => ({ prompt, images }))
  for (const request of f.requests) request.done.resolve({ data: PNG })
  assert.deepEqual((await outcomes).map(result => result.status), ['fulfilled', 'fulfilled', 'rejected'])
  assert.deepEqual(sent, [
    { prompt: '把第二张图的白色背景改为绿色', images: [{ mediaType: 'image/png', data: OTHER_PNG }] },
    { prompt: '把第一张图的背景改为早上', images: [{ mediaType: 'image/png', data: PNG }] },
  ])
})

test('a completed independent edit keeps its original reserved after the host is restored', async () => {
  const f = fixture({ edit: true, separate: true })
  await f.configure()
  f.events.push({ type: 'tool/call', seq: 2, data: { name: 'edit_image', callId: 'before-restart', arguments: '{"reference_index":1}' } },
    { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'before-restart' } } })
  const outcomes = Promise.allSettled([
    f.editAt('repeat', { reference_index: 1 }), f.editAt('remaining', { reference_index: 2 }),
  ])
  await setImmediate()
  for (const request of f.requests) request.done.resolve({ data: PNG })
  assert.deepEqual((await outcomes).map(result => result.status), ['rejected', 'fulfilled'])
  assert.deepEqual(f.requests.map(({ images }) => images), [[{ mediaType: 'image/png', data: OTHER_PNG }]])
})

test('one failed parallel call preserves an already dispatched successful sibling and prevents further paid work', async () => {
  const f = fixture({ count: 3 })
  await f.configure()
  const outcomes = Promise.allSettled([f.run(0), f.run(1)])
  await setImmediate()
  assert.equal(f.requests.length, 2)
  f.requests[0].done.reject(new Error('fixture failure'))
  f.requests[1].done.resolve({ data: PNG })
  const settled = await outcomes
  assert.deepEqual(settled.map(item => item.status), ['rejected', 'fulfilled'])
  await assert.rejects(f.run(2), /failed|usage|new message/i)
  assert.equal(f.requests.length, 2)
  assert.equal(f.stored.length, 1)
})

test('cancel stops every pending image without replaying or discarding an already saved result', async () => {
  const f = fixture({ count: 3 })
  await f.configure()
  const controller = new AbortController()
  const tasks = [0, 1, 2].map(index => f.run(index, controller.signal))
  const outcomes = Promise.allSettled(tasks)
  await setImmediate()
  assert.equal(f.requests.length, 3)
  f.requests[0].done.resolve({ data: PNG })
  await tasks[0]
  controller.abort(new Error('fixture stopped'))
  const settled = await outcomes
  assert.deepEqual(settled.map(item => item.status), ['fulfilled', 'rejected', 'rejected'])
  assert.equal(f.stored.length, 1)
  await assert.rejects(f.run(3), /failed|usage|new message/i)
  assert.equal(f.requests.length, 3)
})

test('a restored unfinished image remains unknown and cannot authorize a fresh parallel request', async () => {
  const f = fixture({ count: 6 })
  await f.configure()
  f.events.push({ type: 'tool/call', seq: 2, data: { name: 'generate_image', callId: 'interrupted-image' } })
  const outcomes = await Promise.allSettled([f.run(0), f.run(1)])
  assert.ok(outcomes.every(item => item.status === 'rejected' && /interrupted|usage/i.test(item.reason.message)))
  assert.equal(f.requests.length, 0)
  assert.equal(f.stored.length, 0)
})

test('live parallel siblings cannot hide an older unfinished image in the same user request', async () => {
  const f = fixture({ count: 6 })
  await f.configure()
  for (const callId of ['older-image', 'image-0', 'image-1']) {
    f.events.push({ type: 'tool/call', seq: f.events.length, data: { name: 'generate_image', callId } })
  }
  const settled = await Promise.allSettled([f.run(0), f.run(1)])
  assert.ok(settled.every(item => item.status === 'rejected' && /interrupted|usage/i.test(item.reason.message)))
  assert.equal(f.requests.length, 0)
  assert.equal(f.stored.length, 0)
})

test('a repeated start remains unknown even when the same identity enters a live parallel call', async () => {
  const f = fixture({ count: 6 })
  await f.configure()
  for (const callId of ['image-0', 'image-0', 'image-1']) {
    f.events.push({ type: 'tool/call', seq: f.events.length, data: { name: 'generate_image', callId } })
  }
  const settled = await Promise.allSettled([f.run(0), f.run(1)])
  assert.ok(settled.every(item => item.status === 'rejected' && /already attempted|interrupted|usage/i.test(item.reason.message)))
  assert.equal(f.requests.length, 0)
  assert.equal(f.stored.length, 0)
})

test('two simultaneous calls with the same identity dispatch and save only once', async () => {
  const f = fixture()
  await f.configure()
  const outcomes = Promise.allSettled([f.run(0), f.run(0)])
  await setImmediate()
  const dispatched = f.requests.length
  for (const request of f.requests) request.done.resolve({ data: PNG })
  const settled = await outcomes
  assert.equal(dispatched, 1)
  assert.deepEqual(settled.map(item => item.status), ['fulfilled', 'rejected'])
  assert.match(settled[1].reason.message, /already attempted|replay/i)
  assert.equal(f.stored.length, 1)
})

for (const change of ['new user input', 'turn end']) {
  test(`${change} during concurrent journal reads revokes both stale image calls before spend`, async () => {
    const f = fixture({ count: 6 })
    await f.configure()
    const initialReads = deferred()
    let reads = 0
    f.agent.session.readEvents = async (start, end) => {
      const snapshot = f.events.slice(start, end)
      if (++reads <= 2) await initialReads.promise
      return snapshot
    }
    const outcomes = Promise.allSettled([f.run(0), f.run(1)])
    await setImmediate()
    assert.equal(reads, 2, 'both calls are paused on the old request before the change')
    f.events.push(change === 'new user input'
      ? { type: 'user/message', seq: f.events.length, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Generate one separate image of a car instead.' }] } }
      : { type: 'turn/end', seq: f.events.length, data: { turn: 1 } })
    initialReads.resolve()
    const settled = await outcomes
    assert.ok(settled.every(item => item.status === 'rejected' && /current user message/i.test(item.reason.message)))
    assert.equal(f.requests.length, 0)
    assert.equal(f.stored.length, 0)
  })
}

test('a sibling settling during request validation does not invalidate the same user request', async () => {
  const f = fixture()
  await f.configure()
  let reads = 0
  f.agent.session.readEvents = async (start, end) => {
    const snapshot = f.events.slice(start, end)
    if (++reads <= 2) f.events.push({ type: 'tool/result', seq: f.events.length, data: { message: { toolCallId: 'unrelated' } } })
    return snapshot
  }
  const outcome = Promise.allSettled([f.run(0)])
  await setImmediate()
  const dispatched = f.requests.length
  for (const request of f.requests) request.done.resolve({ data: PNG })
  const settled = await outcome
  assert.equal(dispatched, 1, 'harmless sibling results must not revoke the current image request')
  assert.equal(settled[0].status, 'fulfilled')
})
