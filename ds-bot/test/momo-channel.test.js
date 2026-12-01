import assert from 'node:assert/strict'
import { CuaConfig } from '@deepseek-ai/dsh-cua'
import { NativeClient } from '@deepseek-ai/dsh-cua/native-client'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { createMomoChannel, momoSocketPath } from '../src/host/computer/momo-channel.js'
import { createMomoBackend } from '../src/host/computer/momo-provider.js'

const limits = {
  helperPath: '/tmp/MoMo Computer Use.app/Contents/MacOS/momo-cua-native',
  cwd: '/tmp', timeoutMs: 3000, connectTimeoutMs: 3000, screenshotTimeoutMs: 1000,
  axTimeoutMs: 500, maxRequestBytes: 1024, maxResponseBytes: 4096, graceMs: 1000,
  textEventIntervalMs: 0, maxClickHoldMs: 5000,
}
const unixSocketOnly = { skip: process.platform === 'win32' && 'The macOS helper transport requires Unix sockets and POSIX ownership' }

function readLine(socket) {
  return new Promise((resolve, reject) => {
    let data = ''
    const onData = chunk => {
      data += chunk.toString()
      const end = data.indexOf('\n')
      if (end < 0) return
      socket.off('data', onData)
      resolve(JSON.parse(data.slice(0, end)))
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

test('MoMo channel validates the helper handshake and isolates one Agent connection', unixSocketOnly, async () => {
  const root = await mkdtemp('/tmp/mc-')
  const helper = join(root, 'native-helper')
  await writeFile(helper, 'fixture helper')
  let connection
  const server = createServer(socket => { connection = socket })
  let launchArgs
  const launch = async args => {
    launchArgs = args
    await new Promise((resolve, reject) => server.listen(args.socketPath, resolve).once('error', reject))
    return { done: new Promise(() => {}), async terminate() {}, async waitForExit() { return true } }
  }
  const channel = createMomoChannel({}, { ...limits, helperPath: helper }, { root, uid: process.getuid?.() ?? 0, platform: 'darwin', launch })
  try {
    for (let i = 0; connection === undefined && i < 100; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(connection, 'the managed helper launch creates one socket peer')
    const hello = await readLine(connection)
    assert.deepEqual(hello, {
      type: 'hello', protocol: 1,
      runtimeKey: createHash('sha256').update(await readFile(helper)).digest('hex'),
      limits: {
        maxRequestBytes: 1024, maxResponseBytes: 4096, timeoutMs: 3000,
        axTimeoutMs: 500, screenshotTimeoutMs: 1000, textEventIntervalMs: 0,
        maxClickHoldMs: 5000, graceMs: 1000,
      },
    })
    connection.write(`${JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: hello.runtimeKey, pid: 123, instanceId: 'fixture-instance' })}\n`)
    assert.equal(launchArgs.runtimeKey, hello.runtimeKey)
    assert.equal(launchArgs.socketPath, momoSocketPath(root, hello.runtimeKey, process.getuid?.() ?? 0))
    const request = { id: 'one', method: 'getCapabilities', params: {} }
    channel.stdin.write(`${JSON.stringify(request)}\n`)
    assert.deepEqual(await readLine(connection), request)
    connection.write(`${JSON.stringify({ id: 'one', result: { ok: true } })}\n`)
    assert.deepEqual(await readLine(channel.stdout), { id: 'one', result: { ok: true } })
    channel.stdin.write(`${JSON.stringify({ type: 'cancel', id: 'one' })}\n`)
    assert.deepEqual(await readLine(connection), { type: 'cancel', id: 'one' })
    channel.close()
    await new Promise(resolve => channel.waitForClose().then(resolve))
    assert.equal(connection.destroyed, true, 'closing one Agent closes its own socket')
  } finally {
    channel.close()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MoMo channel rejects a mismatched helper runtime identity before exposing a connection', unixSocketOnly, async () => {
  const root = await mkdtemp('/tmp/mc-')
  const helper = join(root, 'native-helper')
  await writeFile(helper, 'fixture helper')
  const server = createServer(socket => {
    void readLine(socket).then(() => socket.write(`${JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: 'wrong', pid: 123, instanceId: 'fixture' })}\n`))
  })
  const launch = async ({ socketPath }) => {
    await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject))
    return { done: new Promise(() => {}), async terminate() {}, async waitForExit() { return true } }
  }
  const channel = createMomoChannel({}, { ...limits, helperPath: helper }, { root, uid: process.getuid?.() ?? 0, platform: 'darwin', launch })
  try {
    await assert.rejects(channel.done, /runtime key/i)
  } finally {
    channel.close()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MoMo socket paths stay short enough for macOS Unix sockets', () => {
  const root = join('/tmp', 'momo-cua-test')
  const socket = momoSocketPath(root, 'a'.repeat(64), 501)
  assert.ok(Buffer.byteLength(socket) < 104, `${socket} must fit sockaddr_un.sun_path`)
  assert.equal(dirname(socket), root)
  assert.equal(basename(socket), `501.${'a'.repeat(64)}.sock`)
})

test('MoMo channel explains when the native helper refuses an untrusted Host', unixSocketOnly, async () => {
  const root = await mkdtemp('/tmp/mca-')
  const helperPath = join(root, 'helper')
  await writeFile(helperPath, 'native authentication fixture')
  const server = createServer(socket => {
    socket.end(`${JSON.stringify({ type: 'rejected', code: 'UNAUTHORIZED_HOST' })}\n`)
  })
  const launch = async ({ socketPath }) => {
    await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject))
    return { done: new Promise(() => {}) }
  }
  const channel = createMomoChannel({}, { ...limits, helperPath }, { root, launch })
  try {
    await assert.rejects(channel.done, /signed packaged MoMo bot desktop.*npm start/u)
  } finally {
    channel.close()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MoMo provider forwards shared CUA defaults and custom native limits across NativeClientConfig', unixSocketOnly, async () => {
  const root = await mkdtemp('/tmp/mcp-')
  const executableDirectory = join(root, 'MoMo Computer Use.app', 'Contents', 'MacOS')
  await mkdir(executableDirectory, { recursive: true })
  const helperPath = join(executableDirectory, 'momo-cua-native')
  await writeFile(helperPath, `fixture helper ${root}`)
  const connected = Promise.withResolvers()
  const server = createServer(socket => connected.resolve(socket))
  const owner = {
    subprocess: {
      spawn({ argv }) {
        const path = argv[argv.indexOf('--momo-socket') + 1]
        server.listen(path)
        return { done: new Promise(() => {}) }
      },
    },
  }
  const configuration = CuaConfig({ helperPath, maxElements: 300, maxDepth: 9, maxAppMatches: 8, dragDurationMs: 600, dragSteps: 15 })
  const backend = createMomoBackend(configuration)
  const channel = backend.createChannel(owner, { ...limits, helperPath })
  try {
    const socket = await connected.promise
    const hello = await readLine(socket)
    for (const key of ['maxClipboardBytes', 'pasteReadTimeoutMs', 'maxElements', 'maxDepth', 'maxAppMatches', 'dragDurationMs', 'dragSteps']) {
      assert.equal(hello.limits[key], configuration[key], `${key} retains the public CUA config value`)
    }
    socket.write(`${JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: hello.runtimeKey, pid: 123, instanceId: 'fixture-instance' })}\n`)
  } finally {
    channel.close()
    await channel.waitForClose()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MoMo channel preserves public NativeClient cancellation and permits a fresh operation afterward', unixSocketOnly, async () => {
  const root = await mkdtemp('/tmp/mcn-')
  const helperPath = join(root, 'helper')
  await writeFile(helperPath, 'native client cancellation fixture')
  const started = Promise.withResolvers()
  const frames = []
  const server = createServer(socket => {
    let buffered = ''
    socket.on('data', chunk => {
      buffered += chunk.toString()
      let end
      while ((end = buffered.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffered.slice(0, end))
        buffered = buffered.slice(end + 1)
        if (frame.type === 'hello') {
          socket.write(`${JSON.stringify({ type: 'ready', protocol: 1, runtimeKey: frame.runtimeKey, pid: 123, instanceId: 'fixture' })}\n`)
        } else {
          frames.push(frame)
          if (frame.method === 'getState') started.resolve()
          else if (frame.type === 'cancel') socket.write(`${JSON.stringify({ id: frame.id, error: { code: 'CANCELLED', message: 'cancelled' } })}\n`)
          else socket.write(`${JSON.stringify({ id: frame.id, result: { ok: true } })}\n`)
        }
      }
    })
  })
  const launch = async ({ socketPath }) => {
    await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject))
    return { done: new Promise(() => {}) }
  }
  const config = { ...limits, helperPath }
  const client = new NativeClient({}, config, (owner, nativeConfig) => createMomoChannel(owner, nativeConfig, { root, launch }))
  try {
    const controller = new AbortController()
    const pending = client.request('getState', {}, controller.signal)
    await started.promise
    controller.abort()
    await assert.rejects(pending, error => error.code === 'NATIVE_CANCELLED')
    const cancelled = frames.find(frame => frame.type === 'cancel')
    assert.equal(typeof frames[0].id, 'string')
    assert.deepEqual(cancelled, { type: 'cancel', id: frames[0].id })
    assert.deepEqual(await client.request('getCapabilities', {}, new AbortController().signal), { ok: true })
    assert.equal(client.disposed, false)
  } finally {
    await client.dispose()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
})
