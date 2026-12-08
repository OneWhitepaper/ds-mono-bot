import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WORKFLOW_MAX_BYTES } from '../../shared/workflows/format.js'
import { scriptDefinitionSchema } from '../../shared/workflows/script-definition.js'
import {
  boundedFile, claimWorkflowLock, createScriptStore, durableWrite, syncDirectory,
  validWorkflowId, workflowDirectory, workflowError,
} from './script-store.js'

export { workflowError }
const LIMITS = { items: 128, runs: 96 }
const MAX_BYTES = { items: WORKFLOW_MAX_BYTES + 16_384, runs: 1024 * 1024 }
const TERMINAL = new Set(['done', 'cancelled', 'failed'])
const duplicate = () => workflowError('refused', 'A duplicate workflow identifier already exists.')
const unreadable = () => workflowError('refused', 'A workflow record could not be read.')

export function createWorkflowStore(home, writable) {
  const root = join(home, 'workflows')
  const transaction = join(root, '.admission.json')
  let catalogSnapshot
  const directory = (kind, script) => join(root, script ? 'script-' + kind : kind)
  function verifyKind(kind) {
    if (!Object.hasOwn(LIMITS, kind)) throw workflowError('invalid', 'Invalid workflow record kind.')
  }
  function path(kind, id, script) {
    verifyKind(kind)
    if (!validWorkflowId(id)) throw workflowError('invalid', 'Invalid workflow identifier.')
    return script && kind === 'runs' ? join(directory(kind, true), id, 'record.json') : join(directory(kind, script), id + '.json')
  }
  function ensureWritable() {
    const reason = writable()
    if (reason !== undefined) throw workflowError('read-only', typeof reason === 'string' ? reason : 'The workflow library is read-only.')
  }
  function exists(kind, id, script) {
    const file = path(kind, id, script)
    if (!workflowDirectory(root, dirname(file))) return false
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (script && kind === 'runs' && !stat) throw unreadable()
    if (stat && !stat.isFile()) throw unreadable()
    return !!stat
  }
  function location(kind, id) {
    const legacy = exists(kind, id, false)
    const script = exists(kind, id, true)
    if (legacy && script) throw duplicate()
    return script ? true : legacy ? false : undefined
  }
  function readAt(kind, id, script) {
    try {
      if (script && kind === 'runs') return scriptStore.readRecord(id)
      const record = JSON.parse(boundedFile(path(kind, id, script), MAX_BYTES[kind]))
      if (record?.id !== id || record.version !== (script ? 2 : 1) || !Number.isFinite(record.updatedAt)
        || (record.workflow?.kind === 'script') !== script || (script && !scriptDefinitionSchema.safeParse(record.workflow).success)) throw unreadable()
      return record
    } catch (error) {
      if (error?.code?.startsWith('bot/')) throw error
      throw unreadable()
    }
  }
  function readInternal(kind, id) {
    const script = location(kind, id)
    return script === undefined ? undefined : readAt(kind, id, script)
  }
  function index(kind) {
    verifyKind(kind)
    const names = new Map()
    for (const script of [false, true]) {
      const dir = directory(kind, script)
      if (!workflowDirectory(root, dir)) continue
      for (const name of readdirSync(dir)) {
        const id = script && kind === 'runs' ? name : name.endsWith('.json') ? name.slice(0, -5) : undefined
        if (!validWorkflowId(id)) continue
        if (names.has(id)) throw duplicate()
        names.set(id, script)
      }
    }
    return names
  }
  function records(kind, names = index(kind)) {
    return [...names].map(([id, script]) => {
      if (!workflowDirectory(root, dirname(path(kind, id, script)))) throw unreadable()
      return readAt(kind, id, script)
    }).sort((a, b) => b.updatedAt - a.updatedAt)
  }
  function cleanRun(run) {
    return TERMINAL.has(run.status) && !run.cleanupPending && !run.inFlight
      && (run.kind !== 'script' || scriptStore.evictable(run.id))
  }
  function finishAdmission() {
    if (!lstatSync(transaction, { throwIfNoEntry: false })) return
    const { addId, removeId } = JSON.parse(boundedFile(transaction, 1024))
    if (!validWorkflowId(addId) || !validWorkflowId(removeId) || addId === removeId) throw unreadable()
    // Publish the replacement first. After a crash either the old record survives or
    // the committed replacement authorizes removal of the selected terminal run.
    if (location('runs', addId) !== undefined) {
      const script = location('runs', removeId)
      if (script !== undefined) {
        const run = readAt('runs', removeId, script)
        if (!cleanRun(run)) throw workflowError('refused', 'The workflow selected for cleanup is still active.')
        const file = path('runs', removeId, script)
        if (script) {
          // A directory removal may be interrupted. Move it out of the catalog first.
          const trash = join(directory('runs', true), '.removed-' + removeId)
          renameRunToTrash(dirname(file), trash)
        } else { unlinkSync(file); syncDirectory(dirname(file)) }
      } else {
        const trash = join(directory('runs', true), '.removed-' + removeId)
        if (workflowDirectory(root, trash)) rmSync(trash, { recursive: true })
      }
    }
    unlinkSync(transaction)
    syncDirectory(root)
  }
  function admit(action) {
    ensureWritable()
    mkdirSync(home, { recursive: true, mode: 0o700 })
    workflowDirectory(root, root, true)
    const lock = claimWorkflowLock(join(root, '.library.lock'))
    if (!lock) throw workflowError('refused', 'The workflow library is busy. Try again.')
    try {
      finishAdmission()
      return action()
    } finally { lock.release() }
  }
  function beforeRead() {
    if (workflowDirectory(root, root) && lstatSync(transaction, { throwIfNoEntry: false })) admit(() => {})
  }
  const scriptStore = createScriptStore(root, {
    readRun: id => readInternal('runs', id),
    writeRun: (next, old) => scriptStore.writeRecord(next, old, true),
    writable: ensureWritable, admit,
  })

  function catalogStamp() {
    const names = [...index('items')].sort(([a], [b]) => a.localeCompare(b))
    const stamps = names.map(([id, script]) => {
      const stat = lstatSync(path('items', id, script), { bigint: true })
      if (!stat.isFile() || stat.size > BigInt(MAX_BYTES.items)) throw unreadable()
      return [script, id, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':')
    })
    return { names, key: stamps.join('|') }
  }
  function catalog() {
    try {
      beforeRead()
      const before = catalogStamp()
      if (catalogSnapshot?.key === before.key) return catalogSnapshot.rows
      catalogSnapshot = undefined
      const rows = before.names.map(([id, script]) => {
        const item = readAt('items', id, script)
        if (typeof item.title !== 'string' || typeof item.workflow?.summary !== 'string'
          || typeof item.source?.ownerKey !== 'string' || !['active', 'deleted'].includes(item.status)
          || (item.source.private !== undefined && typeof item.source.private !== 'boolean')
          || (item.source.botId !== undefined && typeof item.source.botId !== 'string')
          || (item.shared !== undefined && typeof item.shared !== 'boolean')) throw unreadable()
        return Object.freeze({
          id: item.id, title: item.title, summary: item.workflow.summary, status: item.status, updatedAt: item.updatedAt,
          ...(script ? { kind: 'script' } : {}),
          shared: item.shared === true, source: Object.freeze({ ownerKey: item.source.ownerKey, private: item.source.private === true, botId: item.source.botId }),
        })
      }).sort((a, b) => b.updatedAt - a.updatedAt)
      if (catalogStamp().key !== before.key) throw workflowError('refused', 'The workflow library changed while it was being read. Try again.')
      catalogSnapshot = { key: before.key, rows: Object.freeze(rows) }
      return catalogSnapshot.rows
    } catch (error) {
      catalogSnapshot = undefined
      if (error?.code?.startsWith?.('bot/')) throw error
      throw unreadable()
    }
  }
  function write(kind, record, { create = false } = {}) {
    const script = record.workflow?.kind === 'script' || record.kind === 'script'
    const file = path(kind, record.id, script)
    if (record.version !== (script ? 2 : 1) || !Number.isFinite(record.updatedAt)) throw unreadable()
    if (script && !scriptDefinitionSchema.safeParse(record.workflow).success) throw workflowError('invalid', 'Invalid script workflow definition.')
    const serialized = JSON.stringify(record) + '\n'
    if (Buffer.byteLength(serialized) > MAX_BYTES[kind]) throw workflowError('invalid', 'This workflow record is too large to save.')
    return admit(() => {
      const existing = location(kind, record.id)
      if (existing !== undefined && (create || existing !== script)) throw duplicate()
      const names = existing === undefined && index(kind)
      let expired
      if (names && names.size >= LIMITS[kind]) {
        expired = kind === 'runs' && records(kind, names).reverse().find(cleanRun)
        if (!expired) throw workflowError('refused', kind === 'runs' ? 'Finish or cancel a paused workflow run to make room.' : 'The workflow library is full.')
        durableWrite(transaction, JSON.stringify({ addId: record.id, removeId: expired.id }))
      }
      if (script && kind === 'runs') {
        const previous = existing === undefined ? undefined : readAt(kind, record.id, true)
        const driver = previous && scriptStore.protectWrite(record.id)
        try { scriptStore.writeRecord(record, previous) } finally { driver?.release() }
      } else {
        workflowDirectory(root, dirname(file), true)
        durableWrite(file, serialized)
      }
      if (expired) finishAdmission()
      if (kind === 'items') catalogSnapshot = undefined
      return record
    })
  }
  return {
    read(kind, id) { beforeRead(); return readInternal(kind, id) },
    list(kind) { beforeRead(); return records(kind) },
    write, catalog, scripts: { acquire: scriptStore.acquire, inspect: scriptStore.inspect },
  }
}

function renameRunToTrash(path, trash) {
  renameSync(path, trash)
  syncDirectory(dirname(path))
  rmSync(trash, { recursive: true })
  syncDirectory(dirname(path))
}
