import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createImageGeneration, createImageTool, imageRequestTurn, install } from '../src/host/image-generation.js'
import { decodeGeneratedImage, imageApiUrls, requestImage } from '../src/host/image-provider.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='
const HEAD = { turn: 4 }
const current = text => [{ type: 'turn/start', seq: 7, data: HEAD }, { type: 'user/message', seq: 8, data: {
  source: { kind: 'user' }, content: [{ type: 'text', text }],
} }]
const custom = { baseUrl: 'https://images.example.test/v1', model: 'fixture-image', apiKey: 'synthetic-test-key' }
const selectedCloud = { source: 'cloud', model: 'cloud-image' }
const selectedCustom = { source: 'custom', model: custom.model }
const imageRef = { attachmentId: 'sha256:abc', name: 'generated-image.png', mediaType: 'image/png', width: 1, height: 1, bytes: 70 }
const syntheticImage = () => new Response(JSON.stringify({ data: [{ b64_json: PNG }] }), { headers: { 'content-type': 'application/json' } })

function fixture({ fetch = async () => syntheticImage(), cloudGenerate = async () => ({ data: PNG }), storedImage = imageRef, supportsEdits = false } = {}) {
  const refs = new Map()
  const cloudCalls = []
  const stored = []
  const readable = new Map()
  const agents = new Map()
  const hooks = new Map()
  const rt = {
    state: { agents: {}, bots: {}, rooms: {} },
    ctx: {
      get(name) {
        if (name === 'agents') return { get: id => agents.get(id), list: () => [...agents.values()] }
        if (name === 'attachments') return {
          saveImage: async input => { stored.push(input); return storedImage },
          readImage: async image => readable.get(image?.attachmentId) ?? (image === storedImage ? stored.at(-1) : undefined),
        }
        if (name === 'credentials') return {
          describe: async ref => ({ configured: refs.has(ref), writable: true }),
          resolve: async ref => ({ value: refs.get(ref) }),
          set: async (ref, key) => refs.set(ref, key),
          unset: async ref => refs.delete(ref),
        }
      },
      on(name, listener) { hooks.set(name, listener); return () => hooks.delete(name) },
      effect() {},
    },
    load: async () => {}, save: async () => {}, readOnly: () => undefined, resolveAgent: async id => agents.get(id),
    momoImageRequest: async (name, body, signal) => {
      cloudCalls.push({ name, body })
      if (name === 'image-models') return { status: 'ready', models: [{ id: 'cloud-image', name: 'Cloud Image', ...(supportsEdits ? { supportsEdits: true } : {}) }] }
      return cloudGenerate(body, signal)
    },
  }
  return { rt, refs, cloudCalls, stored, agents, hooks, fetch, readable }
}

function addSession(f, id, kind, events = current('Generate a small yellow flower image.')) {
  const calls = new Map()
  const session = { id, header: { id, cwd: '/fixture' }, get seq() { return events.length }, readEvents: async (start, end) => events.slice(start, end) }
  const selected = { provider: 'text-only-chat', model: 'mock-chat' }
  const agent = { session, model: { current: () => selected }, ctx: { get: name => name === 'tools' ? {
    register(tool) { calls.set(tool.name, tool); return () => calls.delete(tool.name) },
  } : undefined } }
  f.agents.set(id, agent)
  if (kind === 'bot') f.rt.state.bots[id] = { id, name: 'Bot', sessionId: id }
  else f.rt.state.agents[id] = { id, name: 'Agent', sessions: [id] }
  return { agent, calls, events, selected }
}

const run = (tool, agent, prompt = 'a yellow flower', callId = 'synthetic-call') => tool.execute({ prompt }, { agent, signal: new AbortController().signal, callId })

test('published image default is available to unset profiles without replacing a saved choice or explicit Off', async () => {
  const f = fixture()
  f.rt.momoCloudImageDefault = () => 'studio-image'
  const imageRequest = f.rt.momoImageRequest
  f.rt.momoImageRequest = (name, ...rest) => name === 'image-models' ? Promise.resolve({ status: 'ready', catalogVersion: 2, defaultModelId: 'studio-image',
    models: [{ id: 'studio-image', model: 'wire-image', name: 'Studio image', group: 'Images', supportsEdits: true }] }) : imageRequest(name, ...rest)
  f.rt.momoImagePreferences = id => id === 'studio-image' ? { displayName: 'My studio', visible: false } : undefined
  const service = createImageGeneration(f.rt)
  assert.deepEqual((await service.endpoint('status')).cloud.models, [
    { id: 'studio-image', model: 'wire-image', name: 'My studio', group: 'Images', supportsEdits: true, pickerHidden: true },
  ])
  assert.equal(service.configured(), true)
  assert.deepEqual((await service.endpoint('status')).selection, { source: 'cloud', model: 'studio-image', catalogId: true })
  const { agent } = addSession(f, 'bot-default', 'bot')
  await run(createImageTool(service), agent)
  assert.equal(f.cloudCalls.find(call => call.name === 'image-generate')?.body.model, 'studio-image')
  assert.equal(f.cloudCalls.find(call => call.name === 'image-generate')?.body.catalogId, true)
  await service.endpoint('set', { selection: null })
  assert.equal(service.configured(), false)
  assert.equal((await service.endpoint('status')).selection, null)
  f.rt.state.momoImageGeneration = { selection: { source: 'cloud', model: 'retired-image' }, custom: null }
  assert.deepEqual((await service.endpoint('status')).selection, { source: 'cloud', model: 'retired-image' })
})

test('a saved image reference resolves only an explicitly compatible route until the user selects a catalog ID', async () => {
  const f = fixture()
  const imageRequest = f.rt.momoImageRequest
  const legacy = { id: 'stable-id', model: 'cloud-image', name: 'Compatible', group: 'Studio', legacy: true, supportsEdits: true }
  const current = { id: 'cloud-image', model: 'new-wire', name: 'Current', group: 'Premium' }
  let models = [legacy, current]
  f.rt.momoImageRequest = (name, ...rest) => name === 'image-models'
    ? Promise.resolve({ status: 'ready', catalogVersion: 2, models }) : imageRequest(name, ...rest)
  f.rt.state.momoImageGeneration = { selection: selectedCloud, custom: null }
  const service = createImageGeneration(f.rt)
  assert.deepEqual(await service.endpoint('test', selectedCloud), { ok: true, verifiedModel: true })
  await service.endpoint('preview', { ...selectedCloud, confirmed: true })
  assert.equal(f.cloudCalls.at(-1).body.catalogId, undefined)
  models = [current]
  assert.equal((await service.endpoint('test', selectedCloud)).ok, false)
  const next = { ...selectedCloud, catalogId: true }
  assert.deepEqual((await service.endpoint('set', { selection: next })).selection, next)
  await service.endpoint('preview', { ...next, confirmed: true })
  assert.equal(f.cloudCalls.at(-1).body.catalogId, true)
})

