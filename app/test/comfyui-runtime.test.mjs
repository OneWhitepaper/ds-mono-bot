import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { materializeArchive, partialArchiveProgress } from '../src/comfyui/archives.mjs'
import { processEnvironment, runProcess } from '../src/comfyui/processes.mjs'
import { createComfyRuntime } from '../src/comfyui/runtime.mjs'
import { createComfyCli, venvPython } from '../src/comfyui/cli.mjs'
import { createModelDirectories } from '../src/comfyui/model-directories.mjs'
import { createComfyBridge } from '../src/comfyui-bridge.mjs'

const payload = Buffer.from('locked bytes for a ComfyUI release')
const asset = {
  url: 'https://example.invalid/comfyui.tar.gz',
  sha256: createHash('sha256').update(payload).digest('hex'),
  size: payload.length,
}

async function scratch(testContext) {
  const dir = await mkdtemp(join(tmpdir(), 'momo comfy runtime '))
  testContext.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('resumes a partial download and only exposes the verified archive', async t => {
  const directory = await scratch(t)
  const splitAt = 11
  await writeFile(join(directory, `${asset.sha256}-comfyui.tar.gz.partial`), payload.subarray(0, splitAt))
  const recorded = []
  const path = await materializeArchive(asset, {
    directory,
    retryDelays: [],
    report(...sizes) { recorded.push(sizes) },
    fetchImpl(_url, options) {
      assert.equal(options.headers.range, `bytes=${splitAt}-`)
      return new Response(payload.subarray(splitAt), {
        status: 206,
        headers: { 'content-range': `bytes ${splitAt}-${asset.size - 1}/${asset.size}` },
      })
    },
  })
  assert.deepEqual(await readFile(path), payload)
  assert.deepEqual(recorded.at(-1), [asset.size, asset.size])
  assert.deepEqual(await readdir(directory), [`${asset.sha256}-comfyui.tar.gz`])
})

test('reports the real size of a saved partial archive', async t => {
  const directory = await scratch(t)
  await writeFile(join(directory, `${asset.sha256}-comfyui.tar.gz.partial`), payload.subarray(0, 13))
  assert.deepEqual(await partialArchiveProgress(directory, asset), { completedBytes: 13, totalBytes: payload.length })
  assert.equal(await partialArchiveProgress(join(directory, 'missing'), asset), null)
})

test('retries a stalled stream from the bytes already saved', async t => {
  const directory = await scratch(t)
  const splitAt = 11
  const ranges = []
  const path = await materializeArchive(asset, {
    directory,
    retryDelays: [0],
    idleTimeoutMs: 25,
    fetchImpl(_url, options) {
      ranges.push(options.headers.range)
      if (ranges.length === 1) {
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(payload.subarray(0, splitAt)) } }))
      }
      return new Response(payload.subarray(splitAt), {
        status: 206,
        headers: { 'content-range': `bytes ${splitAt}-${asset.size - 1}/${asset.size}` },
      })
    },
  })
  assert.deepEqual(ranges, [undefined, `bytes=${splitAt}-`])
  assert.deepEqual(await readFile(path), payload)
})

test('reports a network stall separately from cancellation and retains the partial', async t => {
  const directory = await scratch(t)
  const partial = join(directory, `${asset.sha256}-comfyui.tar.gz.partial`)
  await writeFile(partial, payload.subarray(0, 11))
  const controller = new AbortController()
  await assert.rejects(materializeArchive(asset, {
    directory, signal: controller.signal, retryDelays: [], idleTimeoutMs: 25,
    fetchImpl(_url, { headers }) {
      assert.equal(headers.range, 'bytes=11-')
      return new Response(new ReadableStream(), {
        status: 206,
        headers: { 'content-range': `bytes 11-${asset.size - 1}/${asset.size}` },
      })
    },
  }), /stalled because no data arrived/u)
  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(await readFile(partial), payload.subarray(0, 11))
})

test('receiving data resets the download idle timeout', async t => {
  const directory = await scratch(t)
  const chunks = [payload.subarray(0, 10), payload.subarray(10, 20), payload.subarray(20)]
  const path = await materializeArchive(asset, {
    directory,
    idleTimeoutMs: 35,
    fetchImpl: () => new Response(new ReadableStream({
      async pull(controller) {
        await wait(20)
        const chunk = chunks.shift()
        if (chunk) controller.enqueue(chunk)
        else controller.close()
      },
    })),
  })
  assert.deepEqual(await readFile(path), payload)
})

