import { randomUUID } from 'node:crypto'
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { readFileWithinRoot } from './safe-file.js'

const MAX_BYTES = 4 * 1024 * 1024
const MAX_ENTRIES = 256
const TTL_MS = 24 * 60 * 60_000

function sameRequest(left, right) {
  return JSON.stringify(left.scope) === JSON.stringify(right.scope)
    && JSON.stringify(left.refs) === JSON.stringify(right.refs)
}

export function pendingLibraryReferences(path) {
  let entries
  let writes = Promise.resolve()
  const keyOf = (sessionId, requestId) => JSON.stringify([sessionId, requestId])
  const live = entry => Number.isFinite(entry?.expires) && entry.expires >= Date.now()

  function load() {
    return entries ??= (async () => {
      if (!path) return new Map()
      try {
        const root = await realpath(dirname(path))
        const bytes = await readFileWithinRoot(root, join(root, basename(path)), MAX_BYTES)
        const data = JSON.parse(bytes.toString())
        return new Map(data.entries.filter(row => {
          if (!Array.isArray(row) || row.length !== 2) return false
          const [key, entry] = row
          return typeof key === 'string' && live(entry) && Array.isArray(entry.refs) && Array.isArray(entry.text)
            && (entry.version === 2 ? Array.isArray(entry.images) : Array.isArray(entry.labels))
        }).slice(-MAX_ENTRIES))
      } catch {
        return new Map()
      }
    })()
  }

  async function write(next) {
    if (!path) return
    const bytes = Buffer.from(JSON.stringify({ entries: [...next] }))
    if (bytes.length > MAX_BYTES) throw new Error('Too many shared references are waiting. Try again.')
    const dir = dirname(path)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const temp = join(dir, '.library-pending-' + randomUUID() + '.tmp')
    try {
      const file = await open(temp, 'wx', 0o600)
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally { await file.close() }
      await rename(temp, path)
    } finally { await unlink(temp).catch(() => {}) }
  }

  return {
    async get(sessionId, requestId) {
      const row = (await load()).get(keyOf(sessionId, requestId))
      return live(row) ? row : undefined
    },
    put(sessionId, requestId, row) {
      const task = writes.then(async () => {
        const current = await load()
        const key = keyOf(sessionId, requestId)
        const previous = current.get(key)
        if (live(previous) && !sameRequest(previous, row)) throw new Error('This request already uses different shared references.')
        const next = new Map([...current].filter(([, entry]) => live(entry)))
        for (const [id, entry] of next) {
          if (next.size < MAX_ENTRIES) break
          if (entry.used && id !== key) next.delete(id)
        }
        if (!next.has(key) && next.size >= MAX_ENTRIES) throw new Error('Too many shared references are waiting. Try again.')
        next.set(key, { ...row, expires: Date.now() + TTL_MS })
        await write(next)
        entries = Promise.resolve(next)
      })
      writes = task.catch(() => {})
      return task
    },
    async markUsed(sessionId, requestId) {
      const entry = (await load()).get(keyOf(sessionId, requestId))
      if (entry) entry.used = true
    },
    settle: () => writes,
  }
}
