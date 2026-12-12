import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createComfyRunner, normalizeComfyAddress } from '../host/runner.js'

const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'MoMo' } },
}

function reply(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

async function server(t, route) {
  const service = createServer((req, res) => {
    Promise.resolve().then(() => route(req, res)).catch(error => {
      t.diagnostic(String(error.stack ?? error))
      reply(res, {}, 500)
    })
  }).listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => new Promise(resolve => service.close(resolve)))
  return `http://127.0.0.1:${service.address().port}`
}

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'momo-comfy-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function requestBytes(req) {
  const chunks = []
  for await (const bytes of req) chunks.push(bytes)
  return Buffer.concat(chunks)
}

test('accepts only explicit localhost targets and refuses server redirects', async t => {
  assert.equal(normalizeComfyAddress('localhost'), 'http://127.0.0.1:8188')
  assert.equal(normalizeComfyAddress('http://[::1]:4321'), 'http://[::1]:4321')
  for (const invalid of ['http://localhost.test', 'http://127.1', 'http://2130706433', 'http://127.0.0.1:0',
    'http://127.0.0.1:65536', 'http://127.0.0.1/archive', 'http://a@localhost', 'https://localhost', 'localhost?query']) {
    assert.throws(() => normalizeComfyAddress(invalid), { code: 'invalid_address' })
  }
  let redirected = false
  const other = await server(t, (req, res) => {
    redirected = true
    reply(res, {})
  })
  const redirect = await server(t, (req, res) => res.writeHead(301, { location: other }).end())
  await assert.rejects(createComfyRunner().stats(redirect))
  assert.equal(redirected, false)
})

test('discovers modern and legacy nested workflow paths under the selected user', async t => {
  const modern = await server(t, (req, res) => {
    assert.equal(req.headers['comfy-user'], 'sample-user')
    if (req.url === '/system_stats') return reply(res, {
      system: { comfyui_version: '0.47.5', os: 'darwin' }, devices: [{ name: 'Apple GPU', type: 'mps', vram_total: 24 }],
    })
    if (req.url === '/v2/userdata?path=workflows') return reply(res, [
      { path: 'workflows/.index.json', type: 'file' },
      { path: 'workflows/nested', type: 'directory' },
      { path: 'workflows/产品图.json', type: 'file', size: 100 },
      { path: 'workflows/nested/产品图.json', type: 'file' },
      { path: 'workflows/%2e%2e/other.json', type: 'file' },
      { path: 'outside.json', type: 'file' },
    ])
    assert.equal(decodeURIComponent(req.url.slice('/userdata/'.length)), 'workflows/nested/产品图.json')
    return reply(res, graph)
  })
  const legacy = await server(t, (req, res) => req.url.startsWith('/v2')
    ? reply(res, {}, 404) : reply(res, ['.index.json', 'group/white-background.json', { path: 'scene.txt', size: 12 }]))
  const runner = createComfyRunner()
  const address = { url: modern, user: 'sample-user' }
  assert.equal((await runner.stats(address)).devices[0].type, 'mps')
  const flows = await runner.listWorkflows(address)
  assert.deepEqual(new Set(flows.map(flow => flow.path)), new Set(['workflows/产品图.json', 'workflows/nested/产品图.json']))
  assert.deepEqual(await runner.readWorkflow(address, 'workflows/nested/产品图.json'), graph)
  assert.deepEqual(await runner.listWorkflows(legacy), [{ path: 'workflows/group/white-background.json', name: 'white-background' }])
  await assert.rejects(runner.readWorkflow(address, 'workflows/../private.json'), { code: 'invalid_workflow_path' })
})

test('submits to the chosen address using one bounded CLI invocation and distinct job ID', async t => {
  const folder = await temporary(t)
  const script = join(folder, 'fake-comfy.mjs')
  await writeFile(script, `
    import assert from 'node:assert/strict'
    import { readFile } from 'node:fs/promises'
    const args = process.argv.slice(2)
    const value = flag => args[args.indexOf(flag) + 1]
    assert.equal(value('--where'), 'local')
    assert.equal(value('--host'), '127.0.0.1')
    assert.equal(value('--port'), '9239')
    assert.equal(process.env.COMFY_LOCAL_URL, 'http://127.0.0.1:9239')
    assert.equal(process.env.COMFY_API_KEY, undefined)
    const graph = JSON.parse(await readFile(value('--workflow'), 'utf8'))
    const print = (ok, data, error) => console.log(JSON.stringify({ schema: 'envelope/1', ok, data, error }))
    if (args.includes('--print-prompt')) print(true, { prompt: graph })
    else {
      assert(args.includes('--no-watch'))
      assert(args.includes('--no-notify'))
      if (value('--client-id') === 'lost') process.exit(9)
      if (value('--client-id') === 'rejected') {
        print(false, null, { code: 'prompt_rejected', message: 'Missing input' })
        process.exit(1)
      }
      print(true, { status: 'queued', prompt_id: 'prompt-123', client_id: value('--client-id') })
    }
  `)
  const runner = createComfyRunner()
  const options = {
    address: 'http://127.0.0.1:9239', graph,
    cli: { executable: process.execPath, args: [script], cwd: folder, env: { HOME: folder, COMFY_LOCAL_URL: 'http://127.0.0.1:8188', COMFY_API_KEY: 'sample' } },
  }
  assert.deepEqual(await runner.compile(options), graph)
  assert.deepEqual(await runner.submit({ ...options, clientId: 'client-1' }), { clientId: 'client-1', promptId: 'prompt-123' })
  await assert.rejects(runner.submit({ ...options, clientId: 'lost' }), { code: 'submission_unknown', submissionUnknown: true })
  await assert.rejects(runner.submit({ ...options, clientId: 'rejected' }), { code: 'prompt_rejected' })
})