test('full response replaces rather than appends to a partial download', async t => {
  const directory = await scratch(t)
  await writeFile(join(directory, `${asset.sha256}-comfyui.tar.gz.partial`), 'old data')
  const path = await materializeArchive(asset, { directory, fetchImpl: () => new Response(payload) })
  assert.deepEqual(await readFile(path), payload)
})

test('wrong bytes in a local archive are rejected without publishing or deleting the input', async t => {
  const directory = await scratch(t)
  const localArchive = join(directory, 'downloaded-by-user.tar.gz')
  const wrong = Buffer.alloc(asset.size, 'x')
  await writeFile(localArchive, wrong)
  await assert.rejects(materializeArchive(asset, { directory, localArchive }), /SHA-256/u)
  assert.deepEqual(await readFile(localArchive), wrong)
  assert.deepEqual(await readdir(directory), ['downloaded-by-user.tar.gz'])
})

test('a valid cache cannot make an unrelated manually selected archive pass validation', async t => {
  const directory = await scratch(t)
  const cache = join(directory, `${asset.sha256}-comfyui.tar.gz`)
  const localArchive = join(directory, 'other.tar.gz')
  await writeFile(cache, payload)
  await writeFile(localArchive, Buffer.alloc(asset.size, 'x'))
  await assert.rejects(materializeArchive(asset, { directory, localArchive }), /SHA-256/u)
  assert.deepEqual(await readFile(cache), payload)
})

test('an invalid resume position resets the partial before retrying', async t => {
  const directory = await scratch(t)
  await writeFile(join(directory, `${asset.sha256}-comfyui.tar.gz.partial`), payload.subarray(0, 10))
  const ranges = []
  const path = await materializeArchive(asset, {
    directory,
    retryDelays: [1],
    fetchImpl(_url, options) {
      ranges.push(options.headers.range)
      return ranges.length === 1
        ? new Response(payload, { status: 206, headers: { 'content-range': `bytes 0-${asset.size - 1}/${asset.size}` } })
        : new Response(payload)
    },
  })
  assert.deepEqual(ranges, ['bytes=10-', undefined])
  assert.deepEqual(await readFile(path), payload)
})

test('child receives plugin-local settings and a fresh environment', async t => {
  const dir = await scratch(t)
  const env = processEnvironment(dir, {
    HOME: '/another/home', LANG: 'en_US.UTF-8', COMFY_WHERE: 'cloud',
    COMFY_LOCAL_URL: 'http://localhost:8189', DSH_HOME: '/another/dsh',
    GIT_CONFIG_GLOBAL: '/another/gitrc', PYTHONPATH: '/another/python',
    COMFY_CLOUD_TOKEN: 'test-value', HF_TOKEN: 'test-value',
  })
  assert.equal(env.HOME, dir)
  assert.equal(env.USERPROFILE, dir)
  assert.equal(env.LANG, 'en_US.UTF-8')
  assert.equal(env.DO_NOT_TRACK, '1')
  for (const key of ['COMFY_WHERE', 'COMFY_LOCAL_URL', 'COMFY_CLOUD_TOKEN', 'DSH_HOME', 'GIT_CONFIG_GLOBAL', 'HF_TOKEN', 'PYTHONPATH']) {
    assert.equal(env[key], undefined)
  }
})

test('an aborted child is reaped and leaves no attached process', async t => {
  const dir = await scratch(t)
  const controller = new AbortController()
  const env = processEnvironment(dir)
  const task = runProcess(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    env, cwd: dir, signal: controller.signal, label: 'Test worker',
  })
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(task, { name: 'AbortError' })
})

test('runtime starts without installing Python, and rejects private command until setup', async t => {
  const directory = await scratch(t)
  const runtime = createComfyRuntime({ dataDir: directory })
  t.after(() => runtime.close())
  const state = await runtime.dispatch('status')
  assert.equal(state.cli.state, 'missing')
  assert.equal(state.managed.state, 'missing')
  assert.equal(state.managed.installed, false)
  assert.deepEqual(await readdir(directory), [])
  await assert.rejects(runtime.dispatch('cliCommand'), /Install the ComfyUI command-line tools/u)
  await assert.rejects(runtime.dispatch('command'), /Unknown ComfyUI runtime action/u)
})

