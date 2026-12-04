import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { WORKFLOW_MAX_BYTES } from '../../shared/workflows/format.js'
import { writeFileAtomic } from './core/atomic.js'

const LIMITS = { items: 128, runs: 96 }
const MAX_BYTES = { items: WORKFLOW_MAX_BYTES + 16_384, runs: 1024 * 1024 }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TERMINAL = new Set(['done', 'cancelled', 'failed'])

export const workflowError = (code, message) => Object.assign(new Error(message), { code: `bot/${code}` })

export function createWorkflowStore(home, writable) {
  const root = join(home, 'workflows')
  const directory = kind => join(root, kind)
  let catalogSnapshot
  function path(kind, id) {
    if (typeof id !== 'string' || !UUID.test(id)) throw workflowError('invalid', 'Invalid workflow identifier.')
    return join(directory(kind), `${id}.json`)
  }

  function read(kind, id) {
    const file = path(kind, id)
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > MAX_BYTES[kind]) throw new Error('Invalid workflow record on disk')
      const record = JSON.parse(readFileSync(file, 'utf8'))
      if (record?.id !== id || record.version !== 1 || !Number.isFinite(record.updatedAt)) throw new Error('Invalid workflow record on disk')
      return record
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw workflowError('refused', 'A workflow record could not be read.')
    }
  }

  function ids(kind) {
    try {
      return readdirSync(directory(kind)).filter(name => name.endsWith('.json') && UUID.test(name.slice(0, -5))).map(name => name.slice(0, -5))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw workflowError('refused', 'The workflow library could not be read.')
    }
  }

  function list(kind) {
    return ids(kind).map(id => read(kind, id)).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function catalogStamp() {
    const names = ids('items').sort()
    const stamps = names.map(id => {
      const stat = lstatSync(path('items', id), { bigint: true })
      if (!stat.isFile() || stat.size > BigInt(MAX_BYTES.items)) throw workflowError('refused', 'A workflow record could not be read.')
      return [id, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':')
    })
    return { names, key: stamps.join('|') }
  }

  function catalog() {
    try {
      const before = catalogStamp()
      if (catalogSnapshot?.key === before.key) return catalogSnapshot.rows
      catalogSnapshot = undefined
      const rows = before.names.map(id => {
        const item = read('items', id)
        if (!item || typeof item.title !== 'string' || typeof item.workflow?.summary !== 'string'
          || typeof item.source?.ownerKey !== 'string' || !['active', 'deleted'].includes(item.status)
          || (item.source.private !== undefined && typeof item.source.private !== 'boolean')
          || (item.source.botId !== undefined && typeof item.source.botId !== 'string')
          || (item.shared !== undefined && typeof item.shared !== 'boolean')) throw workflowError('refused', 'A workflow record could not be read.')
        return Object.freeze({
          id: item.id, title: item.title, summary: item.workflow.summary, status: item.status, updatedAt: item.updatedAt,
          shared: item.shared === true, source: Object.freeze({ ownerKey: item.source.ownerKey, private: item.source.private === true, botId: item.source.botId }),
        })
      }).sort((a, b) => b.updatedAt - a.updatedAt)
      // An external editor may replace a file while the snapshot is being read.
      if (catalogStamp().key !== before.key) throw workflowError('refused', 'The workflow library changed while it was being read. Try again.')
      catalogSnapshot = { key: before.key, rows: Object.freeze(rows) }
      return catalogSnapshot.rows
    } catch (error) {
      catalogSnapshot = undefined
      if (error?.code?.startsWith?.('bot/')) throw error
      throw workflowError('refused', 'A workflow record could not be read.')
    }
  }

  function write(kind, record, { create = false } = {}) {
    const readOnly = writable()
    if (readOnly !== undefined) throw workflowError('read-only', typeof readOnly === 'string' ? readOnly : 'The workflow library is read-only.')
    const file = path(kind, record.id)
    const serialized = `${JSON.stringify(record)}\n`
    if (Buffer.byteLength(serialized) > MAX_BYTES[kind]) throw workflowError('invalid', 'This workflow record is too large to save.')
    if (create && ids(kind).length >= LIMITS[kind]) {
      const expired = kind === 'runs' && list(kind).reverse().find(run => TERMINAL.has(run.status))
      if (!expired) throw workflowError('refused', kind === 'runs' ? 'Finish or cancel a paused workflow run to make room.' : 'The workflow library is full.')
      unlinkSync(path(kind, expired.id))
    }
    mkdirSync(directory(kind), { recursive: true, mode: 0o700 })
    writeFileAtomic(file, serialized, { mode: 0o600 })
    if (kind === 'items') catalogSnapshot = undefined
    return record
  }

  return { list, read, write, catalog }
}
