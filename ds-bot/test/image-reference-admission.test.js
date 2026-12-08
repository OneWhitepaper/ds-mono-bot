import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import jpeg from 'jpeg-js'
import { PNG } from 'pngjs'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import AttachmentStore from '@deepseek-ai/dsh-attachment-local'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { OCR_PROMPT } from '../src/host/constants.js'
import { accountModels } from '../src/host/momo-account.js'
import { IMAGE_GENERATION_META, IMAGE_GENERATION_TOOL } from '../src/shared/generated-image.js'

const RESULT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='
// The metadata makes re-encoding detectable even if the pixels survive.
const REFERENCE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHnRFWHRDb21tZW50AE1vTW8gZGVza3RvcCByZWZlcmVuY2XIS98NAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII='
const GREEN_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAADklEQVR4nGNg+A+FMAYAQ84H+fei4u8AAAAASUVORK5CYII='
const EDIT = 'Change the background of this picture to blue.'
const GENERATE_CAR = '请生成一张赛车插图。'
const EDIT_TRACK = '背景改为赛道'
const DESCRIBE_IMAGE = '请描述这张图。'
const ORDINARY_CHAT = '你可以生图吗？'
const MULTI_IMAGE_REQUESTS = {
  Agent: 'Generate two images: a silver car on a rainy street and an orange car on a desert road.',
  Bot: '生成两张跑车图片，一张雨夜街头银色跑车，一张沙漠公路橙色跑车。',
}
const PTC_IMAGE_REQUEST = '请生成三张跑车图片，一张雨夜街头银色跑车，一张沙漠公路橙色跑车，一张海边公路绿色跑车。'
const CAR_PROMPTS = ['A silver car on a rainy street', 'An orange car on a desert road']
const GREEN_CAR_PROMPT = 'A green car on a coastal road'
const CHAT_MODEL = { provider: 'image-admission-fixture', model: 'mock-chat' }
const GPT_MODEL = 'gpt-6.2-sol'
const CLOUD_CHAT_ROUTES = [
  { api: 'openai-completions', provider: 'momo-cloud', path: '/v1/chat/completions' },
  { api: 'openai-responses', provider: 'momo-cloud-responses', path: '/v1/responses' },
]
const IMAGE_MODEL = 'mock-image'
const CHAT_REPLY = 'Fixture reply.'
const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default
const fixtureText = message => message?.content.map(block => block.text ?? '').join('\n') ?? ''
const latestUserRequest = options => options.messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
const requestLine = message => fixtureText(message).split('\n', 1)[0]
const IMAGE_CALLS = new Map([
  [EDIT, { name: 'edit_image', prompt: 'Make the background blue' }],
  [GENERATE_CAR, { name: 'generate_image', prompt: 'A racing car' }],
  [EDIT_TRACK, { name: 'edit_image', prompt: 'Replace the background with a racetrack' }],
])

async function waitFor(condition, message) {
  const limit = Date.now() + 5000
  while (!condition() && Date.now() < limit) await delay(15)
  assert.ok(condition(), typeof message === 'function' ? message() : message)
}

function userContent(request, text) {
  const messages = request.input ?? request.messages
  for (const message of messages.toReversed()) {
    if (message.role !== 'user') continue
    const parts = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
    if (parts?.some(part => part.text?.startsWith(text))) return parts
  }
}

function assertChatPhoto(request, api, text) {
  assert.equal(request.model, GPT_MODEL)
  const parts = userContent(request, text)
  const imageUrl = api === 'openai-completions'
    ? parts.find(block => block.type === 'image_url')?.image_url?.url
    : parts.find(block => block.type === 'input_image')?.image_url
  assert.match(imageUrl ?? '', /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/]+=*$/)
}

function completionFrames(n, model, calls, text) {
  const frame = { id: `chat_${n}`, object: 'chat.completion.chunk', created: n, model }
  const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(({ name, arguments: args }, index) => ({
    index, id: `call_${n}_${index}`, type: 'function', function: { name, arguments: args },
  })) } : { role: 'assistant', content: text }
  return [
    { ...frame, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...frame, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] },
    '[DONE]',
  ]
}

function responsesFrames(n, call) {
  const output = { type: 'output_text', text: CHAT_REPLY, annotations: [] }
  const item = call
    ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, ...call }
    : { type: 'message', id: `msg_${n}`, status: 'completed', role: 'assistant', content: [output] }
  const opening = call ? { ...item, arguments: '' } : { ...item, status: 'in_progress', content: [] }
  const deltas = call
    ? [{ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments }]
    : [
        { type: 'response.content_part.added', output_index: 0, item_id: item.id, content_index: 0, part: { ...output, text: '' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: output.text },
      ]
  return [
    { type: 'response.output_item.added', output_index: 0, item: opening },
    ...deltas,
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `resp_${n}`, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]
}

async function mountCloudChat(t, root, catalog, requests, cloudReply) {
  const models = accountModels(catalog, [])
  const [{ api, id }] = models
  const { provider, path } = CLOUD_CHAT_ROUTES.find(route => route.api === api)
  let edited = false
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    if (request.url !== path) { response.writeHead(404).end(); return }
    const body = JSON.parse(raw)
    requests.push(body)
    let toolCall
    if (!edited && userContent(body, EDIT) && body.tools?.some(tool => (tool.function ?? tool).name === 'edit_image')) {
      edited = true
      const call = IMAGE_CALLS.get(EDIT)
      toolCall = { name: call.name, arguments: JSON.stringify({ prompt: call.prompt }) }
    }
    const n = requests.length
    const { calls = toolCall ? [toolCall] : [], text = CHAT_REPLY } = cloudReply?.(body) ?? {}
    const frames = api === 'openai-completions' ? completionFrames(n, body.model, calls, text) : responsesFrames(n, calls[0])
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(frames.map(frame => `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`).join(''))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  root.provide('credentials', { resolve: async () => ({ value: 'mock-local-chat' }) })
  await root.plugin(PiAi, { providers: { [provider]: {
    api, baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: 'MOCK_CLOUD_CHAT', models: models.filter(model => model.api === api),
  } } })
  return { provider, model: id }
}