test('reconciles by exact client ID, reports history and only cancels the owned prompt ID', async t => {
  const original = ['0', 'original', {}, { client_id: 'other' }]
  const owned = ['1', 'owned', {}, { client_id: 'momo-1' }]
  let pending = [owned]
  const calls = []
  const address = await server(t, async (req, res) => {
    calls.push([req.method, req.url])
    switch (req.url) {
      case '/history/owned': return reply(res, {})
      case '/history/preview': return reply(res, { preview: { status: { completed: true },
        outputs: { 1: { images: [{ filename: 'preview.png', type: 'temp' }] } },
      } })
      case '/history?max_items=50': return reply(res, { original: { prompt: original } })
      case '/history/finished': return reply(res, {
        finished: {
          status: { status_str: 'success', completed: true },
          outputs: { 2: { images: [
            { filename: 'product.png', type: 'output', subfolder: 'products/2026' },
            { filename: 'preview.png', type: 'temp' },
            { filename: 'external.png', type: 'input' },
            { filename: 'file.png [input]', type: 'output' },
            { filename: 'escaped.png', type: 'output', subfolder: '../external' },
          ] } },
        },
      })
      case '/api/jobs/owned/cancel': return reply(res, {}, 404)
      case '/api/jobs/original/cancel': return reply(res, { cancelled: true })
      case '/queue':
        if (req.method === 'POST') {
          assert.deepEqual(JSON.parse(await requestBytes(req)), { delete: ['owned'] })
          pending = []
          return res.end()
        }
        return reply(res, { queue_running: [original], queue_pending: pending })
      default: return reply(res, {}, 404)
    }
  })
  const runner = createComfyRunner()
  assert.equal(await runner.findJob(address, 'momo-1'), 'owned')
  assert.equal(await runner.findJob(address, 'unknown'), null)
  assert.deepEqual(await runner.job(address, 'owned'), { status: 'queued', position: 1, outputs: [] })
  assert.equal((await runner.job(address, 'preview')).outputs[0].filename, 'preview.png')
  assert.deepEqual(await runner.job(address, 'finished'), {
    status: 'succeeded', outputs: [{ nodeId: '2', filename: 'product.png', type: 'output', subfolder: 'products/2026' }],
  })
  assert.deepEqual(await runner.cancel(address, 'owned'), { supported: true, cancelled: true })
  assert.deepEqual(await runner.cancel(address, 'original'), { supported: true, cancelled: true })
  assert.equal(calls.some(([, url]) => url === '/interrupt'), false)
})

test('upload and streamed output use scoped paths and preserve existing files', async t => {
  const folder = await temporary(t)
  const image = Buffer.from('fake bytes')
  const address = await server(t, async (req, res) => {
    if (req.url === '/upload/image') {
      assert.equal(req.method, 'POST')
      const body = (await requestBytes(req)).toString()
      assert.match(body, /filename="product.png"/)
      assert.match(body, /fake bytes/)
      assert.match(body, /name="subfolder"[\s\S]*momo/)
      return reply(res, { name: 'product.png', type: 'input', subfolder: 'momo' })
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    assert.equal(url.pathname, '/view')
    assert.equal(url.searchParams.get('type'), 'output')
    assert.equal(url.searchParams.get('filename'), 'result.png')
    if (url.searchParams.get('subfolder') === 'oversize') {
      return res.writeHead(200, { 'content-length': 5 * 1024 ** 3 }).end()
    }
    res.write(image.subarray(0, 4))
    res.end(image.subarray(4))
  })
  const runner = createComfyRunner()
  assert.deepEqual(await runner.uploadImage(address, { bytes: image, name: 'product.png' }), {
    name: 'product.png', type: 'input', subfolder: 'momo',
  })
  const destination = join(folder, 'safe.png')
  const output = { filename: 'result.png', type: 'output', subfolder: '' }
  assert.deepEqual(await runner.downloadOutput(address, output, destination), { bytes: image.length })
  assert.deepEqual(await readFile(destination), image)
  await assert.rejects(runner.downloadOutput(address, output, destination), { code: 'EEXIST' })
  await assert.rejects(runner.downloadOutput(address, { ...output, subfolder: 'oversize' }, join(folder, 'large.png')),
    { code: 'output_too_large' })
  assert.deepEqual(await readdir(folder), ['safe.png'])
})

test('websocket passes supported events and releases the task connection', () => {
  let socket
  class TestSocket extends EventTarget {
    readyState = 1
    constructor(url) {
      super()
      assert.equal(url, 'ws://127.0.0.1:8188/ws?clientId=momo-1')
      socket = this
    }
    close() { this.readyState = 3 }
  }
  const events = []
  const runner = createComfyRunner({ WebSocketImpl: TestSocket })
  const stop = runner.watch('127.0.0.1:8188', 'momo-1', event => events.push(event))
  const send = (type, data) => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, data }) }))
  send('status', { prompt_id: 'owned' })
  send('progress', { prompt_id: 'owned', node: '22', value: 3, max: 12 })
  send('progress', { prompt_id: 'owned', node: '22', value: -1, max: 12 })
  stop()
  send('executing', { prompt_id: 'owned', node: '23' })
  assert.deepEqual(events, [{ promptId: 'owned', nodeId: '22', current: 3, total: 12 }])
  assert.equal(socket.readyState, 3)
})