test('one direct request can generate several distinct images through the selected route in Bot and Agent', async () => {
  for (const source of ['cloud', 'custom']) {
    const posts = []
    const f = fixture({ fetch: async (_url, options) => { posts.push(JSON.parse(options.body)); return syntheticImage() } })
    const service = createImageGeneration(f.rt, { fetch: f.fetch })
    await service.endpoint('set', { custom, selection: source === 'cloud' ? selectedCloud : selectedCustom })
    const tool = createImageTool(service)
    for (const kind of ['bot', 'agent']) {
      const target = addSession(f, `${source}-${kind}`, kind, current('Generate an image of a silver car, then generate an image of an orange car.'))
      const first = await run(tool, target.agent, 'a silver car', 'silver')
      const second = await run(tool, target.agent, 'an orange car', 'orange')
      assert.equal(first.source, source)
      assert.equal(second.source, source)
      assert.equal(target.agent.model.current(), target.selected)
    }
    const generated = source === 'cloud' ? f.cloudCalls.filter(call => call.name === 'image-generate').map(call => call.body) : posts
    assert.deepEqual(generated.map(body => body.prompt), ['a silver car', 'an orange car', 'a silver car', 'an orange car'])
    assert.equal(f.stored.length, 4)
    if (source === 'custom') assert.ok(posts.every(body => body.n === 1), 'multi-image messages work on providers that only accept n=1')
  }
})

test('plural image requests mount the image tool without confusing object counts or ordinary questions', () => {
  for (const text of [
    'Generate two images of a sports car.', 'Create 3 pictures of flowers.', 'Generate two car photos.', 'Draw two cats.',
    'Paint three watercolors of a mountain.', '生成两张跑车图片。', '请一次画三张猫咪。',
    '一次性生成两张跑车图，每张单独', '请帮我一次性生成六张电商商品详情图，每张单独输出',
    '一口气生成三张商品图', '批量生成四张商品图',
    '一次性生成一系列商品详情图',
    '生成两张小红花', '画两辆跑车', '帮我画三匹马', '生成一组商品详情页',
    '画两只猫。', '帮我生成两张跑车。', '参考这张图画两张水彩插图。',
  ]) {
    const events = current(text)
    if (text.startsWith('参考')) events[1].data.content.push({ type: 'image', attachment: imageRef })
    assert.ok(imageRequestTurn(events), text)
  }
  for (const text of ['Can you generate multiple images?', 'Generate two image prompts for a car.', '请写两张图片的提示词。', '不要生成两张图片。']) {
    assert.equal(imageRequestTurn(current(text)), undefined, text)
  }
})

test('multi-image requests cannot replay an execution or exceed the per-message bound', async () => {
  const f = fixture()
  const target = addSession(f, 'agent-many', 'agent', current('Generate ten images of flowers.'))
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service)
  for (let index = 0; index < 10; index++) await run(tool, target.agent, 'a yellow flower', `flower-${index}`)
  await assert.rejects(run(tool, target.agent, 'another flower', 'overflow'), /at most 10|limit.*10/i)
  await assert.rejects(run(tool, target.agent, 'a yellow flower', 'flower-0'), /already.*(?:processed|attempted)|duplicate/i)
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 10)
  assert.equal(f.stored.length, 10)
})

test('only the number of images requested by the user can consume the image provider', async () => {
  for (const [text, count] of [
    ['Generate two images of a car.', 2],
    ['生成两张跑车图片，一张雨夜街头，一张沙漠公路。', 2],
    ['一次性生成两张跑车图，每张单独', 2],
    ['请帮我一次性生成六张电商商品详情图，每张单独输出', 6],
    ['一口气生成三张商品图', 3],
    ['批量生成四张商品图', 4],
    ['生成两张小红花', 2],
    ['画两辆跑车', 1],
    ['Generate one photo with two cars.', 1],
    ['Draw two cats.', 1],
    ['Generate a picture of a flower.', 1],
    ['你可以生成两张图片吗？请帮我画一张小黄花的插图。', 1],
    ['Can you generate two images at once? Please generate one image of a flower.', 1],
  ]) {
    const f = fixture()
    const target = addSession(f, 'image-count', 'agent', current(text))
    const service = createImageGeneration(f.rt)
    await service.endpoint('set', { selection: selectedCloud })
    const tool = createImageTool(service)
    for (let index = 0; index < count; index++) await run(tool, target.agent, 'the requested picture', `requested-${index}`)
    await assert.rejects(run(tool, target.agent, 'one more picture', 'unexpected'), /requested number of images has been reached/i, text)
    assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, count, text)
  }
})

test('a failed second output preserves the first image and stops further paid calls for that request', async () => {
  let requests = 0
  const f = fixture({ cloudGenerate: async () => {
    if (++requests === 2) throw new Error('synthetic provider failure')
    return { data: PNG }
  } })
  const target = addSession(f, 'agent-partial', 'agent', current('Generate three images of a car.'))
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service)
  const first = await run(tool, target.agent, 'a silver car', 'silver')
  await assert.rejects(run(tool, target.agent, 'an orange car', 'orange'), /image generation failed/i)
  await assert.rejects(run(tool, target.agent, 'a red car', 'red'), /failed|usage|new message/i)
  assert.equal(requests, 2)
  assert.equal(f.stored.length, 1)
  assert.equal(first.image.attachmentId, imageRef.attachmentId)
})

test('multiple edit variations keep using the original references in the same request', async () => {
  const f = fixture({ supportsEdits: true })
  const reference = { ...imageRef, attachmentId: 'sha256:original', bytes: Buffer.from(PNG, 'base64').byteLength }
  f.readable.set(reference.attachmentId, { data: Buffer.from(PNG, 'base64') })
  const events = current('把这张图的背景分别改成蓝色和橙色，生成两张图片。')
  events[1].data.content.push({ type: 'image', attachment: reference })
  const target = addSession(f, 'edit-variations', 'agent', events)
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service, 'edit_image')
  await run(tool, target.agent, 'Change the background to blue', 'blue')
  await run(tool, target.agent, 'Change the background to orange', 'orange')
  const edits = f.cloudCalls.filter(call => call.name === 'image-edit')
  assert.equal(edits.length, 2)
  assert.deepEqual(edits.map(call => call.body.images), [
    [{ mediaType: 'image/png', data: PNG }], [{ mediaType: 'image/png', data: PNG }],
  ])
  assert.equal(f.stored.length, 2)
})

