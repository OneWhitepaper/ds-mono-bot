// Per-Agent JSONL channels to the independently signed MoMo native helper.
// The helper service is shared by the executable generation; handles and
// snapshots remain connection-scoped in the native process.
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const SOCKET_PREFIX = '/tmp/momo-cua-'
const PROTOCOL = 1
const FRAME_LIMIT = 16_384

const nonEmpty = value => typeof value === 'string' && value.length > 0
const isKey = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

export function momoSocketPath(root, runtimeKey, uid = process.getuid?.() ?? 0) {
  if (!isKey(runtimeKey) || !Number.isInteger(uid) || uid < 0) throw new TypeError('Invalid MoMo helper runtime identity')
  return join(root, `${uid}.${runtimeKey}.sock`)
}

function readFrame(socket, timeoutMs, maxBytes = FRAME_LIMIT) {
  return new Promise((resolveFrame, reject) => {
    let bytes = Buffer.alloc(0)
    const timer = setTimeout(() => finish(new Error('Timed out waiting for the MoMo helper handshake')), timeoutMs)
    timer.unref?.()
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('end', onEnd)
    }
    const finish = (error, frame, rest) => {
      cleanup()
      if (error) reject(error)
      else resolveFrame({ frame, rest })
    }
    const onError = error => finish(error)
    const onEnd = () => finish(new Error('MoMo helper closed during its handshake'))
    const onData = chunk => {
      bytes = Buffer.concat([bytes, chunk])
      if (bytes.length > maxBytes) return finish(new Error('MoMo helper handshake exceeded its size limit'))
      const end = bytes.indexOf(10)
      if (end < 0) return
      try {
        const frame = JSON.parse(bytes.subarray(0, end).toString('utf8'))
        finish(null, frame, bytes.subarray(end + 1))
      } catch (error) { finish(new Error(`MoMo helper sent invalid handshake JSON: ${String(error?.message ?? error)}`)) }
    }
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('end', onEnd)
  })
}

function channelConfig(config) {
  return {
    maxRequestBytes: config.maxRequestBytes,
    maxResponseBytes: config.maxResponseBytes,
    timeoutMs: config.timeoutMs,
    axTimeoutMs: config.axTimeoutMs,
    screenshotTimeoutMs: config.screenshotTimeoutMs,
    textEventIntervalMs: config.textEventIntervalMs,
    maxClickHoldMs: config.maxClickHoldMs,
    graceMs: config.graceMs,
    maxAppMatches: config.maxAppMatches,
    maxClipboardBytes: config.maxClipboardBytes,
    pasteReadTimeoutMs: config.pasteReadTimeoutMs,
    dragDurationMs: config.dragDurationMs,
    dragSteps: config.dragSteps,
    maxElements: config.maxElements,
    maxDepth: config.maxDepth,
  }
}

function launchWithSubprocess(owner, config, args) {
  const app = resolve(dirname(config.helperPath), '..', '..')
  return owner.subprocess.spawn({
    argv: ['/usr/bin/open', '-g', '-n', app, '--args', '--momo-serve', '--momo-socket', args.socketPath, '--momo-runtime-key', args.runtimeKey],
    cwd: config.cwd || dirname(app),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    graceMs: config.graceMs,
  })
}

async function secureSocketRoot(root, uid) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid) throw new Error('MoMo helper socket directory is not a private directory owned by this user')
  if ((info.mode & 0o077) !== 0) await chmod(root, 0o700)
}

