import assert from 'node:assert/strict'
import { it } from 'node:test'
import { startRun, resumeRun, valueAt } from '../src/host/workflows/core/runner.js'

it('resolves only own output properties, including array entries', () => {
  const data = Object.create({ hidden: 'prototype' })
  data.visible = { rows: ['kept'] }
  assert.equal(valueAt(data, 'hidden'), undefined)
  assert.equal(valueAt(data, 'constructor'), undefined)
  assert.equal(valueAt(data, 'visible.rows.0'), 'kept')
  assert.equal(valueAt(data, 'visible.rows.map'), undefined)
})

it('checkpoints before every initial and rework delegation batch', async () => {
  const calls = []
  let paused
  const deps = {
    exec: {
      teammates: async () => [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
      delegate: async input => {
        assert.equal(calls.at(-1), 'checkpoint')
        calls.push(input.rework ? 'rework' : 'send')
        return { ok: true, receipts: input.botIds.map(botId => ({ botId, name: botId, requestId: `${botId}-${calls.length}` })) }
      },
      assignment: async () => ({ status: 'completed', result: 'Needs more detail' }),
    },
    events: { started() { calls.push('checkpoint') }, ended() {} },
    save(state) { paused = structuredClone(state) },
  }
  const workflow = { version: 1, summary: 'Ask two teammates', args: {}, steps: [{
    id: 's1', kind: 'delegate', label: 'Ask',
    tasks: [{ bot: { id: 'one', name: 'One' }, message: 'First part' }, { bot: { id: 'two', name: 'Two' }, message: 'Second part' }],
    review: { rounds: 1 },
  }] }
  const first = await startRun({ name: 'ask', botId: 'lead', threadId: 'thread', sha256: 'revision', workflow }, deps)
  assert.equal(first.status, 'needs_input')
  assert.deepEqual(calls, ['checkpoint', 'send', 'checkpoint', 'send'])
  const review = await resumeRun(paused, 'back', deps)
  assert.equal(review.requiresInput.type, 'review')
  const rework = await resumeRun(paused, '{"redo":{"one":"Add details"}}', deps)
  assert.equal(rework.requiresInput.type, 'teammates')
  assert.deepEqual(calls.slice(-2), ['checkpoint', 'rework'])
})

it('identifies successive review rounds even when they repeat the same feedback', async () => {
  const sent = []
  let paused
  const deps = {
    exec: {
      teammates: async () => [{ id: 'one', name: 'One' }],
      delegate: async input => {
        sent.push(input)
        return { ok: true, receipts: [{ botId: 'one', name: 'One', requestId: `receipt-${sent.length}` }] }
      },
      assignment: async () => ({ status: 'completed', result: 'Needs more detail' }),
    },
    events: { started() {}, ended() {} },
    save(state) { paused = structuredClone(state) },
  }
  const workflow = { version: 1, summary: 'Review work twice', args: {}, steps: [{
    id: 's1', kind: 'delegate', label: 'Ask',
    tasks: [{ bot: { id: 'one', name: 'One' }, message: 'Check the report' }],
    review: { rounds: 2 },
  }] }
  await startRun({ name: 'ask', botId: 'lead', threadId: 'thread', sha256: 'revision', workflow }, deps)
  for (let round = 0; round < 2; round += 1) {
    assert.equal((await resumeRun(paused, 'back', deps)).requiresInput.type, 'review')
    assert.equal((await resumeRun(paused, '{"redo":{"one":"Add details"}}', deps)).requiresInput.type, 'teammates')
  }
  assert.deepEqual(sent.map(input => input.round), [1, 2, 3])
  assert.equal(sent[1].message, sent[2].message)
  assert.equal(sent[1].rework, true)
  assert.equal(sent[2].rework, true)
})

it('retries an interrupted rework with its persisted round and original feedback', async () => {
  const sent = []
  let paused
  let crash = true
  const deps = {
    exec: {
      teammates: async () => [{ id: 'one', name: 'One' }],
      delegate: async input => {
        sent.push({ round: input.round, message: input.message, rework: input.rework })
        if (input.rework && crash) {
          crash = false
          throw new Error('Simulated process interruption after the handoff')
        }
        return { ok: true, receipts: [{ botId: 'one', name: 'One', requestId: `receipt-${input.round}` }] }
      },
      assignment: async () => ({ status: 'completed', result: 'Needs details' }),
    },
    events: { started() {}, ended() {} },
    save(state) { paused = structuredClone(state) },
  }
  const workflow = { version: 1, summary: 'Review the report', args: {}, steps: [{
    id: 's1', kind: 'delegate', label: 'Ask',
    tasks: [{ bot: { id: 'one', name: 'One' }, message: 'Check the report' }],
    review: { rounds: 1 },
  }] }
  await startRun({ name: 'ask', botId: 'lead', threadId: 'thread', sha256: 'revision', workflow }, deps)
  await resumeRun(paused, 'back', deps)
  await assert.rejects(resumeRun(paused, '{"redo":{"one":"Add details"}}', deps), /Simulated process interruption/)
  const recovered = structuredClone(paused)
  assert.equal(recovered.delegation.round, 2)
  assert.deepEqual(recovered.delegation.pendingSend.fixes, { One: 'Add details' })
  assert.deepEqual(recovered.waiting, { step: 's1', type: 'failed' })
  assert.equal((await resumeRun(recovered, 'Verified the handoff; retry', deps)).requiresInput.type, 'teammates')
  assert.deepEqual(sent.map(input => input.round), [1, 2, 2])
  assert.deepEqual(sent[1], sent[2])
  assert.deepEqual(paused.delegation.requests.map(receipt => receipt.requestId), ['receipt-2'])
})