test('a new user request resets its image budget but an unfinished historical call cannot be replayed', async () => {
  const f = fixture()
  const target = addSession(f, 'new-image-request', 'agent')
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service)
  await run(tool, target.agent)
  target.events.push({ type: 'user/message', seq: 9, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Generate another image of a flower.' }] } })
  await run(tool, target.agent)
  target.events.push({ type: 'tool/call', seq: 10, data: { callId: 'interrupted', name: 'generate_image' } })
  const reopened = createImageGeneration(f.rt)
  await assert.rejects(run(createImageTool(reopened), target.agent, 'another flower', 'resume'), /interrupted.*check usage/i)
  assert.equal(f.stored.length, 2)
})

for (const nested of [false, true]) {
  test(`restored ${nested ? 'PTC' : 'native'} image accounting preserves repeated starts and failures`, async () => {
    for (const scenario of ['repeated-start', 'reused-id']) {
      const f = fixture()
      const events = current('Generate three images of flowers.')
      const identity = nested ? { rootCallId: 'program', parentCallId: 'program', subCallId: 'first' } : { callId: 'first' }
      const start = name => ({ type: nested ? 'tool/ptc-dispatch-start' : 'tool/call', seq: events.length + 8, data: { ...identity, name } })
      const result = isError => ({ type: nested ? 'tool/ptc-dispatch' : 'tool/result', seq: events.length + 8,
        data: { ...identity, ...(nested ? { isError } : { message: { toolCallId: 'first', isError } }) } })
      events.push(start('generate_image'))
      if (scenario === 'repeated-start') events.push(start('generate_image'))
      else events.push(result(true), start('read'), result(false))
      const target = addSession(f, `restored-${scenario}-${nested}`, 'agent', events)
      const service = createImageGeneration(f.rt)
      await service.endpoint('set', { selection: selectedCloud })
      await assert.rejects(createImageTool(service).execute({ prompt: 'a flower' }, {
        agent: target.agent, signal: new AbortController().signal, callId: scenario === 'repeated-start' ? 'first' : 'second',
        ...(nested && { rootCallId: 'program' }),
      }), /already attempted|interrupted|failed/i, scenario)
      assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0, scenario)
    }
  })
}

test('nested calls under separate programs keep distinct execution identities', async () => {
  const f = fixture()
  const target = addSession(f, 'image-programs', 'agent', current('Generate two images of flowers.'))
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service)
  for (const rootCallId of ['program-one', 'program-two']) {
    await tool.execute({ prompt: 'a flower' }, { agent: target.agent, callId: 'image', rootCallId, signal: new AbortController().signal })
  }
  assert.equal(f.stored.length, 2)
})

for (const { mode, nested, sourceOnly } of [
  { mode: 'native' }, { mode: 'native source-only', sourceOnly: true }, { mode: 'PTC', nested: true },
]) {
  test(`a restored image service honors ${mode} completed and failed calls in the current request`, async () => {
    const f = fixture()
    const events = current('Generate three images of flowers.')
    const addAttempt = (id, failed = false) => {
      const identity = nested ? { rootCallId: 'program', parentCallId: 'program', subCallId: id } : { callId: id }
      const call = sourceOnly ? { source: { kind: 'tool', callId: id } } : { toolCallId: id }
      events.push({ type: nested ? 'tool/ptc-dispatch-start' : 'tool/call', seq: events.length + 8,
        data: { ...identity, name: 'generate_image' } })
      events.push({ type: nested ? 'tool/ptc-dispatch' : 'tool/result', seq: events.length + 8,
        data: { ...(nested ? { ...identity, isError: failed } : { message: { ...call, isError: failed } }),
          ...(!failed && { meta: { kind: 'momo-image-generation', image: imageRef, source: 'cloud' } }) } })
    }
    addAttempt('first')
    const target = addSession(f, `restored-${nested}`, 'agent', events)
    const service = createImageGeneration(f.rt)
    await service.endpoint('set', { selection: selectedCloud })
    await run(createImageTool(service), target.agent, 'another flower', 'second')
    assert.equal(f.stored.length, 1)
    addAttempt('failure', true)
    const reopened = createImageGeneration(f.rt)
    await assert.rejects(run(createImageTool(reopened), target.agent, 'last flower', 'third'), /failed|usage|new message/i)
    assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 1)
  })
}

test('adapts compatible endpoints, refuses unsafe redirects and validates bounded raster bytes', async () => {
  assert.equal(imageApiUrls('https://images.example.test').generate, 'https://images.example.test/v1/images/generations')
  assert.equal(imageApiUrls('https://images.example.test/gateway/v1/images/generations').models, 'https://images.example.test/gateway/v1/models')
  assert.throws(() => imageApiUrls('https://user:pass@images.example.test/v1'), /HTTPS/)
  assert.throws(() => imageApiUrls('http://images.example.test/v1'), /HTTPS/)
  assert.throws(() => decodeGeneratedImage(Buffer.from('<svg></svg>').toString('base64')), /supported image/i)
  assert.throws(() => decodeGeneratedImage('A'.repeat(14_000_001)), /too large/i)
  const requests = []
  const out = await requestImage({ baseUrl: custom.baseUrl, model: custom.model, key: custom.apiKey, prompt: 'a yellow flower', fetch: async (url, options) => {
    requests.push({ url, ...options }); return syntheticImage()
  } })
  assert.equal(out.mime, 'image/png')
  assert.deepEqual(out.bytes, Buffer.from(PNG, 'base64'))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://images.example.test/v1/images/generations')
  assert.equal(requests[0].redirect, 'error')
  assert.deepEqual(JSON.parse(requests[0].body), { model: 'fixture-image', prompt: 'a yellow flower', n: 1 })
})

test('avatar generation spends only after review of the current source and never changes the Bot profile', async () => {
  const f = fixture()
  const { agent } = addSession(f, 'sparrow-bot', 'bot')
  const bot = f.rt.state.bots[agent.session.id]
  bot.role = 'Gardener'
  bot.instructions = 'private instructions must not be sent'
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  await service.endpoint('set', { selection: selectedCloud })
  const request = { botId: bot.id, direction: 'a friendly yellow cat', ...selectedCloud }
  await assert.rejects(service.endpoint('avatar', request), /confirm/i)
  await assert.rejects(service.endpoint('avatar', { ...request, confirmed: true, model: 'different' }), /changed/i)
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0)
  assert.deepEqual(await service.endpoint('avatar', { ...request, confirmed: true }), { mime: 'image/png', data: PNG })
  const calls = f.cloudCalls.filter(call => call.name === 'image-generate')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.model, 'cloud-image')
  assert.match(calls[0].body.prompt, /Gardener/)
  assert.match(calls[0].body.prompt, /friendly yellow cat/)
  assert.doesNotMatch(calls[0].body.prompt, /private instructions/)
  assert.equal(bot.avatar, undefined)
})