async function fixture(t, { cloudCatalog, cloudReply, supportsEdits = true, vision = false, imageSteps = new Map(), imageReply, imageProgram } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'momo-image-admission-'))
  const dshHome = join(dir, 'dsh')
  const teamDir = join(dir, 'team')
  mkdirSync(teamDir)
  const previous = { DSH_HOME: process.env.DSH_HOME, DS_BOT_APP: process.env.DS_BOT_APP }
  process.env.DSH_HOME = dshHome
  process.env.DS_BOT_APP = '1'
  const root = new Context()
  t.after(async () => {
    try { await root.fiber.dispose() } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  if (imageProgram) {
    const { PtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime')
    class ImageProgramRuntime extends PtcRuntime {
      language = 'typescript'
      isolation = 'fixture'
      programFormat = 'function-body'
      resolve(request) { return { ...request, cwd: teamDir, timeoutMs: 5000 } }
      async run(spec) {
        const { functions } = spec.bindings.find(binding => binding.global === 'tools')
        await imageProgram(functions.generate_image)
        return { output: [{ type: 'text', text: CHAT_REPLY }] }
      }
    }
    await root.plugin(ImageProgramRuntime)
  }
  await mountAgentLoopTestDependencies(root, imageProgram ? { workingDirectory: true, tools: { mode: 'ptc' } } : undefined)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshHome, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshHome, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)

  const streams = []
  const cloud = []
  const chatRequests = []
  const events = []
  root.on('session/event', (session, event) => { events.push({ sessionId: session.id, event }) })
  const callCounts = new Map()
  let latestCallId = 0
  const modelInfo = (provider, id) => ({ provider, id, name: id, inputModalities: vision ? ['text', 'image'] : ['text'], context: { contextWindow: 128_000 } })
  class FixtureAdapter extends LlmAdapter {
    async listModels(provider) { return [modelInfo(provider, CHAT_MODEL.model)] }
    async resolveModel(provider, id) { return modelInfo(provider, id) }
    async *stream(options) {
      const request = latestUserRequest(options)
      if (request) streams.push(options)
      const text = requestLine(request)
      const requestId = request?.source?.rpcId ?? text
      const count = callCounts.get(requestId) ?? 0
      const fallbackCall = count === 0 ? IMAGE_CALLS.get(text) : undefined
      const step = imageSteps.get(text)?.[count]
      const calls = typeof step === 'function' ? step(request) : step ?? (fallbackCall ? [fallbackCall] : [])
      if (calls.length && calls.every(call => options.tools?.some(tool => tool.name === call.name))) {
        callCounts.set(requestId, count + 1)
        for (const [index, call] of calls.entries()) {
          const id = `call_image_reference_fixture_${++latestCallId}`
          const { name, prompt } = call
          const args = JSON.stringify(call.args ?? { prompt })
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: CHAT_REPLY }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: CHAT_REPLY } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const chatModel = cloudCatalog ? await mountCloudChat(t, root, cloudCatalog, chatRequests, cloudReply) : CHAT_MODEL
  if (!cloudCatalog) root.llm.registerAdapter([CHAT_MODEL.provider], new FixtureAdapter())
  await mountAgentLoopTestHarness(root)
  root.provide('agentDefaultModel', { currentSelection: () => ({ ...chatModel }), saveSelection: async () => {} })
  const routes = new Map()
  root.provide('connection', {
    fetch: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
    listen: () => () => {},
  })
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('skills', { register: () => () => {} })
  root.provide('commands', { list: () => [], registerFileReceiptResolver: () => () => {} })
  if (!root.get('fs')) root.provide('fs', { processPathFromHostPath: p => p, processPath: p => p, resolve: async p => p })
  await root.plugin(AttachmentStore, { dshHome })
  await root.plugin(FileUploads)
  await root.plugin(SessionController)
  const workspace = await root.workspaceRegistry.create(teamDir, 'Image references')
  let rt
  root.plugin({
    name: 'ds-bot-image-admission-fixture',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection', 'attachments', 'fileUploads'],
    apply(ctx) {
      rt = createRuntime(ctx, { home: join(dir, 'bot-home'), memory: false })
      rt.momoImageRequest = async (action, body, signal) => {
        if (action === 'image-models') return { status: 'ready', models: [{ id: IMAGE_MODEL, ...(supportsEdits ? { supportsEdits: true } : {}) }] }
        cloud.push({ action, body })
        if (imageReply) return imageReply(action, body, signal)
        return { data: action === 'image-edit' ? REFERENCE_PNG : RESULT_PNG }
      }
    },
  })
  await waitFor(() => rt && routes.has('/api/bot'), 'MoMo route did not mount')
  const post = async (endpoint, payload = {}) => {
    const request = new Request('http://127.0.0.1/api/bot', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }),
    })
    return (await routes.get('/api/bot').fetch(request)).json()
  }
  return { root, rt, workspace, streams, cloud, events, post, chatRequests }
}

async function sendPhoto(f, sessionId, text, requestId, { mime = 'image/png', data = REFERENCE_PNG, name = 'reference.png' } = {}) {
  return sendPhotos(f, sessionId, text, requestId, [{ mime, data, name }])
}

