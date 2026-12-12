import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createComfyRunner } from '../host/runner.js'
import { createComfyService } from '../host/service.js'

const automatic = 'http://127.0.0.1:8188'
const otherAutomatic = 'http://127.0.0.1:8000'
const manual = 'http://127.0.0.1:19214'
const modelStats = { system: { comfyui_version: '0.47.5' }, devices: [{ type: 'mps' }] }
const graph = { 1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64 } } }

async function setup(t, { responders = [], managed = { state: 'stopped' }, desktopAddresses = [], managedAddresses = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'momo-comfy-detection-'))
  const calls = []
  const endpoints = new Map(responders)
  let readOnly = false
  let detectionError
  const service = createComfyService({
    dir,
    runner: createComfyRunner({
      async fetchImpl(input, options) {
        const { origin, pathname } = new URL(input)
        calls.push({ origin, pathname, user: options.headers?.['comfy-user'], redirect: options.redirect })
        if (pathname === '/object_info' && endpoints.has(origin)) return Response.json({ EmptyImage: {} })
        if (pathname !== '/system_stats' || !endpoints.has(origin)) return new Response(null, { status: 404 })
        const reply = endpoints.get(origin)
        return typeof reply === 'function' ? reply(options) : Response.json(reply)
      },
    }),
    session: {
      assertWritable: async () => {
        if (readOnly) throw Object.assign(new Error('Read-only workspace'), { status: 403 })
      },
      subjects: async () => ({ projects: [], bots: [], rooms: [] }),
    },
    invokeRuntime: async action => {
      if (action === 'externalCandidates') {
        if (detectionError) throw detectionError
        return { urls: desktopAddresses, managedUrls: managedAddresses }
      }
      assert.equal(action, 'status', 'Detection only needs runtime status, approved Desktop hints and the local API.')
      return { cli: { state: 'missing' }, managed }
    },
  })
  t.after(async () => {
    await service.close()
    await rm(dir, { recursive: true, force: true })
  })
  const request = (action, body = {}) => service.adminAction({ action, ...body })
  return {
    calls, request,
    status: () => request('status'),
    instanceUrls: async () => (await request('status')).instances.map(item => item.url),
    makeReadOnly() { readOnly = true },
    failDetection() { detectionError = new Error('Could not read candidates') },
  }
}

test('detection ignores unapproved address input and accepts only valid local ComfyUI responses', async t => {
  const app = await setup(t, { desktopAddresses: ['https://comfy.invalid', 'http://127.0.0.1:19214/workflows'], responders: [
    [automatic, { system: { comfyui_version: '0.47.5' }, devices: 'not an array' }],
    [otherAutomatic, () => new Response(null, { status: 302, headers: { location: 'http://localhost:18999/system_stats' } })],
    ['http://[::1]:8000', { ...modelStats, padding: ' '.repeat(129 * 1024) }],
    ['http://localhost:18999', modelStats],
    [manual, modelStats],
  ] })
  await assert.rejects(app.request('detectExternal'), /Enable/)
  assert.deepEqual(app.calls, [])
  await app.request('enable')
  const result = await app.request('detectExternal', { url: manual, ports: [19214], addresses: [manual, 'https://comfy.invalid'] })
  assert.equal(result.status, 'none')
  assert.deepEqual(await app.instanceUrls(), [])
  assert.deepEqual(new Set(app.calls.map(call => call.origin)), new Set([
    automatic, otherAutomatic, 'http://[::1]:8188', 'http://[::1]:8000',
  ]))
  assert.equal(app.calls.length, 4)
  assert.ok(app.calls.every(call => call.pathname === '/system_stats' && call.redirect === 'error'))
  app.calls.length = 0
  app.makeReadOnly()
  await assert.rejects(app.request('detectExternal'), { status: 403 })
  assert.deepEqual(app.calls, [])
})

test('one responder connects once without CLI setup and is recognized on later detection', async t => {
  const app = await setup(t, { responders: [[automatic, modelStats], [manual, modelStats]] })
  await app.request('enable')
  const [first, simultaneous] = await Promise.all([app.request('detectExternal'), app.request('detectExternal')])
  assert.equal(first.status, 'connected')
  assert.deepEqual(simultaneous, first)
  assert.equal(app.calls.length, 4, 'Simultaneous detection shares one set of probes.')
  assert.equal(first.instance.kind, 'external')
  assert.equal(first.instance.url, automatic)
  assert.equal(first.instance.version, '0.47.5')
  assert.equal(first.instance.device, 'mps')
  const repeated = await app.request('detectExternal')
  assert.equal(repeated.status, 'already_connected')
  assert.equal(repeated.instance.id, first.instance.id)
  assert.deepEqual(await app.instanceUrls(), [automatic])
  const installed = await app.request('connect', { url: manual, label: 'Manually selected' })
  assert.equal(installed.label, 'Manually selected')
  assert.deepEqual(new Set(await app.instanceUrls()), new Set([automatic, manual]))
})