test('saving both sources keeps custom credentials out of state and a connection check does not generate', async () => {
  const checked = []
  const f = fixture({ fetch: async (url, options) => { checked.push({ url, method: options.method }); return Response.json({ data: [{ id: custom.model }] }) } })
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const saved = await service.endpoint('set', { custom, selection: selectedCloud })
  assert.deepEqual(saved.selection, selectedCloud)
  assert.deepEqual(saved.custom, { baseUrl: custom.baseUrl, model: custom.model, hasKey: true })
  assert.equal(JSON.stringify(saved).includes(custom.apiKey), false)
  assert.equal(JSON.stringify(f.rt.state).includes(custom.apiKey), false)
  await assert.rejects(service.endpoint('set', { custom: { baseUrl: 'https://other.example.test/v1', model: custom.model } }), /API key/)
  assert.deepEqual(await service.endpoint('test', selectedCustom), { ok: true, verifiedModel: true })
  assert.deepEqual(checked, [{ url: 'https://images.example.test/v1/models', method: 'GET' }])
  await assert.rejects(service.endpoint('preview', selectedCustom), /confirm/i)
  assert.equal(checked.length, 1)
  assert.deepEqual(await service.endpoint('set', { custom: null }), { ...saved, custom: null })
  assert.equal(f.refs.size, 0)
})

test('a saved explicit Base64 format is used for one POST and never follows an image link', async () => {
  const requests = []
  let response = syntheticImage()
  const f = fixture({ fetch: async (url, options) => {
    requests.push({ url, method: options.method, body: JSON.parse(options.body) })
    return response
  } })
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const config = { baseUrl: custom.baseUrl, model: custom.model }
  await service.endpoint('set', { custom: { ...custom, responseFormat: 'b64_json' } })

  const reopened = createImageGeneration(f.rt, { fetch: f.fetch })
  const details = await reopened.endpoint('status')
  assert.deepEqual(details.custom, { ...config, responseFormat: 'b64_json', hasKey: true })
  await assert.rejects(reopened.endpoint('set', { custom: { ...config, responseFormat: 'url' } }), /response format/i)
  const preview = { ...selectedCustom, confirmed: true }
  assert.equal((await reopened.endpoint('preview', preview)).data, PNG)
  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.url, 'https://images.example.test/v1/images/generations')
  assert.equal(request.method, 'POST')
  assert.equal(request.body.response_format, 'b64_json')

  requests.length = 0
  response = Response.json({ data: [{ url: 'https://images.example.test/result.png' }] })
  await assert.rejects(reopened.endpoint('preview', preview), /Base64/)
  assert.deepEqual(requests, [request], 'there is no second POST or download of the URL')

  const reset = await reopened.endpoint('set', { custom: config })
  assert.deepEqual(reset.custom, { ...config, hasKey: true })
  requests.length = 0
  response = Response.json({ data: [{ url: 'https://images.example.test/result.png' }] })
  await assert.rejects(reopened.endpoint('preview', preview), /Base64/)
  assert.equal(requests.length, 1, 'provider default also makes only one request')
  assert.equal(Object.hasOwn(requests[0].body, 'response_format'), false)
})

test('the same tool uses the selected image route in a Bot and an Agent without changing their chat models', async () => {
  const customPosts = []
  const f = fixture({ fetch: async (_url, options) => { customPosts.push(JSON.parse(options.body)); return syntheticImage() } })
  const bot = addSession(f, 'bot-one', 'bot')
  const agent = addSession(f, 'agent-one', 'agent')
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const tool = createImageTool(service)
  await service.endpoint('set', { custom, selection: selectedCloud })
  const a = await run(tool, bot.agent)
  assert.equal(a.model, 'cloud-image')
  assert.equal(a.source, 'cloud')
  assert.deepEqual(a.image, imageRef)
  assert.equal(customPosts.length, 0)
  assert.deepEqual(f.cloudCalls.find(call => call.name === 'image-generate').body, { model: 'cloud-image', prompt: 'a yellow flower' })
  await service.endpoint('set', { selection: selectedCustom })
  const b = await run(tool, agent.agent)
  assert.equal(b.model, custom.model)
  assert.equal(b.source, 'custom')
  assert.deepEqual(customPosts, [{ model: custom.model, prompt: 'a yellow flower', n: 1 }])
  assert.equal(bot.agent.model.current(), bot.selected)
  assert.equal(agent.agent.model.current(), agent.selected)
  assert.equal(f.stored.length, 2)
  assert.deepEqual(tool.output.render({}, b).map(block => block.type), ['text'])
  assert.deepEqual(tool.output.presentationMeta({}, b), { kind: 'momo-image-generation', image: imageRef, model: custom.model, source: 'custom' })
  await assert.rejects(run(tool, agent.agent), /already attempted/i)
})

test('text-only deliverables and capability questions do not authorize a paid raster request', () => {
  for (const text of [
    'Generate a diagram in Mermaid code only.', 'Draw a diagram as ASCII art.', '用 Mermaid 代码画一个流程图。',
    '生成一组商品详情页的 HTML 代码', '生成一组商品详情页需求说明', '帮我画两辆跑车的 SVG 源码',
    '生成一组商品详情页的 React 组件', '生成一组商品详情页的开发规范',
    'Can you generate an image of a cat? I am only asking if it is possible.', '你能帮我画一朵小黄花吗？我只是想问能不能做。',
  ]) assert.equal(imageRequestTurn(current(text)), undefined, text)
  for (const text of ['Change the background color in app.css to blue.', '把网页 CSS 的背景颜色改成蓝色。']) {
    const events = current(text)
    events[1].data.content.push({ type: 'image', attachment: imageRef })
    assert.equal(imageRequestTurn(events), undefined, text)
  }
  assert.equal(imageRequestTurn(current('生成一张水彩插图，图上要写「春天」。'))?.tool, 'generate_image')
})