test('a restarted runtime resumes a partial ComfyUI package from the saved byte offset', async t => {
  const dataDir = await scratch(t)
  const requested = Promise.withResolvers()
  const runtime = createComfyRuntime({ dataDir, fetchImpl(_url, { headers, signal }) {
    requested.resolve(headers.range)
    return wait(60_000, undefined, { signal })
  } })
  t.after(() => runtime.close())
  if (!(await runtime.dispatch('status')).managed.supported) return t.skip('Managed Apple Silicon release is unavailable on this platform.')
  const downloadDir = join(dataDir, 'comfyui', 'downloads')
  const archive = '38c6647f558d739083d4a400ab261b7fbaf548b869f9820acb026b0899cb7ecb-comfyui-standalone-mac-mps-v0.42.1-env1.tar.gz.partial'
  await mkdir(downloadDir, { recursive: true })
  await writeFile(join(downloadDir, archive), Buffer.alloc(37))
  const state = await runtime.dispatch('status')
  assert.equal(state.managed.partialDownload, true)
  assert.equal(state.managed.state, 'paused')
  assert.equal(state.managed.completedBytes, 37)
  assert.equal(state.managed.totalBytes, 810109512)
  const status = await runtime.dispatch('installManagedDefault')
  assert.ok(['installing', 'downloading'].includes(status.managed.state))
  const range = await Promise.race([requested.promise, wait(2000, null, { ref: false })])
  assert.equal(range, 'bytes=37-')
  await runtime.close()
  assert.equal((await runtime.dispatch('status')).managed.completedBytes, 37)
})

test('resuming after a restart keeps the selected managed installation folder', async t => {
  const dataDir = await scratch(t)
  const directory = await scratch(t)
  const download = () => {
    const requested = Promise.withResolvers()
    const runtime = createComfyRuntime({ dataDir, fetchImpl(_url, { signal }) {
      requested.resolve()
      return wait(60_000, undefined, { signal })
    } })
    t.after(() => runtime.close())
    return { runtime, requested: requested.promise }
  }
  const first = download()
  if (!(await first.runtime.dispatch('status')).managed.supported) return t.skip('Managed Apple Silicon release is unavailable on this platform.')
  await first.runtime.dispatch('installManaged', { directory })
  await Promise.race([first.requested, wait(2000, undefined, { ref: false }).then(() => assert.fail('Initial download did not start.'))])
  await first.runtime.close()
  await rm(join(directory, 'momo-comfyui-runtimes'), { recursive: true })

  const restarted = download()
  await restarted.runtime.dispatch('installManagedDefault')
  await Promise.race([restarted.requested, wait(2000, undefined, { ref: false }).then(() => assert.fail('Retry did not start.'))])
  await restarted.runtime.close()
  assert.deepEqual(await readdir(directory), ['momo-comfyui-runtimes'])
})

test('a successful managed tool setup supersedes an earlier failed standalone setup', async t => {
  const dataDir = await scratch(t)
  const runtime = createComfyRuntime({ dataDir, fetchImpl: async () => new Response(null, { status: 404 }) })
  t.after(() => runtime.close())
  let { cli } = await runtime.dispatch('setupCli')
  for (let i = 0; i < 100 && cli.state === 'installing'; i++) {
    await wait(10)
    cli = (await runtime.dispatch('status')).cli
  }
  assert.equal(cli.state, 'error')
  const tools = createComfyCli({
    root: join(dataDir, 'comfyui'), pythonPath: process.execPath,
    async run(_executable, args) {
      if (args.includes('venv')) {
        const python = venvPython(args.at(-1))
        await mkdir(dirname(python), { recursive: true })
        await writeFile(python, '', { mode: 0o700 })
      }
      return tools.version
    },
  })
  await tools.install(new AbortController().signal)
  assert.equal((await runtime.dispatch('status')).cli.state, 'ready')
  assert.equal((await runtime.dispatch('setupCli')).cli.state, 'ready')
})

test('rollback switches owned revisions and uninstall preserves managed model data', async t => {
  const directory = await scratch(t)
  const root = join(directory, 'comfyui')
  const registry = join(root, 'managed.json')
  const revisions = join(directory, 'momo-comfyui-runtimes')
  const current = randomUUID()
  const previous = randomUUID()
  const models = join(root, 'engine-user', 'models')
  await mkdir(models, { recursive: true })
  await writeFile(join(models, 'keep'), 'local model')
  for (const id of [current, previous]) {
    const revision = join(revisions, id)
    await mkdir(revision, { recursive: true })
    await writeFile(join(revision, '.momo-runtime.json'), JSON.stringify({ id, owner: root }))
  }
  await writeFile(registry, JSON.stringify({ directory, active: current, previous }))
  const runtime = createComfyRuntime({ dataDir: directory })
  t.after(() => runtime.close())

  assert.equal((await runtime.dispatch('rollbackManaged')).managed.canRollback, true)
  assert.deepEqual(JSON.parse(await readFile(registry)), { directory, active: previous, previous: current })
  assert.equal((await runtime.dispatch('removeManaged')).managed.installed, false)
  assert.deepEqual(await readdir(revisions), [])
  assert.equal(await readFile(join(models, 'keep'), 'utf8'), 'local model')
})

