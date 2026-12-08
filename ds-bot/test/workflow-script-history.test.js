import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scriptHistory } from '../src/host/workflows/script-history.js'

test('history pages preserve complete results with stable committed sequence numbers', () => {
  const entries = Array.from({ length: 300 }, (_, index) => ({ event: 'result', slot: `write#${index}`, value: 'x'.repeat(12000), ok: true }))
  const store = { scripts: { inspect: () => ({ entries }) } }
  const first = scriptHistory(store, 'run', { limit: 2 })
  assert.deepEqual(first.events.map(entry => entry.sequence), [1, 2])
  assert.equal(first.events[0].value.length, 12000)
  assert.equal(first.nextCursor, 2)
  const last = scriptHistory(store, 'run', { cursor: 299 })
  assert.equal(last.events[0].sequence, 300)
  assert.equal(last.nextCursor, undefined)
  assert.deepEqual(scriptHistory(store, 'run', { cursor: 300 }), { events: [] })
  assert.throws(() => scriptHistory(store, 'run', { cursor: -1 }), /cursor/)
  assert.throws(() => scriptHistory(store, 'run', { cursor: 301 }), /cursor/)
  assert.throws(() => scriptHistory(store, 'run', { limit: 51 }), /page size/)
})

test('history bounds transport pages without truncating a large individual event', () => {
  const value = 'x'.repeat(192 * 1024)
  const entries = Array.from({ length: 4 }, () => ({ event: 'waiting', request: { prompt: value }, internal: 'hidden' }))
  const store = { scripts: { inspect: () => ({ entries }) } }
  const page = scriptHistory(store, 'run')
  assert.equal(page.events.length, 2)
  assert.equal(page.events[0].request.prompt, value)
  assert.equal(page.events[0].internal, undefined)
  assert.equal(page.nextCursor, 2)
})