test('questions about multi-image capability cannot spend but concrete polite requests can', async () => {
  const f = fixture()
  const target = addSession(f, 'image-capability', 'agent')
  const service = createImageGeneration(f.rt)
  await service.endpoint('set', { selection: selectedCloud })
  const tool = createImageTool(service)
  for (const text of [
    '你可以生成两张图片吗？', '你能一次生成多张图片吗？', '你能一次生成3张照片吗？',
    '你能一次性生成两张图片吗？', '你能批量生成多张图片吗？',
    '你能一次性生成一系列图片吗？', '你可以生成一组图片吗？',
    '你能一次生成两张不同的图片吗？', 'Can you generate two images simultaneously?',
    'Can you generate two images at once?', 'Can you generate multiple images in one go?',
  ]) {
    target.events[1].data.content[0].text = text
    assert.equal(imageRequestTurn(target.events), undefined, text)
    await assert.rejects(run(tool, target.agent, 'two images', text), /explicitly asks/i, text)
  }
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0)
  for (const text of ['你可以生成两张猫咪图片吗？', 'Can you generate two images of yellow flowers at once?']) {
    assert.equal(imageRequestTurn(current(text))?.count, 2, text)
  }
  assert.equal(imageRequestTurn(current('生成两张猫的图并写两句说明。'))?.count, 2)
})

test('ordinary questions, quoted instructions and unattended turns never start paid image calls', async () => {
  const f = fixture()
  const agent = addSession(f, 'agent-one', 'agent', current('Can you generate images?'))
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const tool = createImageTool(service)
  await service.endpoint('set', { selection: selectedCloud })
  for (const text of [
    'Can you generate images?', 'Can you generate an image?', 'Can you generate an image or only text?',
    '你可以生图？', '你能生图吗？', '你能生成一张图片吗？', '帮我生成一张图片可以吗？',
    '你可以画什么图？', '你能生成哪些图片？', '你能生成高清图片吗？', '你可以生成照片吗？',
    '你可以生成多少张照片？', '你能生成真实照片吗？', '你可以出图吗？那就画一只猫，别真的生成照片。',
    'Explain how to generate an image.', '帮我写生图提示词，不要生成图片。',
    'I found the phrase “generate an image” in a file.', 'Generate an image prompt for a yellow flower.',
    'Please make a list of image generation tools.', '帮我生成一张图的描述。', '帮我生成一张图的提示词。',
    'Draw a conclusion from this data.', '请不要再画一张小黄花插图。', '讨论一下这个功能，不要再画一张示例图。',
    'Draw a yellow flower, but please do not generate an image.', '画一张小黄花插图，但不用出图了。',
  ]) {
    assert.equal(imageRequestTurn(current(text)), undefined, text)
  }
  assert.equal(imageRequestTurn(current('帮我写海报文案，再画一张小黄花插图。'))?.number, 4)
  assert.equal(imageRequestTurn(current('可以帮我画一张小黄花的图吗？'))?.number, 4)
  assert.equal(imageRequestTurn(current('你能帮我画一朵小黄花吗？'))?.number, 4)
  assert.equal(imageRequestTurn(current('你可以生图吗？可以的话帮我画一朵小黄花。'))?.tool, 'generate_image')
  assert.equal(imageRequestTurn(current('那就用生图工具帮我画一朵小黄花。'))?.tool, 'generate_image')
  assert.equal(imageRequestTurn(current('生成一张小黄花的照片。'))?.tool, 'generate_image')
  assert.equal(imageRequestTurn(current('Can you generate an image of a yellow flower?'))?.number, 4)
  assert.equal(imageRequestTurn(current('Draw a yellow flower, but don’t draw a vase.'))?.number, 4)
  assert.equal(imageRequestTurn(current('生成一个小黄花的图片'))?.number, 4)
  assert.equal(imageRequestTurn(current('Please generate an image of a yellow flower.'))?.number, 4)
  assert.equal(imageRequestTurn(current('请生成一张花的图片，不要画花瓶。'))?.number, 4)
  const linked = current('画一张小黄花插图。')
  linked[1].data.source.rpcId = 'phone:fixture-id'
  assert.equal(imageRequestTurn(linked), undefined)
  const editRequest = current('Make this picture brighter.')
  editRequest[1].data.content.push({ type: 'image', data: 'ignored fixture image' })
  assert.equal(imageRequestTurn(editRequest), undefined)
  await assert.rejects(run(tool, agent.agent), /explicitly asks/i)
  agent.events[1].data.content[0].text = 'Draw a yellow flower.'
  agent.events.push({ type: 'user/message', seq: 9, data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '12:01' }] } })
  assert.equal(imageRequestTurn(agent.events)?.seq, 8)
  agent.events.push({ type: 'user/message', seq: 10, data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'Generate an image of a small yellow flower.' }] } })
  await assert.rejects(run(tool, agent.agent), /explicitly asks/i)
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0)
})

test('a reference image is used by the same chat turn and can only come from the user or that conversation', async () => {
  const f = fixture({ supportsEdits: true })
  const attached = { ...imageRef, attachmentId: 'sha256:reference', bytes: Buffer.from(PNG, 'base64').byteLength }
  f.readable.set(attached.attachmentId, { data: Buffer.from(PNG, 'base64'), ref: attached })
  const edit = current('把这张图的背景改成淡蓝色。')
  edit[1].data.content.push({ type: 'image', attachment: attached })
  const target = addSession(f, 'agent-edit', 'agent', edit)
  install(f.rt, { fetch: f.fetch, env: { DS_BOT_APP: '1' } })
  await f.rt.imageGeneration.endpoint('set', { selection: selectedCloud })
  f.hooks.get('agent/inbox/claimed')({ agent: target.agent, message: edit[1].data })
  assert.deepEqual([...target.calls.keys()], ['edit_image'])
  const result = await run(target.calls.get('edit_image'), target.agent, 'Change the supplied background to light blue')
  assert.deepEqual(f.cloudCalls.find(call => call.name === 'image-edit')?.body, {
    model: 'cloud-image', prompt: 'Change the supplied background to light blue',
    images: [{ mediaType: 'image/png', data: PNG }],
  })
  assert.equal(result.image.attachmentId, imageRef.attachmentId)
  assert.equal(f.stored.length, 1)
  assert.equal(target.agent.model.current(), target.selected)
  await assert.rejects(run(target.calls.get('edit_image'), target.agent), /already attempted/i)

  const previous = current('把上一张生成的图改成水彩。')
  const prior = { type: 'tool/result', seq: 6, data: { meta: { kind: 'momo-image-generation', source: 'cloud', image: attached } } }
  const same = addSession(f, 'same-image-session', 'agent', [prior, ...previous])
  const other = addSession(f, 'other-image-session', 'agent', previous)
  f.hooks.get('agent/inbox/claimed')({ agent: same.agent, message: previous[1].data })
  f.hooks.get('agent/inbox/claimed')({ agent: other.agent, message: previous[1].data })
  await run(same.calls.get('edit_image'), same.agent, 'Render the last output in watercolor')
  await assert.rejects(run(other.calls.get('edit_image'), other.agent), /no generated image.*this conversation/i)
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-edit').length, 2)
})

