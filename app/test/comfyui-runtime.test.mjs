import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { materializeArchive } from '../src/comfyui/archives.mjs'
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
