import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, DeepSeekFileStore, DeepSeekUploadIndex, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { install } from '../src/host/providers.js'

const PROVIDER = 'deepseek-official'
const MODEL = 'deepseek-flash'
const NAMESPACE = 'llm-deepseek'
const ORIGIN = 'https://api.deepseek.com'
const MESSAGES = '/anthropic/v1/messages'
const FILES = '/anthropic/v1/files'
const FILE_ID = 'file_fixture_image'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='

function settingsFixture(baseURL) {
  let value = { baseURL }
  let revision = 1
  const settings = {
    describe: () => [{ ns: NAMESPACE, revision, value, user: value }],
    async mutate(ns, operations, currentRevision) {
      assert.equal(ns, NAMESPACE)
      assert.equal(currentRevision, revision)
      for (const { op, path, value: endpoint } of operations) {
        assert.equal(op, 'set')
        assert.deepEqual(path, ['baseURL'])
        value = { ...value, baseURL: endpoint }
      }
      revision++
    },
  }
  const ctx = {
    get: name => ({ settings, credentials: {} })[name],
    llm: { listConfigurableProviders: () => [{ provider: PROVIDER, settingsNs: NAMESPACE, settingsPath: [] }] },
  }
  const runtime = { ctx, dropCatalog() {} }
  install(runtime, true)
  return { runtime, getBaseURL: () => value.baseURL }
}

const frames = [
  { type: 'message_start', message: { usage: { input_tokens: 8 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fixture ' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'reply.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]

test('a saved DeepSeek OpenAI base reaches native Messages for text and Flash image input', async t => {
  const home = await mkdtemp(join(tmpdir(), 'momo-deepseek-route-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(home, { recursive: true, force: true }) })
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  const attachments = ctx.get('attachments')
  const image = await attachments.saveImage({ mediaType: 'image/png', data: Buffer.from(PNG, 'base64') })
  const requests = []
  const uploads = []
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      requests.push(request.url)
      if (request.method === 'POST' && request.url === FILES) {
        const parts = await new Response(body, { headers: { 'content-type': request.headers['content-type'] } }).formData()
        const file = parts.get('file')
        uploads.push({ type: file.type, signature: Buffer.from(await file.arrayBuffer()).subarray(0, 8) })
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          id: FILE_ID, type: 'file', mime_type: file.type, filename: file.name, size_bytes: file.size, created_at: new Date().toISOString(),
        }))
        return
      }
      if (request.method !== 'POST' || request.url !== MESSAGES) { response.writeHead(404).end(); return }
      requests[requests.length - 1] = { path: request.url, body: JSON.parse(body.toString()) }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of frames) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
      response.end()
    } catch {
      response.writeHead(500).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const { origin, pathname, search } = new URL(input)
    assert.equal(origin, ORIGIN)
    return nativeFetch(`http://127.0.0.1:${server.address().port}${pathname}${search}`, options)
  })

  const { runtime, getBaseURL } = settingsFixture(`${ORIGIN}/v1`)
  await runtime.prepareProviderCatalog()
  const adapter = new DeepSeekAdapter({
    options: () => resolveAdapterOptions({ baseURL: getBaseURL() }),
    resolveAuth: async () => ({ headers: { 'x-api-key': 'fixture-only' } }),
    resolveAttachments: () => attachments,
    resolveFiles: () => new DeepSeekFileStore({ index: new DeepSeekUploadIndex(join(home, 'deepseek-files.json')) }),
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    resolveHeaders: () => ({}),
    resolveUserId: () => undefined,
    onExtensionsOmitted: () => {},
    onExtensionsUnaccepted: () => {},
  })
  const prepared = await adapter.prepareCall(PROVIDER, MODEL)
  assert.deepEqual(prepared.model.inputModalities, ['text', 'image'])
  const prompt = { type: 'text', text: '这个图你能看到吗' }
  for (const content of [[{ type: 'text', text: '你好' }], [prompt, { type: 'image', attachment: image }]]) {
    const stream = prepared.stream({
      provider: PROVIDER, model: MODEL,
      messages: [createUserMessage({ content, source: { kind: 'user' } })],
    })
    const chunks = await Array.fromAsync(stream)
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['Fixture ', 'reply.'])
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
  }
  assert.deepEqual(requests.map(request => request.path ?? request), [MESSAGES, FILES, MESSAGES])
  assert.deepEqual(uploads, [{ type: 'image/png', signature: Buffer.from(PNG, 'base64').subarray(0, 8) }])
  assert.deepEqual(requests[0].body.messages[0].content, [{ type: 'text', text: '你好' }])
  assert.equal(requests[2].body.model, MODEL)
  assert.equal(requests[2].body.stream, true)
  const parts = requests[2].body.messages[0].content
  assert.deepEqual(parts[0], prompt)
  assert.deepEqual(parts.find(part => part.type === 'image'), { type: 'image', source: { type: 'file', file_id: FILE_ID } })
})