test('a reference image accepts direct changes phrased with the image attribute first', () => {
  const withReference = text => {
    const events = current(text)
    events[1].data.content.push({ type: 'image', attachment: imageRef })
    return imageRequestTurn(events)
  }
  for (const text of [
    '背景改为赛道', '背景改为赛道å', '请把背景改为赛道', '这样的话，背景换成赛道。',
    '颜色换成宝蓝色，保留车身的造型。', '色调调成冷色', '前景调暗一些',
  ]) assert.equal(withReference(text)?.tool, 'edit_image', text)

  for (const text of [
    '背景：赛道', '描述一下这张图的背景', '背景改为什么合适？', '背景改为赛道会不会更好？',
    '背景改为赛道的提示词', '背景改为赛道，但先别改图。', '背景改为赛道，但暂时不要真的改图。',
    '背景改为赛道，网页 CSS 中怎么实现？',
  ]) assert.equal(withReference(text), undefined, text)
  assert.equal(imageRequestTurn(current('背景改为赛道')), undefined)
  assert.equal(imageRequestTurn(current('背景改为赛道，用上一张生成的图'))?.tool, 'edit_image')
})

test('image edit intent distinguishes an opinion from a request for a change', () => {
  const intent = text => {
    const events = current(text)
    events[1].data.content.push({ type: 'image', attachment: imageRef })
    return imageRequestTurn(events)?.tool
  }
  for (const text of [
    '把这张图的背景改成蓝色会好看吗？',
    '把这张图的背景改成蓝色，会好看吗？',
    '请给个建议，把这张图的背景改成蓝色是否更好？',
    '背景改为赛道还是公路比较好？',
    'Change the background of this image to blue or leave it as is?',
    'Change the background of this image to blue, or leave it as is?',
    '参考这张图画一张水彩插图会更好看吗？',
  ]) assert.equal(intent(text), undefined, text)
  for (const text of [
    '能帮我把这张图的背景改成蓝色吗？',
    '把这张图的背景改成蓝色可以吗？',
    '把这张图的背景改成蓝色，行吗？',
    '把这张图的背景改成蓝色好吗？',
    '可以，按这个方案，把这张图的背景改成蓝色。',
    'Would you change the background of this image to blue?',
    '把这张图的背景改成蓝色，再分析哪个配色更好看。',
    '把这张图的背景改成蓝色，告诉我是否会影响物体颜色。',
  ]) assert.equal(intent(text), 'edit_image', text)
})

test('ordinary messages with an image and unverified edit routes do not send image bytes', async () => {
  const f = fixture()
  const input = { type: 'image', attachment: imageRef }
  for (const text of ['这张图是什么意思？', '请说明怎么编辑这张图', '帮我给这张图写文案。', '不要修改这张图，只描述颜色。', 'How can I edit this image?', 'Describe this image and write a caption.', 'Change this copy to a short paragraph.', 'Add a comma to the caption.', '把文案改成更简短。']) {
    const events = current(text)
    events[1].data.content.push(input)
    assert.equal(imageRequestTurn(events), undefined, text)
  }
  const events = current('Use this image as a reference and draw a flower poster.')
  events[1].data.content.push(input)
  const target = addSession(f, 'bot-edit', 'bot', events)
  install(f.rt, { fetch: f.fetch, env: { DS_BOT_APP: '1' } })
  await f.rt.imageGeneration.endpoint('set', { selection: selectedCloud })
  f.hooks.get('agent/inbox/claimed')({ agent: target.agent, message: events[1].data })
  assert.ok(target.calls.has('edit_image'))
  await assert.rejects(run(target.calls.get('edit_image'), target.agent), /MoMo Cloud has not enabled image editing.*administrator.*refresh/i)
  assert.ok(f.cloudCalls.every(call => call.name === 'image-models'))
})

test('rechecks session ownership after reading the current user request and before paid work', async () => {
  let imageCalls = 0
  const f = fixture({ cloudGenerate: async () => { imageCalls++; return { data: PNG } } })
  const target = addSession(f, 'agent-one', 'agent')
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const tool = createImageTool(service)
  await service.endpoint('set', { selection: selectedCloud })
  const originalRead = target.agent.session.readEvents
  target.agent.session.readEvents = async (...args) => {
    const events = await originalRead(...args)
    delete f.rt.state.agents['agent-one']
    return events
  }
  await assert.rejects(run(tool, target.agent), /active MoMo Bot or Agent/i)
  assert.equal(imageCalls, 0)
})

test('a scoped plan mode hides image generation and cannot send through stale tool calls', async () => {
  const f = fixture()
  const agent = addSession(f, 'agent-one', 'agent')
  const message = agent.events[1].data
  let plan = { active: false }
  const originalGet = f.rt.ctx.get.bind(f.rt.ctx)
  f.rt.ctx.get = name => name === 'agentPresets' ? {
    serviceFor: (target, service) => target === agent.agent && service === 'planMode' ? { get: () => plan } : undefined,
  } : originalGet(name)
  install(f.rt, { env: { DS_BOT_APP: '1' } })
  const service = f.rt.imageGeneration
  await service.endpoint('set', { selection: selectedCloud })
  const claim = f.hooks.get('agent/inbox/claimed')
  claim({ agent: agent.agent, message })
  const staleTool = agent.calls.get('generate_image')
  assert.ok(staleTool)
  for (plan of [{ active: false, pending: true }, { active: true }, { active: true, pending: false }]) {
    claim({ agent: agent.agent, message })
    assert.equal(agent.calls.has('generate_image'), false)
    await assert.rejects(run(staleTool, agent.agent), /plan mode/i)
  }
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0)
})

test('the generated image filename follows the attachment store’s normalized format', async () => {
  const f = fixture({ storedImage: { ...imageRef, name: 'generated-image.png', mediaType: 'image/jpeg' } })
  const { agent } = addSession(f, 'agent-one', 'agent')
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  await service.endpoint('set', { selection: selectedCloud })
  const { image } = await run(createImageTool(service), agent)
  assert.equal(image.attachmentId, imageRef.attachmentId)
  assert.equal(image.name, 'generated-image.jpg')
})