async function sendPhotos(f, sessionId, text, requestId, photos) {
  const images = []
  for (const { mime = 'image/png', data, name = 'reference.png' } of photos) {
    const staged = await f.post('stage-image', { mediaType: mime, data, name })
    assert.equal(staged.ok, true, JSON.stringify(staged.error))
    images.push(staged.value.id)
  }
  return f.post('send', { sessionId, text, requestId, images })
}

test('desktop sends an explicit PNG edit with the text-only chat model through Session-scoped file admission', async t => {
  const f = await fixture(t)
  const state = await f.post('state')
  assert.equal(state.ok, true)
  const botId = state.value.mainBotId
  const sessionId = f.rt.chatOf(botId)
  assert.ok(sessionId)
  assert.equal((await f.post('image-generation-set', { selection: { source: 'cloud', model: IMAGE_MODEL } })).ok, true)
  const signal = AbortSignal.timeout(5000)

  const noVision = error => error.code === 'session/attachment-invalid' && error.details?.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
  await assert.rejects(f.root.sessionController.prompt({ sessionId, requestId: 'native-image', mode: 'queue', content: [
    { type: 'text', text: EDIT }, { type: 'image', mediaType: 'image/png', data: REFERENCE_PNG },
  ] }, signal), noVision)

  const other = await f.root.sessionController.create({ workspaceId: f.workspace.id })
  const foreign = await f.root.fileUploads.uploadStream({ sessionId: other.sessionId, name: 'momo-image-reference-1.png',
    data: (async function* () { yield Buffer.from(REFERENCE_PNG, 'base64') })(), signal })
  await assert.rejects(f.root.sessionController.prompt({ sessionId, requestId: 'foreign-image', mode: 'queue', content: [
    { type: 'text', text: EDIT }, { type: 'file', receiptId: foreign.receiptId },
  ] }, signal), error => error.code === 'session/attachment-invalid' && error.details?.reason === 'FILE_NOT_STAGED')
  assert.deepEqual(f.cloud, [])

  const sent = await sendPhoto(f, botId, EDIT, 'desktop-image-edit')
  assert.equal(sent.ok, true, JSON.stringify(sent.error))
  const generated = () => f.events.find(({ sessionId: id, event }) => id === sessionId && event.data?.meta?.kind === 'momo-image-generation')
  await waitFor(generated, () => JSON.stringify(f.events.filter(({ sessionId: id, event }) => id === sessionId && event.type === 'tool/result').map(x => x.event.data)))
  await turnEnd(f, sessionId, generated().event.seq)
  const originalMessage = f.events.find(({ sessionId: id, event }) => id === sessionId && event.type === 'user/message'
    && event.data.source?.rpcId === 'desktop-image-edit')?.event
  const originalFile = originalMessage?.data.content.find(block => block.type === 'file')?.attachment
  assert.match(originalFile?.name ?? '', /^momo-image-reference-1\.png$/)
  const openedReference = await f.post('image', { sessionId, attachmentId: originalFile.attachmentId, preview: false })
  assert.deepEqual(openedReference, { ok: true, value: { mime: 'image/png', data: REFERENCE_PNG } })
  assert.deepEqual(f.cloud, [{ action: 'image-edit', body: {
    model: IMAGE_MODEL, prompt: 'Make the background blue', images: [{ mediaType: 'image/png', data: REFERENCE_PNG }],
  } }])
  assert.ok(f.streams.length > 0)
  const chat = f.streams[0]
  assert.equal(chat.provider, CHAT_MODEL.provider)
  assert.equal(chat.model, CHAT_MODEL.model)
  const prompt = chat.messages.find(message => message.role === 'user' && fixtureText(message).includes(EDIT))
  assert.ok(prompt)
  assert.ok(!prompt.content.some(block => ['image', 'file'].includes(block.type)))
  assert.match(fixtureText(prompt), /edit_image/)
})

async function imageResult(f, sessionId, afterSeq = -1) {
  const find = () => imageResults(f, sessionId, afterSeq)[0]
  await waitFor(find, 'The image tool did not produce an attachment')
  const result = find()
  await turnEnd(f, sessionId, result.seq)
  const { image } = result.data.meta
  const opened = await f.post('image', { sessionId, attachmentId: image.attachmentId })
  assert.equal(opened.ok, true, JSON.stringify(opened.error))
  return { seq: result.seq, image, ...opened.value }
}

function imageResults(f, sessionId, afterSeq = -1) {
  return f.events.filter(({ sessionId: id, event }) => id === sessionId && event.seq > afterSeq
    && event.data?.meta?.kind === IMAGE_GENERATION_META).map(({ event }) => event)
}

async function turnEnd(f, sessionId, afterSeq = -1) {
  const ended = () => f.events.find(({ sessionId: id, event }) => id === sessionId && event.seq > afterSeq
    && event.type === 'turn/end')?.event
  await waitFor(ended, 'The image turn did not finish')
  return ended()
}

async function imageConversation(f, mode) {
  const state = await f.post('state')
  assert.equal(state.ok, true)
  const setup = mode === 'Agent' ? await f.post('add-agent', { workspaceId: f.workspace.id }) : undefined
  if (setup) assert.equal(setup.ok, true, JSON.stringify(setup.error))
  const target = setup ? setup.value.sessions[0] : state.value.mainBotId
  const sessionId = setup ? target : f.rt.chatOf(target)
  assert.ok(sessionId)
  assert.equal((await f.post('image-generation-set', { selection: { source: 'cloud', model: IMAGE_MODEL } })).ok, true)
  return { setup, target, sessionId }
}