function connect(socketPath, timeoutMs) {
  return new Promise((resolveSocket, reject) => {
    const socket = createConnection(socketPath)
    let settled = false
    const timer = setTimeout(() => finish(new Error('Timed out connecting to the MoMo helper')), timeoutMs)
    timer.unref?.()
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
      if (error) {
        socket.destroy()
        reject(error)
      } else resolveSocket(value)
    }
    const onConnect = () => finish(null, socket)
    const onError = error => finish(error)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

async function connectOrStart(owner, config, args, launch) {
  const deadline = Date.now() + config.connectTimeoutMs
  let started = false
  let processHandle
  let launchError
  let lastError
  while (Date.now() < deadline) {
    try { return { socket: await connect(args.socketPath, Math.max(1, deadline - Date.now())), processHandle } }
    catch (error) {
      lastError = error
      if (!started) {
        if (error?.code !== 'ECONNREFUSED' && error?.code !== 'ENOENT') throw error
        // Only the native service holding the startup lock may remove a stale
        // socket; another Agent may have bound this path since connect failed.
        processHandle = await launch(args, owner, config)
        started = true
        processHandle?.done?.then(outcome => {
          if (outcome?.exitCode !== 0 && outcome?.exitCode !== undefined) launchError = new Error(`Could not launch MoMo Computer Use (exit ${outcome.exitCode})`)
        }, error => { launchError = error })
      }
      await delay(30)
    }
  }
  if (launchError) throw launchError
  throw new Error(`Could not connect to MoMo Computer Use: ${String(lastError?.message ?? 'startup timed out')}`)
}

/**
 * Create one Host-managed operation channel. The only injectable pieces are
 * the socket root, uid, platform and launch seam used by tests.
 */
export function createMomoChannel(owner, config, options = {}) {
  const root = options.root ?? (options.platform === 'darwin' || process.platform === 'darwin'
    ? `${SOCKET_PREFIX}${process.getuid?.() ?? 0}` : join(options.root ?? '/tmp', 'momo-cua'))
  const uid = options.uid ?? process.getuid?.() ?? 0
  const stdin = new PassThrough({ highWaterMark: 64 * 1024 })
  const stdout = new PassThrough({ highWaterMark: 64 * 1024 })
  // NativeClient attaches its own listeners; these fallbacks also keep early
  // startup failures from becoming unhandled stream errors before it can do so.
  stdin.on('error', () => {})
  stdout.on('error', () => {})
  const launch = options.launch ?? (args => launchWithSubprocess(owner, config, args))
  let socket
  let started = false
  let closed = false
  let handshaken = false
  let failure
  let startPromise
  let resolveDone
  let rejectDone
  const done = new Promise((resolveDonePromise, rejectDonePromise) => { resolveDone = resolveDonePromise; rejectDone = rejectDonePromise })
  done.catch(() => {})
  const fail = error => {
    if (closed) return
    failure = error instanceof Error ? error : new Error(String(error))
    stdin.destroy(failure)
    stdout.destroy(failure)
    socket?.destroy(failure)
    rejectDone(failure)
    closed = true
  }
  const finish = () => {
    if (closed) return
    closed = true
    stdin.destroy()
    stdout.end()
    resolveDone()
  }
  const start = async () => {
    if (started) return startPromise
    started = true
    startPromise = (async () => {
      if (typeof owner?.subprocess?.spawn !== 'function' && options.launch === undefined) throw new Error('MoMo Computer Use requires the managed subprocess service')
      const executable = await readFile(config.helperPath)
      const runtimeKey = createHash('sha256').update(executable).digest('hex')
      await secureSocketRoot(root, uid)
      if (closed) return
      const socketPath = momoSocketPath(root, runtimeKey, uid)
      if (Buffer.byteLength(socketPath) >= 104) throw new Error('MoMo helper socket path is too long for macOS')
      const args = { socketPath, runtimeKey, uid, limits: channelConfig(config) }
      const connected = await connectOrStart(owner, config, args, launch)
      socket = connected.socket
      if (closed) { socket.destroy(); return }
      socket.setNoDelay(true)
      socket.on('error', error => { if (!closed) fail(error) })
      const hello = { type: 'hello', protocol: PROTOCOL, runtimeKey, limits: args.limits }
      socket.write(`${JSON.stringify(hello)}\n`)
      const { frame, rest } = await readFrame(socket, config.connectTimeoutMs)
      if (frame?.type === 'rejected' && frame.code === 'UNAUTHORIZED_HOST') {
        throw new Error('MoMo Computer Use requires the signed packaged MoMo bot desktop. Start the packaged application; npm start and standalone Node clients cannot use this helper.')
      }
      if (frame?.type !== 'ready' || frame.protocol !== PROTOCOL || frame.runtimeKey !== runtimeKey
        || !Number.isSafeInteger(frame.pid) || frame.pid <= 0 || !nonEmpty(frame.instanceId)) {
        throw new Error('MoMo helper handshake returned an invalid ready frame or runtime key')
      }
      if (closed) { socket.destroy(); return }
      handshaken = true
      if (rest.length) stdout.write(rest)
      socket.pipe(stdout)
      socket.once('end', finish)
      socket.once('close', finish)
      stdin.pipe(socket)
      return { runtimeKey, pid: frame.pid, instanceId: frame.instanceId }
    })()
    return startPromise
  }
  // NativeClient writes into stdin immediately. Hold those bytes until the
  // helper has passed the version handshake, then expose them on the socket.
  void start().catch(fail)

  const waitForClose = async () => {
    if (!closed) {
      const timer = delay(config.graceMs).then(() => {
        if (!closed) {
          socket?.destroy()
          finish()
        }
      })
      await Promise.race([done, timer])
    }
    if (failure) throw failure
  }
  const close = () => {
    if (closed) return
    if (!started || !socket || !handshaken) {
      socket?.destroy()
      finish()
      return
    }
    stdin.end()
    if (socket?.writable) socket.end()
  }

  return { stdin, stdout, done, close, waitForClose }
}