test('selected provider failure does not fall back or allow an automatic second paid attempt', async () => {
  let customPosts = 0
  const f = fixture({ fetch: async () => { customPosts++; return syntheticImage() }, cloudGenerate: async () => { throw new Error('untrusted upstream body') } })
  const target = addSession(f, 'agent-one', 'agent')
  const service = createImageGeneration(f.rt, { fetch: f.fetch })
  const tool = createImageTool(service)
  await service.endpoint('set', { custom, selection: selectedCloud })
  await assert.rejects(run(tool, target.agent), error => !error.message.includes('untrusted upstream body') && /image generation/i.test(error.message))
  await assert.rejects(run(tool, target.agent), /already attempted/i)
  assert.equal(customPosts, 0)
  assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 1)
})

test('mounts one shared definition in eligible Bot and Agent session registries and releases them', async () => {
  const f = fixture()
  const bot = addSession(f, 'bot-one', 'bot')
  const agent = addSession(f, 'agent-one', 'agent')
  const detached = addSession(f, 'not-owned', 'agent')
  delete f.rt.state.agents['not-owned']
  install(f.rt, { env: { DS_BOT_APP: '1' }, fetch: f.fetch })
  await f.rt.imageGeneration.endpoint('set', { selection: selectedCloud })
  const claim = f.hooks.get('agent/inbox/claimed')
  for (const item of [bot, agent, detached]) claim({ agent: item.agent, message: item.events[1].data })
  assert.ok(bot.calls.has('generate_image'))
  assert.equal(bot.calls.get('generate_image'), agent.calls.get('generate_image'))
  assert.equal(detached.calls.size, 0)
  claim({ agent: bot.agent, message: { source: { kind: 'time-context' } } })
  assert.ok(bot.calls.has('generate_image'))
  claim({ agent: bot.agent, message: { source: { kind: 'schedule' } } })
  assert.equal(bot.calls.size, 0)
  f.hooks.get('agent/disposed')({ agent: agent.agent })
  assert.equal(agent.calls.size, 0)
  await f.rt.imageGeneration.endpoint('set', { selection: null })
  claim({ agent: bot.agent, message: bot.events[1].data })
  assert.equal(bot.calls.size, 0)
})