const imageCallsFor = prompts => prompts.map(prompt => ({ name: IMAGE_GENERATION_TOOL, prompt }))
const imageStepsFor = prompts => imageCallsFor(prompts).map(call => [call])
const CAR_IMAGES = new Map([[CAR_PROMPTS[0], RESULT_PNG], [CAR_PROMPTS[1], REFERENCE_PNG], [GREEN_CAR_PROMPT, GREEN_PNG]])
const carImage = prompt => ({ data: CAR_IMAGES.get(prompt) })

// Different pixel dimensions let the fixture distinguish the visible previews without relying on filenames.
const BLUE_SOURCE = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAADHRFWHRDb21tZW50AGJsdWURKJ9RAAAAD0lEQVR4nGNgsPkPRXAWAEPuB2MmsvzBAAAAAElFTkSuQmCC'
const YELLOW_SOURCE = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAADnRFWHRDb21tZW50AHllbGxvd+gMwVMAAAAQSURBVHicY/i/jwGIGFAoAHOSCm9O0p1QAAAAAElFTkSuQmCC'
const NAMED_EDITS = ['把蓝色车上面的背景改为早上', '法拉利黄色的这个白色背景改为绿色']
const NAMED_EDIT_TEXT = NAMED_EDITS.join('，然后')
const NUMBERED_EDITS = ['把第一张图的背景改为早上', '把第二张图的背景改为绿色']
const NUMBERED_EDIT_TEXT = NUMBERED_EDITS.join('，然后')
const referenceLabel = n => `[Image reference #${n}]`
const editCall = (referenceIndex, editIndex) => ({
  name: 'edit_image', args: { reference_index: referenceIndex, ...(editIndex === undefined ? {} : { edit_index: editIndex }), prompt: 'Change the background as requested.' },
})

for (const { mode, vision, reversed } of [{ mode: 'Bot', vision: true }, { mode: 'Agent', vision: true, reversed: true }, { mode: 'Bot', vision: false }]) {
  test(`desktop ${mode} independently edits two ${vision ? 'visually named' : 'numbered'} references at once`, async t => {
    const text = vision ? NAMED_EDIT_TEXT : NUMBERED_EDIT_TEXT
    const sources = reversed ? [YELLOW_SOURCE, BLUE_SOURCE] : [BLUE_SOURCE, YELLOW_SOURCE]
    const expectedIndexes = reversed ? [2, 1] : [1, 2]
    const editPrompts = (vision ? NAMED_EDITS : NUMBERED_EDITS).map(value => value.normalize('NFKC'))
    let release
    const finishEdits = new Promise(resolve => { release = resolve })
    let observedReferences
    const step = request => {
      observedReferences = request.content.flatMap((block, index) => block.type === 'image'
        ? [{ label: request.content[index - 1]?.text, width: block.attachment.width, height: block.attachment.height }]
        : [])
      const indexes = vision ? [[3, 2], [2, 3]].map(([w, h]) => observedReferences.findIndex(ref => ref.width === w && ref.height === h) + 1) : [1, 2]
      if (indexes.includes(0)) return []
      return indexes.map((reference, index) => editCall(reference, vision ? index + 1 : undefined))
    }
    const f = await fixture(t, {
      vision, imageSteps: new Map([[text, [step]]]),
      async imageReply(_action, { images }) {
        await finishEdits
        return { data: images[0].data === BLUE_SOURCE ? RESULT_PNG : GREEN_PNG }
      },
    })
    const { setup, target, sessionId } = await imageConversation(f, mode)
    try {
      const request = await sendPhotos(f, target, text, 'two-independent-edits', sources.map(data => ({ data })))
      assert.equal(request.ok, true, JSON.stringify(request.error))
      await waitFor(() => observedReferences !== undefined, 'the edits did not reach the chat model')
      if (vision) {
        const dimensions = reversed ? [[2, 3], [3, 2]] : [[3, 2], [2, 3]]
        assert.deepEqual(observedReferences, dimensions.map(([width, height], index) => ({ label: referenceLabel(index + 1), width, height })))
      } else {
        assert.deepEqual(observedReferences, [])
      }
      await waitFor(() => f.cloud.length >= 2, 'both independent provider calls must start before either one can settle')
    } finally { release() }
    await turnEnd(f, sessionId)
    assert.deepEqual(f.cloud.toSorted((a, b) => a.body.prompt.localeCompare(b.body.prompt)), editPrompts.map((prompt, index) => ({
      action: 'image-edit', body: { model: IMAGE_MODEL, prompt, images: [{ mediaType: 'image/png', data: sources[expectedIndexes[index] - 1] }] },
    })).toSorted((a, b) => a.body.prompt.localeCompare(b.body.prompt)))
    const ids = imageResults(f, sessionId).map(event => event.data.meta.image.attachmentId)
    assert.equal(new Set(ids).size, 2)
    const page = setup ? await f.post('agent-chat', { agentId: setup.value.id }) : await f.post('chat', { botId: target })
    assert.equal(page.ok, true, JSON.stringify(page.error))
    assert.deepEqual(page.value.items.flatMap(item => item.imageRefs ?? []).map(image => image.attachmentId), ids)
    const opened = await Promise.all(ids.map(attachmentId => f.post('image', { sessionId, attachmentId })))
    assert.ok(opened.every(result => result.ok), JSON.stringify(opened.map(result => result.error)))
    assert.equal(new Set(opened.map(result => result.value.data)).size, 2)
  })
}

test('a text-only chat route cannot guess the attachments for visually named edits', async t => {
  const f = await fixture(t, { imageSteps: new Map([[NAMED_EDIT_TEXT, [[editCall(1, 1), editCall(2, 2)]]]]) })
  const { target, sessionId } = await imageConversation(f, 'Agent')
  const request = await sendPhotos(f, target, NAMED_EDIT_TEXT, 'unresolved-named-edits', [YELLOW_SOURCE, BLUE_SOURCE].map(data => ({ data })))
  assert.equal(request.ok, true, JSON.stringify(request.error))
  await turnEnd(f, sessionId)
  assert.deepEqual(f.cloud, [], 'ambiguous attachment positions must never reach the paid image provider')
  assert.deepEqual(imageResults(f, sessionId), [])
})

