import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

async function state({ storage, now = () => 1_000_000_000 } = {}) {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('../src/client/workflows/state.js', import.meta.url))], bundle: true, format: 'cjs', write: false, logLevel: 'silent' })
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, { module, exports: module.exports, localStorage: storage, Date: { now } })
  return module.exports
}

function storage(value) {
  const values = new Map(value ? [['momo-workflow-closes', value]] : [])
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, item) => values.set(key, item), removeItem: key => values.delete(key) }
}

test('workflow save and dismissal state survives subscribers while staying scoped to its source turn', async () => {
  const saved = storage()
  const flow = await state({ storage: saved })
  let notified = 0
  const unsubscribe = flow.subscribe(() => { notified += 1 })
  flow.markSaved('session-a:1')
  assert.equal(flow.isSaved('session-a:1'), true)
  assert.equal(flow.isSaved('session-b:1'), false)
  flow.dismiss('session-a:2')
  assert.equal(flow.isDismissed('session-a:2'), true)
  assert.equal(flow.isDismissed('session-b:2'), false)
  flow.clear('session-a:1')
  assert.equal(flow.isSaved('session-a:1'), false)
  flow.clear('session-a:2')
  assert.equal(flow.isDismissed('session-a:2'), false)
  flow.onChanged()
  assert.ok(notified > 0)
  unsubscribe()
  const before = notified
  flow.onChanged()
  assert.equal(notified, before)
  assert.doesNotMatch(JSON.stringify([...saved.values]), /session-a|session-b/)
})

test('three dismissed offers pause fresh suggestions for seven days and saving resumes them', async () => {
  let now = 1_000_000_000
  const saved = storage()
  const flow = await state({ storage: saved, now: () => now })
  flow.dismiss('session-a:1')
  flow.dismiss('session-a:1')
  flow.dismiss('session-b:1')
  assert.equal(flow.isDismissed('session-c:1'), false)
  flow.dismiss('session-c:1')
  assert.equal(flow.isDismissed('session-d:1'), true)
  now += 7 * 24 * 60 * 60_000
  assert.equal(flow.isDismissed('session-d:1'), false)
  flow.dismiss('session-d:1')
  assert.equal(flow.isDismissed('session-e:1'), true)
  flow.markSaved('session-e:1')
  assert.equal(flow.isDismissed('session-f:1'), false)
  assert.equal(saved.values.size, 0)
})

test('only the offer cooldown persists across client reloads', async () => {
  const saved = storage()
  const before = await state({ storage: saved })
  const details = { undo: { token: 'mock-undo-token' }, selected: 3 }
  before.markSaved('saved:1', details)
  assert.deepEqual(before.savedDetails('saved:1'), details)
  assert.equal(before.savedDetails('other:1'), undefined)
  for (const scope of ['a:1', 'b:2', 'c:3']) before.dismiss(scope)
  const after = await state({ storage: saved })
  assert.equal(after.isSaved('saved:1'), false)
  assert.equal(after.savedDetails('saved:1'), undefined)
  assert.doesNotMatch(JSON.stringify([...saved.values]), /mock-undo-token|saved:1/)
  assert.equal(after.isDismissed('new:1'), true)
  assert.deepEqual(Object.keys(JSON.parse(saved.values.get('momo-workflow-closes'))).sort(), ['count', 'lastClose'])
})

test('malformed and unavailable browser storage do not break offers or their cooldown', async () => {
  for (const value of ['{', 'null', '{"count":"3","lastClose":1000000000}', '{"count":3,"lastClose":-1}', '{"count":3,"lastClose":1000000001}']) {
    const flow = await state({ storage: storage(value) })
    assert.equal(flow.isDismissed('new:1'), false)
    flow.dismiss('a:1')
    assert.equal(flow.isDismissed('b:1'), false)
  }
  const flow = await state({ storage: { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } } })
  for (const scope of ['a:1', 'b:1', 'c:1']) flow.dismiss(scope)
  assert.equal(flow.isDismissed('d:1'), true)
  flow.markSaved('d:1')
  assert.equal(flow.isDismissed('e:1'), false)
})

test('only one capture save may be pending for a source and settlement releases it', async () => {
  const flow = await state()
  const sessions = []
  const unsubscribe = flow.subscribe(event => sessions.push(event.sessionId))
  try {
    assert.equal(flow.beginCaptureSave('source-a', 'session-a'), true)
    assert.equal(flow.isCaptureSaving('source-a'), true)
    assert.equal(flow.isCaptureSaving('source-b'), false)
    assert.equal(flow.beginCaptureSave('source-a', 'session-a'), false)
    flow.endCaptureSave('source-a', 'session-a')
    flow.endCaptureSave('source-a', 'session-a')
    assert.equal(flow.isCaptureSaving('source-a'), false)
    assert.equal(flow.beginCaptureSave('source-a', 'session-a'), true)
    flow.markSaved('source-a')
    flow.endCaptureSave('source-a', 'session-a')
    assert.equal(flow.isCaptureSaving('source-a'), false)
    assert.equal(flow.beginCaptureSave('source-a', 'session-a'), false)
    assert.deepEqual(sessions, Array(4).fill('session-a'))
  } finally { unsubscribe() }
})
