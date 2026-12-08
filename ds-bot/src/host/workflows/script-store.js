import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { hostname } from 'node:os'
import { homeLock, pidAlive, processStartDefault } from '../home-lock.js'
import { workflowData } from './data.js'
import { writeFileAtomic } from './core/atomic.js'

const MAX_RECORD = 1024 * 1024
const MAX_SNAPSHOT = 4 * MAX_RECORD
const MAX_ENTRY = 272 * 1024
const MAX_ENTRIES = 4096
const MAX_JOURNAL = 32 * MAX_RECORD
const ZERO = '0'.repeat(64)
const held = new Map()
const damage = () => workflowError('refused', 'Workflow storage failed integrity checks. Verify this run before continuing.')
const tooLarge = () => workflowError('invalid', 'This workflow record or attachment is too large to save.')
export const workflowError = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const validWorkflowId = id => typeof id === 'string' && UUID.test(id)

export function syncDirectory(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    fsyncSync(fd)
  } catch (error) {
    if (!['ENOTSUP', 'EINVAL', 'EISDIR'].includes(error.code)
      && !(process.platform === 'win32' && ['EPERM', 'EACCES', 'EBADF'].includes(error.code))) throw error
  } finally { if (fd !== undefined) closeSync(fd) }
}

export function workflowDirectory(root, path, create = false) {
  const suffix = relative(root, path)
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep) || resolve(root, suffix) !== resolve(path)) throw damage()
  let dir = root
  for (const part of ['', ...suffix.split(sep).filter(Boolean)]) {
    dir = join(dir, part)
    let stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat && create) {
      try { mkdirSync(dir, { mode: 0o700 }); syncDirectory(dirname(dir)) } catch (error) { if (error.code !== 'EEXIST') throw error }
      stat = lstatSync(dir)
    }
    if (!stat) return false
    if (!stat.isDirectory()) throw damage()
  }
  return true
}

export function boundedFile(path, limit) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > limit) throw damage()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > limit || stat.dev !== opened.dev || stat.ino !== opened.ino) throw damage()
    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw damage()
      offset += count
    }
    if (fstatSync(fd).size !== bytes.length) throw damage()
    return bytes
  } finally { closeSync(fd) }
}

export function durableWrite(path, data) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw damage()
  writeFileAtomic(path, data, { mode: 0o600 })
  syncDirectory(dirname(path))
}

let ownStart
function processStart(platform, pid) {
  if (pid !== process.pid) return processStartDefault(platform, pid)
  ownStart ??= processStartDefault(platform, pid)
  return ownStart
}

export function claimWorkflowLock(path) {
  if (held.has(path)) return undefined
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && (!existing.isFile() || existing.size > 4096)) throw damage()
  if (existing) {
    let current
    try { current = JSON.parse(boundedFile(path, 4096)) } catch (error) {
      if (error.code !== 'ENOENT') throw damage()
    }
    if (current && !current.released && (current.host !== hostname() || (pidAlive(current.pid) && !current.pidStart))) return undefined
    // homeLock lets its own PID reclaim a lock. Separate Node workers can share
    // that PID, so verify the start identity before reclaiming across isolates.
    if (current && !current.released && current.pid === process.pid) {
      const start = processStart(process.platform, current.pid)
      if (!start || start === current.pidStart) return undefined
    }
  }
  const lock = homeLock(path, { processStart })
  if (lock.claim() !== undefined) return undefined
  held.set(path, lock)
  return {
    owns: lock.owns,
    release() {
      if (lock.owns()) lock.release()
      if (held.get(path) === lock) held.delete(path)
    },
  }
}

const digest = value => createHash('sha256').update(value).digest('hex')
const bindingOf = record => digest(JSON.stringify([
  record.id, record.workflowId, record.revision, record.workflow, record.state?.args ?? record.args,
  record.ownerKey, record.sessionId, record.scopeKey, record.runtimeBuild, record.hostApiVersion,
  record.journalVersion, record.stateVersion,
]))