for (const { mode, program, batch } of [
  { mode: 'Agent' }, { mode: 'Bot' }, { mode: 'Agent', batch: true },
  { mode: 'Agent', program: 'sequential' }, { mode: 'Agent', program: 'concurrent' },
]) {
  const callMode = program ? ` program with ${program} submissions` : batch ? ' with two calls in one model step' : ''
  test(`desktop ${mode}${callMode} keeps distinct images from one message and deduplicates a retried send`, async t => {
    const text = program === 'sequential' ? PTC_IMAGE_REQUEST : MULTI_IMAGE_REQUESTS[mode]
    const prompts = program === 'sequential' ? [...CAR_PROMPTS, GREEN_CAR_PROMPT] : CAR_PROMPTS
    let steps = batch ? [imageCallsFor(prompts)] : imageStepsFor(prompts)
    let imageProgram
    if (program) {
      const toolCode = prompts.map(prompt => `tools.generate_image(${JSON.stringify({ prompt })})`)
      const code = program === 'concurrent' ? `await Promise.allSettled([${toolCode.join(', ')}]);` : toolCode.map(call => `await ${call};`).join('\n')
      steps = [[{ name: 'run_code', args: { code, description: 'Generate the requested car images' } }]]
      imageProgram = program === 'concurrent'
        ? generate => Promise.allSettled(prompts.map(prompt => generate({ prompt })))
        : async generate => { for (const prompt of prompts) await generate({ prompt }) }
    }
    let providerCallsInFlight = 0
    let peakProviderCalls = 0
    const f = await fixture(t, {
      imageSteps: new Map([[text, steps]]), imageProgram,
      imageReply: async (_action, { prompt }) => {
        providerCallsInFlight++
        peakProviderCalls = Math.max(peakProviderCalls, providerCallsInFlight)
        try {
          if (batch || program === 'concurrent') await delay(40)
          return carImage(prompt)
        } finally { providerCallsInFlight-- }
      },
    })
    const { setup, target, sessionId } = await imageConversation(f, mode)
    const request = { sessionId: target, text, requestId: 'two-images' }
    const sent = await f.post('send', request)
    assert.equal(sent.ok, true, JSON.stringify(sent.error))
    const end = await turnEnd(f, sessionId)
    assert.deepEqual(f.cloud, prompts.map(prompt => ({ action: 'image-generate', body: { model: IMAGE_MODEL, prompt } })),
      JSON.stringify(f.events.filter(({ sessionId: id, event }) => id === sessionId && ['tool/result', 'tool/ptc-dispatch'].includes(event.type))
        .map(({ event }) => event.data?.message?.content ?? event.data)))
    assert.equal(peakProviderCalls, batch || program === 'concurrent' ? prompts.length : 1)
    const results = imageResults(f, sessionId)
    assert.deepEqual(results.map(event => event.type), Array(prompts.length).fill(program ? 'tool/ptc-dispatch' : 'tool/result'))
    const ids = results.map(event => event.data.meta.image.attachmentId)
    assert.equal(new Set(ids).size, prompts.length)
    const opened = await Promise.all(ids.map(attachmentId => f.post('image', { sessionId, attachmentId })))
    assert.ok(opened.every(result => result.ok), JSON.stringify(opened.map(result => result.error)))
    assert.equal(new Set(opened.map(result => result.value.data)).size, prompts.length)

    const page = setup ? await f.post('agent-chat', { agentId: setup.value.id }) : await f.post('chat', { botId: target })
    assert.equal(page.ok, true, JSON.stringify(page.error))
    assert.deepEqual(page.value.items.flatMap(item => item.imageRefs ?? []).map(image => image.attachmentId), ids)
    assert.equal((await f.post('send', request)).ok, true)
    assert.equal((await f.post('send', { sessionId: target, text: ORDINARY_CHAT, requestId: 'image-capability' })).ok, true)
    await turnEnd(f, sessionId, end.seq)
    const ordinary = () => f.streams.find(options => requestLine(latestUserRequest(options)) === ORDINARY_CHAT)
    assert.ok(ordinary(), 'The capability question did not reach the chat model')
    assert.ok(!ordinary().tools?.some(tool => tool.name === IMAGE_GENERATION_TOOL))
    assert.equal(f.events.filter(({ sessionId: id, event }) => id === sessionId && event.type === 'user/message'
      && requestLine(event.data) === text).length, 1)
    assert.equal(f.cloud.length, prompts.length)
  })
}

test('a provider failure on the second image preserves the first and blocks its automatic retry', async t => {
  const text = MULTI_IMAGE_REQUESTS.Bot
  const f = await fixture(t, {
    imageSteps: new Map([[text, imageStepsFor([...CAR_PROMPTS, CAR_PROMPTS[1]])]]),
    imageReply: (_action, { prompt }) => {
      if (prompt === CAR_PROMPTS[1]) throw new Error('Mock provider could not finish the second image.')
      return carImage(prompt)
    },
  })
  const { target, sessionId } = await imageConversation(f, 'Bot')
  assert.equal((await f.post('send', { sessionId: target, text, requestId: 'second-image-fails' })).ok, true)
  await turnEnd(f, sessionId)
  assert.deepEqual(f.cloud.map(({ body }) => body.prompt), CAR_PROMPTS)
  assert.equal(imageResults(f, sessionId).length, 1)
  const page = await f.post('chat', { botId: target })
  assert.equal(page.ok, true, JSON.stringify(page.error))
  assert.equal(page.value.items.flatMap(item => item.imageRefs ?? []).length, 1)
})