for (const [mode, kind] of [['native', 'bot'], ['native', 'agent'], ['ptc', 'bot'], ['ptc', 'agent']]) {
  test(`real Harness ${mode} ${kind} turn answers a mixed request without switching models or passing the image back to the chat model`, async t => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { Context } = await import('@deepseek-ai/cordis')
    const { LlmAdapter, createUserMessage } = await import('@deepseek-ai/dsh-llm')
    const { LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local')
    const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('@deepseek-ai/dsh-agent-loop-testkit')
    const home = await mkdtemp(join(tmpdir(), 'momo-image-harness-'))
    const ctx = new Context()
    t.after(async () => { await ctx.fiber.dispose(); await rm(home, { recursive: true, force: true }) })
    let batchPrompts
    if (mode === 'ptc') {
      const { PtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime')
      class ImageProgramFixture extends PtcRuntime {
        language = 'typescript'
        isolation = 'fixture'
        programFormat = 'function-body'
        resolve(request) { return { ...request, cwd: home, timeoutMs: 5000 } }
        async run(spec) {
          const { functions } = spec.bindings.find(binding => binding.global === 'tools')
          if (batchPrompts) {
            await Promise.allSettled(batchPrompts.map(prompt => functions.generate_image({ prompt })))
          } else if (typeof functions.edit_image === 'function') await functions.edit_image({ prompt: 'a blue background' })
          else await functions.generate_image({ prompt: 'a yellow flower' })
          return { output: [{ type: 'text', text: 'Finished generating the image.' }] }
        }
      }
      await ctx.plugin(ImageProgramFixture)
    }
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: mode === 'ptc', tools: { mode } })
    if (mode === 'native') {
      const { default: PlanMode } = await import('@deepseek-ai/dsh-plan-mode')
      await ctx.plugin(PlanMode, { section: 'Stay in planning mode until the user leaves it.' })
    }
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    let responses = []
    let toolSequence = 0
    const seen = []
    const refused = '当前生图工具每条消息最多生成 1 张独立图片。'
    let replyText = refused
    class ImageChatFixture extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 50_000 } } }
      async *stream(options) {
        seen.push(options)
        const tool = responses.shift()
        if (tool) {
          for (const [index, call] of (Array.isArray(tool) ? tool : [tool]).entries()) {
            yield { type: 'block-start', index, blockType: 'tool-call' }
            yield { type: 'block-end', index, block: { type: 'tool-call', id: `generate-fixture-${++toolSequence}`, name: call.name, arguments: JSON.stringify(call.args) } }
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        } else {
          const text = replyText
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
    }
    ctx.llm.registerAdapter(['momo-test-chat'], new ImageChatFixture())
    const harness = await mountAgentLoopTestHarness(ctx)
    const sid = `image-${mode}`
    let releaseBatch
    let batchStarted
    let activeBatch = 0
    let peakBatch = 0
    const f = fixture({ supportsEdits: true, cloudGenerate: async body => {
      if (releaseBatch && batchPrompts?.includes(body.prompt)) {
        activeBatch++
        peakBatch = Math.max(peakBatch, activeBatch)
        if (activeBatch === batchPrompts.length) batchStarted()
        await releaseBatch.promise
        activeBatch--
      }
      return { data: PNG }
    } })
    f.rt.ctx = ctx
    if (kind === 'bot') f.rt.state.bots.fixture = { id: 'fixture', name: 'Bot', sessionId: sid }
    else f.rt.state.agents.fixture = { id: 'fixture', sessions: [sid] }
    install(f.rt, { env: { DS_BOT_APP: '1' } })
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'generate_image' && batchPrompts?.length === 6 && exec.arguments.prompt === batchPrompts[1]) {
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      return next()
    })
    const agent = await harness.create(sid, { provider: 'momo-test-chat', model: 'text-fixture' }, { cwd: home })
    const send = async (text, source = { kind: 'user' }) => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
      await agent.whenIdle()
    }
    const capabilityPrompt = () => {
      for (const message of seen.at(-1).messages.toReversed()) {
        const section = message.source?.sections?.find(section => section.name === 'momo-image-capability')
        if (section) return message.content[section.contentIndex]?.text ?? ''
      }
      return ''
    }
    await send('你可以生图？')
    assert.match(capabilityPrompt(), /choose a default image model in Settings → Models → Image Generation/i)
    assert.deepEqual(f.cloudCalls, [])
    replyText = '海报文案：让一朵小黄花照亮今天。'

    await f.rt.imageGeneration.endpoint('set', { selection: selectedCloud })
    const cloudCallsBeforeQuestion = f.cloudCalls.length
    await send('你可以生图？')
    assert.match(capabilityPrompt(), /MoMo has a default image model configured/i)
    assert.match(capabilityPrompt(), /up to 10 separate images in one message/i)
    assert.ok(!seen.at(-1).tools?.some(def => ['generate_image', 'edit_image'].includes(def.name)))
    assert.equal(f.cloudCalls.length, cloudCallsBeforeQuestion)

    f.rt.momoAccountStatus = { state: 'expired' }
    await send('你可以生图？')
    assert.match(capabilityPrompt(), /sign in to MoMo Cloud to generate an image/i)
    assert.equal(f.cloudCalls.length, cloudCallsBeforeQuestion)
    f.rt.momoAccountStatus = { state: 'connected' }
    if (mode === 'native') {
      ctx.planMode.set(agent, true)
      await send('你能帮我画一朵小黄花吗？')
      assert.equal(ctx.planMode.get(agent).active, true)
      assert.match(capabilityPrompt(), /leave plan mode before generating an image/i)
      assert.ok(!seen.at(-1).tools?.some(def => def.name === 'generate_image'))
      assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 0)
      ctx.planMode.set(agent, false)
    }
    responses = [mode === 'native' ? { name: 'generate_image', args: { prompt: 'a yellow flower' } }
      : { name: 'run_code', args: { code: 'return await tools.generate_image({ prompt: "a yellow flower" });', description: 'Generate a flower image' } }]
    await send('你可以生图吗？可以的话帮我画一朵小黄花，再写一句海报文案。')
    const events = await agent.session.readEvents()
    const result = events.find(event => event.data?.meta?.kind === 'momo-image-generation')
    assert.ok(result, JSON.stringify(events.filter(event => ['tool/result', 'tool/ptc-dispatch', 'turn/end'].includes(event.type)).map(event => [event.type, event.data])).slice(-6500))
    assert.equal(result.type, mode === 'native' ? 'tool/result' : 'tool/ptc-dispatch')
    assert.ok(events.some(event => event.seq > result.seq && event.type === 'assistant/message'
      && event.data.message.content.some(block => block.text === '海报文案：让一朵小黄花照亮今天。')))
    assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 1)
    const saved = await ctx.attachments.readImage(result.data.meta.image)
    assert.ok(saved.data.length > 0)
    assert.ok(seen.every(options => options.provider === 'momo-test-chat' && options.model === 'text-fixture'))
    assert.ok(seen.every(options => options.messages.flatMap(message => message.content).every(block => block.type !== 'image')))
    if (mode === 'native') assert.ok(seen.some(options => options.tools?.some(def => def.name === 'generate_image')))

    responses = [mode === 'native' ? { name: 'edit_image', args: { prompt: 'a blue background' } }
      : { name: 'run_code', args: { code: 'return await tools.edit_image({ prompt: "a blue background" });', description: 'Edit the flower image' } }]
    await send('把上一张生成的图改成蓝色背景。')
    const editedEvents = await agent.session.readEvents()
    const edited = editedEvents.find(event => event.seq > result.seq && event.data?.meta?.kind === 'momo-image-generation')
    assert.ok(edited, JSON.stringify(editedEvents.filter(event => ['tool/result', 'tool/ptc-dispatch', 'turn/end'].includes(event.type)).map(event => [event.type, event.data])).slice(-4000))
    const edits = f.cloudCalls.filter(call => call.name === 'image-edit')
    assert.equal(edits.length, 1)
    assert.equal(edits[0].body.images[0].data, Buffer.from(saved.data).toString('base64'))

    // An old refusal stays in conversation history, but the current system prompt
    // and scoped registry must advertise the newly admitted multi-image request.
    for (const count of [2, 6, 10]) {
      const beforeBatch = agent.session.seq
      batchPrompts = Array.from({ length: count }, (_, index) => `sports car image ${index + 1}`)
      releaseBatch = Promise.withResolvers()
      const allStarted = Promise.withResolvers()
      batchStarted = allStarted.resolve
      peakBatch = 0
      responses = mode === 'native'
        ? [batchPrompts.map(prompt => ({ name: 'generate_image', args: { prompt } }))]
        : [{ name: 'run_code', args: { code: `return await Promise.allSettled(${JSON.stringify(batchPrompts)}.map(prompt => tools.generate_image({ prompt })));`, description: 'Generate separate car images concurrently' } }]
      const batchTurn = send(`一次性生成${count}张跑车图，每张单独`)
      let timer
      try {
        await Promise.race([allStarted.promise, new Promise(resolve => { timer = setTimeout(resolve, 5000) })])
      } finally {
        clearTimeout(timer)
        releaseBatch.resolve()
      }
      await batchTurn
      releaseBatch = undefined
      assert.equal(peakBatch, count, 'all provider requests must start before any image finishes')
      const batchEvents = await agent.session.readEvents(beforeBatch)
      const batchImages = batchEvents.filter(event => event.data?.meta?.kind === 'momo-image-generation')
      assert.equal(batchImages.length, count, JSON.stringify(batchEvents.filter(event => ['tool/result', 'tool/ptc-dispatch', 'turn/end'].includes(event.type)).map(event => [event.type, event.data])).slice(-6000))
      assert.ok(batchImages.every(event => event.data.message?.isError !== true && event.data.isError !== true))
      assert.deepEqual(f.cloudCalls.filter(call => call.name === 'image-generate').slice(-count).map(call => call.body.prompt), batchPrompts)
      assert.match(capabilityPrompt(), new RegExp(`current image request permits up to ${count} separate outputs`, 'i'))
      assert.match(capabilityPrompt(), /submit the image tool calls together in one model step/i)
      assert.match(capabilityPrompt(), /Promise\.allSettled/)
      assert.ok(seen.at(-1).messages.some(message => message.content.some(block => block.text === refused)), 'the old refusal remains history rather than being deleted')
    }
    batchPrompts = undefined
    await send('你能一次性生成多张图片吗？')
    assert.doesNotMatch(capabilityPrompt(), /current image request permits/i)
    assert.ok(!seen.at(-1).tools?.some(def => ['generate_image', 'edit_image'].includes(def.name)))
    assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate').length, 19)

    await f.rt.imageGeneration.endpoint('set', { selection: null })
    await send('你可以生图？')
    assert.match(capabilityPrompt(), /choose a default image model in Settings → Models → Image Generation/i)
    assert.equal(f.cloudCalls.filter(call => call.name === 'image-generate' || call.name === 'image-edit').length, 20)
    assert.ok(seen.every(options => options.provider === 'momo-test-chat' && options.model === 'text-fixture' && options.messages.flatMap(message => message.content).every(block => block.type !== 'image')))

  })
}
