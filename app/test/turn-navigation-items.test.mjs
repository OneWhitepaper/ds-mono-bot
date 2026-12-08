import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeTurnRailItems } from '../ui/src/turn-navigation-items.js'

test('the turn rail joins native outlines to mounted rows and includes a just-started turn', () => {
  const mounted = { id: 'second-prompt' }
  const current = { id: 'third-prompt' }
  const items = mergeTurnRailItems([
    { turn: 4, seq: 20, prompt: 'Second prompt', response: 'Second answer' },
    { turn: 1, seq: 0, prompt: 'First prompt', response: 'First answer' },
  ], [
    { turn: 4, row: mounted },
    { turn: 5, seq: 41, row: current },
  ], true)
  assert.deepEqual(items, [
    { turn: 1, seq: 0, prompt: 'First prompt', response: 'First answer', anchor: { kind: 'unloaded' } },
    { turn: 4, seq: 20, prompt: 'Second prompt', response: 'Second answer', anchor: { kind: 'loaded', row: mounted } },
    { turn: 5, seq: 41, prompt: '', response: '', anchor: { kind: 'loaded', row: current } },
  ])
  assert.equal(items[1].anchor.row, mounted)
})

test('an already fetched turn can force mount without a page, but an unreachable outline-only turn is omitted', () => {
  const items = mergeTurnRailItems([
    { turn: 1, seq: 0, prompt: 'Unavailable', response: '' },
    { turn: 2, seq: 5, prompt: 'Fetched', response: '' },
  ], [
    { turn: 2, seq: 5 },
    { turn: 3, seq: 12 },
  ], false)
  assert.deepEqual(items, [
    { turn: 2, seq: 5, prompt: 'Fetched', response: '', anchor: { kind: 'unloaded' } },
    { turn: 3, seq: 12, prompt: '', response: '', anchor: { kind: 'unloaded' } },
  ])
})

test('bad wire IDs are rejected, while missing and unsafe preview text cannot prevent a jump', () => {
  const fakeCredential = 'sk-' + 'ab12'.repeat(6)
  const [unknownPreview, redactedPreview] = mergeTurnRailItems([
    { turn: -1, seq: 0, prompt: 'Impossible', response: '' },
    { turn: 1, seq: -0, prompt: 'Impossible', response: '' },
    { turn: 2, seq: 1.5, prompt: 'Impossible', response: '' },
    { turn: 3, seq: 4, prompt: 123, response: null },
    { turn: 4, seq: 6, prompt: fakeCredential, response: 'x'.repeat(121) },
    null,
  ], [], true)
  assert.deepEqual(unknownPreview, { turn: 3, seq: 4, prompt: '', response: '', anchor: { kind: 'unloaded' } })
  assert.deepEqual(redactedPreview, {
    turn: 4, seq: 6, prompt: 'sk-[hidden]', response: `${'x'.repeat(119)}…`, anchor: { kind: 'unloaded' },
  })
  assert.equal(mergeTurnRailItems(undefined, [], false), mergeTurnRailItems('bad', [], true))
})