test('stopping an in-flight second image preserves the first and stops further provider calls', async t => {
  const text = MULTI_IMAGE_REQUESTS.Bot
  let secondSignal
  const f = await fixture(t, {
    imageSteps: new Map([[text, imageStepsFor([...CAR_PROMPTS, 'Unrequested further image'])]]),
    imageReply: async (_action, { prompt }, signal) => {
      if (prompt === CAR_PROMPTS[1]) {
        secondSignal = signal
        await delay(4000, undefined, { signal })
      }
      return carImage(prompt)
    },
  })
  const { target, sessionId } = await imageConversation(f, 'Bot')
  assert.equal((await f.post('send', { sessionId: target, text, requestId: 'stop-second-image' })).ok, true)
  await waitFor(() => secondSignal, 'The second image did not start')
  const stopped = await f.post('stop-chat', { botId: target })
  assert.equal(stopped.ok, true, JSON.stringify(stopped.error))
  assert.equal(stopped.value, true)
  await turnEnd(f, sessionId)
  assert.equal(secondSignal.aborted, true)
  assert.deepEqual(f.cloud.map(({ body }) => body.prompt), CAR_PROMPTS)
  assert.equal(imageResults(f, sessionId).length, 1)
})

for (const mode of ['Agent', 'Bot']) {
  test(`desktop ${mode} reuses a generated attachment for a terse edit with a text-only chat model`, async t => {
    const f = await fixture(t)
    const state = await f.post('state')
    assert.equal(state.ok, true)
    const agent = mode === 'Agent' ? await f.post('add-agent', { workspaceId: f.workspace.id }) : undefined
    if (agent) assert.equal(agent.ok, true, JSON.stringify(agent.error))
    const target = agent ? agent.value.sessions[0] : state.value.mainBotId
    const sessionId = agent ? target : f.rt.chatOf(target)
    assert.ok(sessionId)
    assert.equal((await f.post('image-generation-set', { selection: { source: 'cloud', model: IMAGE_MODEL } })).ok, true)

    const generate = await f.post('send', { sessionId: target, text: GENERATE_CAR, requestId: 'generate-car' })
    assert.equal(generate.ok, true, JSON.stringify(generate.error))
    const original = await imageResult(f, sessionId)
    assert.equal(original.mime, 'image/png')
    const reference = { mime: original.mime, data: original.data, name: original.image.name }

    const ordinary = await sendPhoto(f, target, DESCRIBE_IMAGE, 'describe-car', reference)
    assert.equal(ordinary.ok, false)
    assert.equal(ordinary.error.details.reason, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
    assert.deepEqual(f.cloud.map(call => call.action), ['image-generate'])

    const edited = await sendPhoto(f, target, EDIT_TRACK, 'edit-car-background', reference)
    assert.equal(edited.ok, true, JSON.stringify(edited.error))
    const result = await imageResult(f, sessionId, original.seq)
    assert.notEqual(result.image.attachmentId, original.image.attachmentId)
    assert.notEqual(result.data, original.data)
    assert.deepEqual(f.cloud, [
      { action: 'image-generate', body: { model: IMAGE_MODEL, prompt: 'A racing car' } },
      { action: 'image-edit', body: {
        model: IMAGE_MODEL, prompt: 'Replace the background with a racetrack', images: [{ mediaType: original.mime, data: original.data }],
      } },
    ])
    const chat = f.streams.find(options => options.messages.some(message => fixtureText(message).startsWith(EDIT_TRACK)))
    assert.ok(chat, 'the original text-only model executes the edit turn')
    assert.equal(chat.provider, CHAT_MODEL.provider)
    assert.equal(chat.model, CHAT_MODEL.model)
    const prompt = chat.messages.find(message => fixtureText(message).startsWith(EDIT_TRACK))
    assert.ok(!prompt.content.some(block => ['image', 'file'].includes(block.type)))
    assert.match(fixtureText(prompt), /edit_image/)
  })
}

for (const { api, provider } of CLOUD_CHAT_ROUTES) {
  for (const mode of ['Agent', 'Bot']) {
    test(`desktop ${mode} sends photos to Cloud GPT via ${api} with no image model configured`, async t => {
      const f = await fixture(t, { cloudCatalog: [{ id: GPT_MODEL, api, inputModalities: ['text', 'image'] }] })
      const { value: { mainBotId } } = await f.post('state')
      const agent = mode === 'Agent' ? await f.post('add-agent', { workspaceId: f.workspace.id }) : undefined
      if (agent) assert.equal(agent.ok, true, JSON.stringify(agent.error))
      const target = agent ? agent.value.sessions[0] : mainBotId
      const sessionId = agent ? target : f.rt.chatOf(target)
      assert.equal(f.rt.imageGeneration.configured(), false)

      const sent = await sendPhoto(f, target, DESCRIBE_IMAGE, 'vision-without-image-model')
      assert.equal(sent.ok, true, JSON.stringify(sent.error))
      await waitFor(() => f.events.some(({ sessionId: id, event }) => id === sessionId
        && event.type === 'assistant/message' && fixtureText(event.data.message) === CHAT_REPLY), 'The GPT image description did not reach the conversation')
      const chat = f.chatRequests.find(request => userContent(request, DESCRIBE_IMAGE))
      assert.ok(chat, 'The ordinary photo did not reach the MoMo Cloud chat gateway')
      assertChatPhoto(chat, api, DESCRIBE_IMAGE)
      assert.ok(!f.chatRequests.some(request => userContent(request, OCR_PROMPT)), 'No separate OCR request should be needed')
      assert.deepEqual(f.cloud, [])
    })

    test(`desktop ${mode} sends photos to Cloud GPT via ${api} while routing edits to the image model`, async t => {
      const f = await fixture(t, { cloudCatalog: [{ id: GPT_MODEL, api, inputModalities: ['text', 'image'] }] })
      const state = await f.post('state')
      assert.equal(state.ok, true)
      const agent = mode === 'Agent' ? await f.post('add-agent', { workspaceId: f.workspace.id }) : undefined
      if (agent) assert.equal(agent.ok, true, JSON.stringify(agent.error))
      const target = agent ? agent.value.sessions[0] : state.value.mainBotId
      const sessionId = agent ? target : f.rt.chatOf(target)
      assert.ok(sessionId)
      assert.equal((await f.post('image-generation-set', { selection: { source: 'cloud', model: IMAGE_MODEL } })).ok, true)

      const edited = await sendPhoto(f, target, EDIT, 'vision-edit')
      assert.equal(edited.ok, true, JSON.stringify(edited.error))
      const result = await imageResult(f, sessionId)
      const editEnd = f.events.find(({ sessionId: id, event }) => id === sessionId && event.seq > result.seq
        && event.type === 'turn/end').event.seq
      const editChat = f.chatRequests.find(request => userContent(request, EDIT))
      assert.ok(editChat)
      assert.equal(editChat.model, GPT_MODEL)
      const editPrompt = userContent(editChat, EDIT)
      assert.ok(editPrompt.every(block => ['text', 'input_text'].includes(block.type)))
      assert.ok(editPrompt.some(block => block.text.includes('edit_image')))

      const ordinary = await sendPhoto(f, target, DESCRIBE_IMAGE, 'vision-description')
      assert.equal(ordinary.ok, true, JSON.stringify(ordinary.error))
      const describeChat = () => f.chatRequests.find(request => userContent(request, DESCRIBE_IMAGE))
      await waitFor(describeChat, 'The ordinary photo did not reach the MoMo Cloud chat gateway')
      const describedRequest = describeChat()
      assertChatPhoto(describedRequest, api, DESCRIBE_IMAGE)
      const priorEdit = userContent(describedRequest, EDIT)
      assert.ok(priorEdit?.every(block => ['text', 'input_text'].includes(block.type)))
      await waitFor(() => f.events.some(({ sessionId: id, event }) => id === sessionId && event.seq > editEnd
        && event.type === 'assistant/message' && fixtureText(event.data.message) === CHAT_REPLY), 'The GPT image description did not reach the conversation')
      assert.ok(!f.chatRequests.some(request => userContent(request, OCR_PROMPT)), 'No separate OCR request should be needed')
      assert.deepEqual(f.cloud, [{ action: 'image-edit', body: {
        model: IMAGE_MODEL, prompt: 'Make the background blue', images: [{ mediaType: 'image/png', data: REFERENCE_PNG }],
      } }])
    })
  }

  test(`Harness does not infer vision for the Cloud GPT alias with no catalog modality via ${api}`, async t => {
    const f = await fixture(t, { cloudCatalog: [{ id: GPT_MODEL, api }] })
    const { value: { mainBotId: botId } } = await f.post('state')
    const info = await f.root.llm.resolveModelInfo(provider, GPT_MODEL)
    assert.deepEqual(info.inputModalities, ['text'])
    const ordinary = await sendPhoto(f, botId, DESCRIBE_IMAGE, 'undeclared-gpt-vision')
    assert.equal(ordinary.ok, false)
    assert.equal(ordinary.error.details.reason, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
    assert.deepEqual(f.chatRequests, [])
    assert.deepEqual(f.cloud, [])
  })
}

for (const { api } of CLOUD_CHAT_ROUTES) {
  test(`Cloud GPT receives both numbered previews for a named edit via ${api} when the catalog declares vision`, async t => {
    const catalog = { id: GPT_MODEL, api, inputModalities: ['text', 'image'] }
    const f = await fixture(t, { cloudCatalog: [catalog] })
    const { target, sessionId } = await imageConversation(f, 'Bot')
    const sent = await sendPhotos(f, target, NAMED_EDIT_TEXT, 'cloud-gpt-named-edits', [YELLOW_SOURCE, BLUE_SOURCE].map(data => ({ data })))
    assert.equal(sent.ok, true, JSON.stringify(sent.error))
    await turnEnd(f, sessionId)

    const chat = f.chatRequests.find(body => userContent(body, NAMED_EDIT_TEXT))
    assert.ok(chat, 'The named edit did not reach the MoMo Cloud chat gateway')
    assert.equal(chat.model, GPT_MODEL)
    assert.ok(chat.tools.some(tool => (tool.function ?? tool).name === 'edit_image'))
    const parts = userContent(chat, NAMED_EDIT_TEXT)
    let label
    const previews = parts.flatMap(part => {
      label = part.text?.match(/^\[Image reference #\d+\]$/m)?.[0] ?? label
      const url = api === 'openai-completions' && part.type === 'image_url' ? part.image_url.url
        : api === 'openai-responses' && part.type === 'input_image' ? part.image_url : undefined
      if (!url) return []
      const preview = { url, label }
      label = undefined
      return [preview]
    })
    assert.deepEqual(previews.map(preview => preview.label), [referenceLabel(1), referenceLabel(2)])
    for (const { url } of previews) assert.match(url, /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/)
    assert.equal(new Set(previews.map(preview => preview.url)).size, 2)
    assert.deepEqual(f.cloud, [], 'the local chat mock does not authorize an image edit provider call')
  })
}

test('a text-only Cloud GPT route without a visual reader gets an instruction to ask for numbered edits, without images', async t => {
  const f = await fixture(t, { cloudCatalog: [{ id: GPT_MODEL, api: 'openai-completions' }] })
  const { target, sessionId } = await imageConversation(f, 'Bot')
  const sent = await sendPhotos(f, target, NAMED_EDIT_TEXT, 'cloud-gpt-named-edits-without-reader', [YELLOW_SOURCE, BLUE_SOURCE].map(data => ({ data })))
  assert.equal(sent.ok, true, JSON.stringify(sent.error))
  await turnEnd(f, sessionId)

  const chat = f.chatRequests.find(body => userContent(body, NAMED_EDIT_TEXT))
  assert.ok(chat)
  assert.equal(chat.model, GPT_MODEL)
  const parts = userContent(chat, NAMED_EDIT_TEXT)
  assert.ok(parts.every(part => part.type === 'text'))
  assert.match(parts.map(part => part.text).join('\n'), /resend[^.]*numbered edits/i)
  assert.deepEqual(f.cloud, [])
})

function pictureDimensions(url) {
  const match = /^data:(image\/(?:jpeg|png));base64,(.*)$/.exec(url)
  if (!match) return undefined
  const [, mime, data] = match
  const bytes = Buffer.from(data, 'base64')
  const { width, height } = mime === 'image/jpeg' ? jpeg.decode(bytes) : PNG.sync.read(bytes)
  return `${width}x${height}`
}

test('Cloud GPT uses a verified visual reader once to pair named edits with two separately numbered originals', async t => {
  const api = 'openai-completions'
  const reader = 'fixture-vision-reader'
  const descriptions = new Map([['3x2', 'blue car on a road'], ['2x3', 'yellow Ferrari on a white background']])
  const observed = []
  let edited = false
  const f = await fixture(t, {
    cloudCatalog: [{ id: GPT_MODEL, api }, { id: reader, api, inputModalities: ['text', 'image'] }],
    cloudReply(body) {
      if (body.model === reader) {
        const images = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .filter(part => part.type === 'image_url')
        const dimensions = images.map(part => pictureDimensions(part.image_url.url))
        observed.push(dimensions)
        return { text: JSON.stringify(dimensions.map(dimension => descriptions.get(dimension))) }
      }
      const parts = userContent(body, NAMED_EDIT_TEXT)
      if (body.model !== GPT_MODEL || !parts || edited || !body.tools?.some(tool => (tool.function ?? tool).name === 'edit_image')) return
      const labeled = new Map([...parts.map(part => part.text ?? '').join('\n')
        .matchAll(/\[Image reference #(\d+)\]\nVisual description: ([^\n]+)/g)]
        .map(([, index, description]) => [description, Number(index)]))
      const indexes = ['3x2', '2x3'].map(dimension => labeled.get(descriptions.get(dimension)))
      if (indexes.some(index => !index)) return
      edited = true
      return { calls: indexes.map((index, edit) => {
        const { name, args } = editCall(index, edit + 1)
        return { name, arguments: JSON.stringify(args) }
      }) }
    },
    imageReply: (_action, { images }) => ({ data: images[0].data === BLUE_SOURCE ? RESULT_PNG : GREEN_PNG }),
  })
  const { target, sessionId } = await imageConversation(f, 'Bot')
  const sent = await sendPhotos(f, target, NAMED_EDIT_TEXT, 'cloud-gpt-named-edits-with-reader', [YELLOW_SOURCE, BLUE_SOURCE].map(data => ({ data })))
  assert.equal(sent.ok, true, JSON.stringify(sent.error))
  await turnEnd(f, sessionId)

  assert.deepEqual(observed, [['2x3', '3x2']], 'the visual reader receives both originals in a single request and in attachment order')
  const chat = f.chatRequests.find(body => body.model === GPT_MODEL && userContent(body, NAMED_EDIT_TEXT))
  assert.ok(chat)
  const mainParts = userContent(chat, NAMED_EDIT_TEXT)
  assert.ok(mainParts.every(part => part.type === 'text'))
  assert.match(mainParts.map(part => part.text).join('\n'), /\[Image reference #1\]\nVisual description: yellow Ferrari[\s\S]*\[Image reference #2\]\nVisual description: blue car/)
  const sortPrompts = calls => calls.toSorted((a, b) => a.prompt.localeCompare(b.prompt))
  assert.deepEqual(sortPrompts(f.cloud.map(({ body }) => ({ prompt: body.prompt, images: body.images }))),
    sortPrompts([BLUE_SOURCE, YELLOW_SOURCE].map((data, index) => ({
      prompt: NAMED_EDITS[index], images: [{ mediaType: 'image/png', data }],
    }))))
  assert.equal(new Set(imageResults(f, sessionId).map(event => event.data.meta.image.attachmentId)).size, 2)
})

test('a generation-only model reports edit support is required without sending a paid image request', async t => {
  const f = await fixture(t, { supportsEdits: false })
  const { value: { mainBotId: botId } } = await f.post('state')
  assert.equal((await f.post('image-generation-set', { selection: { source: 'cloud', model: IMAGE_MODEL } })).ok, true)

  const sent = await sendPhoto(f, botId, EDIT, 'generation-only-edit')
  assert.equal(sent.ok, true, JSON.stringify(sent.error))
  const sessionId = f.rt.chatOf(botId)
  const failure = () => f.events.find(({ sessionId: id, event }) => id === sessionId && event.type === 'tool/result'
    && event.data?.message?.isError === true)?.event
  await waitFor(failure, 'The image tool did not explain whether the selected model can edit')
  assert.match(fixtureText(failure().data.message), /MoMo Cloud has not enabled image editing.*administrator.*refresh/i)
  assert.deepEqual(f.cloud, [])
})
