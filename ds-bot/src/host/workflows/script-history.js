import { workflowError } from './store.js'

const FIELDS = ['event', 'slot', 'step', 'kind', 'input', 'value', 'error', 'ok', 'waiting', 'request', 'at', 'verified']
const PAGE_BYTES = 512 * 1024

export function scriptHistory(store, id, { cursor = 0, limit = 20 } = {}) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw workflowError('invalid', 'Use a valid workflow history cursor and page size.')
  }
  const entries = store.scripts.inspect(id).entries
  if (cursor > entries.length) throw workflowError('invalid', 'This workflow history cursor is beyond the saved entries.')
  const events = []
  let bytes = 0
  for (let index = cursor; index < entries.length && events.length < limit; index++) {
    const entry = entries[index]
    const view = { sequence: index + 1 }
    for (const field of FIELDS) if (Object.hasOwn(entry, field)) view[field] = entry[field]
    const size = Buffer.byteLength(JSON.stringify(view))
    if (events.length && bytes + size > PAGE_BYTES) break
    events.push(view)
    bytes += size
  }
  const next = cursor + events.length
  return { events, ...(next < entries.length ? { nextCursor: next } : {}) }
}