export function createScriptStore(root, { readRun, writeRun, writable, admit }) {
  const base = join(root, 'script-runs')
  const keyPath = join(root, 'script-integrity.key')
  const runDir = id => {
    if (!validWorkflowId(id)) throw workflowError('invalid', 'Invalid workflow identifier.')
    return join(base, id)
  }
  const localLeases = new Map()

  function key(create = false) {
    try {
      const bytes = boundedFile(keyPath, 32)
      if (bytes.length !== 32) throw damage()
      return bytes
    } catch (error) {
      if (error.code !== 'ENOENT' || !create || readdirSync(base).some(validWorkflowId)) throw damage()
      const bytes = randomBytes(32)
      durableWrite(keyPath, bytes)
      return bytes
    }
  }
  function signed(purpose, body, secret) {
    const tag = createHmac('sha256', secret).update(purpose).update('\0').update(JSON.stringify(body)).digest('hex')
    return { body, tag }
  }
  function openSigned(path, limit, purpose, secret) {
    try {
      const envelope = JSON.parse(boundedFile(path, limit))
      if (typeof envelope?.tag !== 'string' || !/^[0-9a-f]{64}$/.test(envelope.tag)) throw damage()
      const expected = signed(purpose, envelope.body, secret)
      if (!timingSafeEqual(Buffer.from(expected.tag, 'hex'), Buffer.from(envelope.tag, 'hex'))) throw damage()
      return envelope
    } catch { throw damage() }
  }
  function saveSigned(path, max, purpose, body, secret) {
    const envelope = signed(purpose, body, secret)
    const data = JSON.stringify(envelope)
    if (Buffer.byteLength(data) > max) throw tooLarge()
    durableWrite(path, data)
    return envelope.tag
  }
  function readRecord(id) {
    const dir = runDir(id)
    if (!workflowDirectory(root, dir)) return undefined
    const record = openSigned(join(dir, 'record.json'), MAX_RECORD, 'record', key()).body
    if (record.id !== id || record.version !== 2 || record.kind !== 'script' || record.workflow?.kind !== 'script'
      || !Number.isFinite(record.updatedAt) || record.stateVersion !== 1 || record.journalVersion !== 1 || !Number.isSafeInteger(record.generation) || record.generation < 0
      || (record.writeSequence !== undefined && (!Number.isSafeInteger(record.writeSequence) || record.writeSequence < 1))
      || (record.generation ? record.checkpointRef !== record.generation : record.checkpointRef != null)) throw damage()
    return record
  }

  function writeRecord(record, existing, commitCheckpoint = false) {
    const dir = runDir(record.id)
    workflowDirectory(root, base, true)
    if (record.stateVersion !== 1 || record.journalVersion !== 1 || !Number.isSafeInteger(record.generation) || record.generation < 0
      || record.kind !== 'script' || record.workflow?.kind !== 'script' || !Number.isFinite(record.updatedAt)) throw damage()
    const secret = key(!existing)
    if (existing) {
      if ((record.writeSequence ?? 0) !== (existing.writeSequence ?? 0)) throw workflowError('conflict', 'This script run changed. Refresh it before writing.')
      if (bindingOf(existing) !== bindingOf(record)) throw workflowError('refused', 'A script run is bound to its original workflow and inputs.')
      if (existing.status === 'cancelled' && record.status !== 'cancelled') throw workflowError('refused', 'This script run was cancelled.')
      if (record.generation !== existing.generation + Number(commitCheckpoint)
        || (commitCheckpoint ? record.checkpointRef !== record.generation : record.checkpointRef !== existing.checkpointRef)) {
        throw workflowError('refused', 'The script checkpoint generation changed.')
      }
      const writeSequence = (existing.writeSequence ?? 0) + 1
      saveSigned(join(dir, 'record.json'), MAX_RECORD, 'record', { ...record, writeSequence }, secret)
      record.writeSequence = writeSequence
      return
    }
    if (record.generation !== 0 || record.checkpointRef != null) throw damage()
    record.writeSequence = 1
    // The library admission lock excludes other creators. An unpublished
    // directory from an interrupted creation has no reader or live driver.
    for (const name of readdirSync(base)) {
      if (name.startsWith('.create-') && validWorkflowId(name.slice(8))) {
        const orphan = join(base, name)
        if (workflowDirectory(root, orphan)) rmSync(orphan, { recursive: true })
      }
    }
    const stage = join(base, '.create-' + randomUUID())
    try {
      const journal = join(stage, 'journal')
      workflowDirectory(root, journal, true)
      saveSigned(join(journal, 'head.json'), 4096, 'head', { binding: bindingOf(record), sequence: 0, tail: ZERO, bytes: 0 }, secret)
      saveSigned(join(stage, 'record.json'), MAX_RECORD, 'record', record, secret)
      renameSync(stage, dir)
      syncDirectory(base)
    } finally { rmSync(stage, { recursive: true, force: true }) }
  }

  function readHead(journal, binding, secret) {
    const head = openSigned(join(journal, 'head.json'), 4096, 'head', secret).body
    if (head.binding !== binding || !Number.isSafeInteger(head.sequence) || head.sequence < 0 || head.sequence > MAX_ENTRIES
      || !Number.isSafeInteger(head.bytes) || head.bytes < 0 || head.bytes > MAX_JOURNAL) throw damage()
    return head
  }

  function inspect(id, expectedBinding) {
    const current = readRun(id)
    if (current?.kind !== 'script') throw workflowError('refused', 'This script run is unavailable.')
    const binding = bindingOf(current)
    if (expectedBinding !== undefined && binding !== expectedBinding) throw damage()
    const dir = runDir(id)
    const journal = join(dir, 'journal')
    if (!workflowDirectory(root, journal)) throw damage()
    const secret = key()
    const head = readHead(journal, binding, secret)
    const files = readdirSync(journal).filter(name => !/^\.workflow-[0-9a-f-]{36}\.tmp$/.test(name))
    if (files.length !== head.sequence + 1) throw damage()
    let tail = ZERO
    let bytes = 0
    const entries = []
    const tags = [ZERO]
    for (let sequence = 1; sequence <= head.sequence; sequence++) {
      const envelope = openSigned(join(journal, sequence + '.json'), MAX_ENTRY, 'entry', secret)
      const { body, tag } = envelope
      if (body.binding !== binding || body.sequence !== sequence || body.previous !== tail) throw damage()
      entries.push(body.entry)
      tags.push(tag)
      tail = tag
      bytes += Buffer.byteLength(JSON.stringify(envelope))
      if (bytes > MAX_JOURNAL) throw damage()
    }
    if (tail !== head.tail || bytes !== head.bytes) throw damage()
    let snapshot = null
    let checkpointSequence = 0
    if (current.generation) {
      const folder = join(dir, 'checkpoints', String(current.generation))
      if (!workflowDirectory(root, folder)) throw damage()
      const manifest = openSigned(join(folder, 'manifest.json'), 4096, 'checkpoint', secret).body
      if (manifest.binding !== binding || manifest.generation !== current.generation
        || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < 0 || manifest.sequence > head.sequence
        || tags[manifest.sequence] !== manifest.tail) throw damage()
      snapshot = boundedFile(join(folder, 'snapshot.bin'), MAX_SNAPSHOT)
      if (digest(snapshot) !== manifest.snapshotDigest) throw damage()
      checkpointSequence = manifest.sequence
    }
    const fresh = readRun(id)
    const latest = readHead(journal, binding, secret)
    if (fresh.writeSequence !== current.writeSequence || latest.sequence !== head.sequence || latest.tail !== head.tail) {
      throw workflowError('conflict', 'This script run changed while its history was being read. Try again.')
    }
    return { entries, snapshot, checkpointSequence, generation: current.generation, head }
  }

  function acquire(id) {
    writable()
    return admit(() => acquireWithinAdmission(id))
  }
  function acquireWithinAdmission(id) {
    const record = readRun(id)
    if (record?.kind !== 'script') throw workflowError('refused', 'This script run is unavailable.')
    const dir = runDir(id)
    const lock = claimWorkflowLock(join(dir, 'driver.lock'))
    if (!lock) throw workflowError('refused', 'Another driver already holds this workflow lease.')
    localLeases.set(id, lock)
    const binding = bindingOf(record)
    const journal = join(dir, 'journal')
    let verified
    function check() {
      writable()
      if (!workflowDirectory(root, journal) || !lock.owns()) throw workflowError('refused', 'This script driver lease has expired.')
    }
    function load() {
      check()
      const state = inspect(id, binding)
      verified = state.head
      return state
    }
    function headForWrite(secret) {
      if (!verified) load()
      const head = readHead(journal, binding, secret)
      if (head.sequence !== verified.sequence || head.tail !== verified.tail || head.bytes !== verified.bytes) throw damage()
      return head
    }
    function append(entry) {
      check()
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw workflowError('invalid', 'A script journal entry must be a JSON object.')
      const secret = key()
      const head = headForWrite(secret)
      const sequence = head.sequence + 1
      const path = join(journal, sequence + '.json')
      if (lstatSync(path, { throwIfNoEntry: false })) throw damage()
      const clean = workflowData({}, entry, { rejectSecrets: false, maxBytes: MAX_ENTRY })
      const envelope = signed('entry', { binding, sequence, previous: head.tail, entry: clean }, secret)
      const data = JSON.stringify(envelope)
      const size = Buffer.byteLength(data)
      if (size > MAX_ENTRY || sequence > MAX_ENTRIES || size + head.bytes > MAX_JOURNAL) throw tooLarge()
      verified = undefined
      durableWrite(path, data)
      const next = { binding, sequence, tail: envelope.tag, bytes: head.bytes + size }
      saveSigned(join(journal, 'head.json'), 4096, 'head', next, secret)
      verified = next
      return sequence
    }
    function checkpoint(snapshot) {
      check()
      if (!(snapshot instanceof Uint8Array) || snapshot.byteLength > MAX_SNAPSHOT) throw tooLarge()
      const secret = key()
      const head = headForWrite(secret)
      return admit(() => {
        const current = readRun(id)
        const generation = current.generation + 1
        const folder = join(dir, 'checkpoints', String(generation))
        workflowDirectory(root, folder, true)
        durableWrite(join(folder, 'snapshot.bin'), snapshot)
        const manifest = { binding, generation, sequence: head.sequence, tail: head.tail, snapshotDigest: digest(snapshot) }
        saveSigned(join(folder, 'manifest.json'), 4096, 'checkpoint', manifest, secret)
        const next = { ...current, generation, checkpointRef: generation }
        writeRun(next, current)
        if (generation > 2) {
          const old = join(dir, 'checkpoints', String(generation - 2))
          if (workflowDirectory(root, old)) { rmSync(old, { recursive: true }); syncDirectory(dirname(old)) }
        }
        return next
      })
    }
    return { append, checkpoint, load, release() {
      if (localLeases.get(id) === lock) localLeases.delete(id)
      lock.release()
    } }
  }
  function protectWrite(id) {
    if (localLeases.get(id)?.owns()) return undefined
    const lock = claimWorkflowLock(join(runDir(id), 'driver.lock'))
    if (!lock) throw workflowError('refused', 'Another driver already holds this workflow lease.')
    return lock
  }
  function evictable(id) {
    let lease
    try {
      lease = acquireWithinAdmission(id)
      // A crash can leave the durable intent ahead of the run metadata. Keep the
      // evidence even if the control record was subsequently marked terminal.
      const pending = new Map()
      for (const entry of lease.load().entries) {
        if (entry.event === 'intent') pending.set(entry.slot, entry.kind)
        if (entry.event === 'result' || entry.event === 'retry') pending.delete(entry.slot)
        if (entry.event === 'waiting' && ['ask.ai', 'ask.decide'].includes(pending.get(entry.slot))) pending.delete(entry.slot)
      }
      return pending.size === 0
    } catch {
      // A live driver or unverifiable record is ineligible for automatic cleanup.
      return false
    } finally { lease?.release() }
  }
  return { acquire, inspect, readRecord, writeRecord, evictable, protectWrite }
}