test('ambiguous detection leaves settings untouched and never offers the managed engine', async t => {
  const owned = 'http://127.0.0.1:19141'
  const starting = 'http://127.0.0.1:19142'
  const app = await setup(t, {
    responders: [[automatic, modelStats], [otherAutomatic, modelStats], [owned, modelStats], [starting, modelStats]],
    managed: { state: 'running', version: '0.47.5', address: owned },
    desktopAddresses: [owned, starting, 'http://localhost:8188/'],
    managedAddresses: [owned, starting],
  })
  await app.request('enable')
  assert.deepEqual(await app.instanceUrls(), [owned])
  app.calls.length = 0
  const result = await app.request('detectExternal')
  assert.equal(result.status, 'choose')
  assert.deepEqual(new Set(result.candidates.map(item => item.url)), new Set([automatic, otherAutomatic]))
  assert.equal(result.candidates.length, 2)
  assert.equal(result.candidates.every(item => typeof item.label === 'string' && item.version === '0.47.5' && item.device === 'mps' && !item.connected), true)
  assert.ok(app.calls.every(call => ![owned, starting].includes(call.origin)), 'Discovery contacted a port owned by a running or starting managed engine.')
  assert.deepEqual(await app.instanceUrls(), [owned])
})

test('automatic reconnect keeps the registered ComfyUI identity, user and existing workflow', async t => {
  const app = await setup(t, { responders: [[manual, modelStats]], desktopAddresses: ['http://localhost:19214/'] })
  await app.request('enable')
  const original = await app.request('connect', { url: manual, user: 'studio-a', label: 'Studio Desktop' })
  const [workflow] = await app.request('import', { instanceId: original.id, graph, name: 'Studio export' })
  await app.request('disconnect', { instanceId: original.id })
  assert.deepEqual(await app.instanceUrls(), [])
  app.calls.length = 0
  const restored = await app.request('detectExternal')
  assert.equal(restored.status, 'connected')
  assert.equal(restored.instance.id, original.id)
  assert.equal(restored.instance.user, 'studio-a')
  assert.equal(restored.instance.label, 'Studio Desktop')
  assert.ok(app.calls.some(call => call.origin === manual && call.user === 'studio-a'))
  assert.equal(app.calls.some(call => call.origin === manual && call.user === undefined), false)
  const state = await app.status()
  assert.equal(state.instances.length, 1)
  assert.deepEqual(state.workflows.map(item => [item.id, item.instanceId]), [[workflow.id, original.id]])
})

test('a trusted Desktop configuration contributes one normalized local candidate', async t => {
  const app = await setup(t, {
    responders: [[manual, modelStats]],
    desktopAddresses: ['localhost:19214', 'http://127.0.0.1:19214/', manual],
  })
  await app.request('enable')
  const result = await app.request('detectExternal')
  assert.equal(result.status, 'connected')
  assert.equal(result.instance.url, manual)
  assert.deepEqual(await app.instanceUrls(), [manual])
  assert.equal(app.calls.filter(call => call.origin === manual).length, 1)
})

test('a failing Desktop discovery bridge still permits an explicit manual connection', async t => {
  const app = await setup(t, { responders: [[manual, modelStats]] })
  await app.request('enable')
  app.failDetection()
  await assert.rejects(app.request('detectExternal'), { status: 503, message: /enter the ComfyUI address/ })
  assert.deepEqual(app.calls, [])
  assert.equal((await app.request('connect', { url: manual })).url, manual)
  assert.deepEqual(await app.instanceUrls(), [manual])
})

test('one detection is bounded when the runtime supplies many distinct valid loopback addresses', async t => {
  const desktopAddresses = Array.from({ length: 30 }, (_, index) => `http://127.0.0.1:${20000 + index}`)
  const app = await setup(t, { desktopAddresses })
  await app.request('enable')
  assert.equal((await app.request('detectExternal')).status, 'none')
  assert.equal(app.calls.length, 16)
  assert.equal(new Set(app.calls.map(call => call.origin)).size, 16)
  assert.deepEqual(await app.instanceUrls(), [])
})

for (const action of ['test', 'detectExternal', 'connect']) {
  test(`a late ${action} result cannot restore a disconnected instance`, async t => {
    const entered = Promise.withResolvers()
    const response = Promise.withResolvers()
    let connected = false
    const app = await setup(t, { responders: [[manual, () => {
      if (!connected) return Response.json(modelStats)
      entered.resolve()
      return response.promise
    }]] })
    await app.request('enable')
    const instance = await app.request('connect', { url: manual })
    connected = true
    const pending = app.request(action, { instanceId: instance.id, url: manual })
    await entered.promise
    await app.request('disconnect', { instanceId: instance.id })
    response.resolve(Response.json(modelStats))
    await assert.rejects(pending, { status: 409 })
    assert.deepEqual(await app.instanceUrls(), [])
  })
}

for (const action of ['detectExternal', 'connect']) test(`${action} loses permission to connect if the workspace becomes read-only mid-probe`, async t => {
  const entered = Promise.withResolvers()
  const response = Promise.withResolvers()
  const app = await setup(t, { responders: [[automatic, () => {
    entered.resolve()
    return response.promise
  }]] })
  await app.request('enable')
  const pending = assert.rejects(app.request(action, { url: automatic }), { status: 403 })
  await entered.promise
  app.makeReadOnly()
  response.resolve(Response.json(modelStats))
  await pending
  assert.deepEqual(await app.instanceUrls(), [])
})