test('linked model paths use a fixed ComfyUI category list and preserve the selected folder', async t => {
  const directory = await scratch(t)
  const root = join(directory, 'app-data', 'comfyui')
  const selection = join(directory, 'existing models')
  for (const folder of ['checkpoints', 'clip', 'custom_nodes']) await mkdir(join(selection, folder), { recursive: true })
  const model = join(selection, 'checkpoints', 'keep.safetensors')
  await writeFile(model, 'original model')
  const paths = createModelDirectories(root)

  await paths.add(selection)
  await paths.add(selection)
  const [{ id, path }] = await paths.list()
  assert.equal(path, await realpath(selection))
  assert.equal((await paths.list()).length, 1)
  assert.deepEqual(JSON.parse(await readFile(await paths.prepare(), 'utf8')), {
    [id]: { is_default: false, checkpoints: join(path, 'checkpoints'), text_encoders: join(path, 'clip') },
  })
  const runtime = createComfyRuntime({ dataDir: join(directory, 'app-data') })
  t.after(() => runtime.close())
  assert.deepEqual((await runtime.dispatch('status')).managed.modelDirectories, [{ id, path }])
  assert.deepEqual((await runtime.dispatch('removeManaged')).managed.modelDirectories, [{ id, path }])

  await paths.remove(id)
  assert.deepEqual(await paths.list(), [])
  assert.equal(await paths.prepare(), null)
  assert.equal(await readFile(model, 'utf8'), 'original model')
})

test('adding a paths record requires the folder chosen in the native picker', async () => {
  const calls = []
  const picked = '/native/picked/models'
  const bridge = createComfyBridge({
    runtimeFactory: () => ({
      dispatch(action, body) { calls.push([action, body]); return {} },
      close() {},
    }),
    pickModelDirectory: () => picked,
  })
  try {
    const reply = await new Promise(resolve => bridge.handle({
      type: 'ds-bot:comfyui-runtime', id: 'request', action: 'addModelDirectory', body: { directory: '/untrusted' },
    }, resolve))
    assert.ok(reply.result)
    assert.deepEqual(calls, [['addModelDirectory', { directory: picked }]])
  } finally {
    await bridge.close()
  }
})

test('the editor overview uses only the current engine identity from the desktop runtime', async () => {
  let managed = { state: 'stopped' }
  const bridge = createComfyBridge({
    runtimeFactory: () => ({ dispatch(action) { assert.equal(action, 'status'); return { managed } }, close() {} }),
    managedWorkflow(current) { assert.equal(current, managed); return { name: 'Studio' } },
  })
  const request = () => new Promise(resolve => bridge.handle({
    type: 'ds-bot:comfyui-runtime', id: 'overview', action: 'managedWorkflow', body: { generation: 'other' },
  }, resolve))
  try {
    assert.equal((await request()).result, null)
    managed = { state: 'running', generation: 'current', address: 'http://127.0.0.1:55002' }
    assert.deepEqual((await request()).result, { name: 'Studio' })
  } finally { await bridge.close() }
})

test('one-click installation uses the private runtime location without a picker', async () => {
  const calls = []
  const invalidated = []
  const bridge = createComfyBridge({
    runtimeFactory: () => ({
      dispatch(action, body) { calls.push([action, body]); return { managed: { state: 'installing' } } },
      close() {},
    }),
    pickInstall() { assert.fail('The Discover action must use the runtime default location.') },
    invalidateEditor: id => invalidated.push(id),
  })
  const request = (action, body) => new Promise(resolve => bridge.handle({ type: 'ds-bot:comfyui-runtime', id: action, action, body }, resolve))
  try {
    const reply = await request('installManagedDefault', { directory: '/untrusted/path' })
    assert.deepEqual(reply.result, { managed: { state: 'installing' } })
    assert.deepEqual(calls, [['installManagedDefault', undefined]])
    assert.equal((await request('invalidateEditor', { instanceId: 'managed' })).result, true)
    assert.deepEqual(invalidated, ['managed'])
  } finally {
    await bridge.close()
  }
})
