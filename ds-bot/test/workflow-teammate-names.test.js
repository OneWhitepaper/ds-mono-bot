import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resumeRun, startRun } from '../src/host/workflows/core/runner.js'
import { readReassignment, sendRound } from '../src/host/workflows/core/delegate-step.js'

for (const name of ['constructor', 'toString']) {
  for (const reassign of [false, true]) {
    test(`delegation preserves the ${name} part through ${reassign ? 'reassignment and ' : ''}review`, async () => {
      let saved
      const sent = []
      const written = []
      const workflow = {
        version: 1, summary: 'Review the report', args: {}, steps: [
          { id: 's1', kind: 'delegate', label: 'Review', tasks: [{ bot: { id: reassign ? 'old' : 'helper', name }, message: 'Review the current report' }], review: { rounds: 1 } },
          { id: 's2', kind: 'file', label: 'Save review', path: 'review.txt', content: { $step: 's1', path: 'text' } },
        ],
      }
      const deps = {
        exec: {
          teammates: async () => [{ id: 'helper', name: reassign ? 'Helper' : name }],
          delegate: async input => {
            sent.push(input)
            assert.deepEqual(input.botIds, ['helper'])
            return { ok: true, receipts: [{ botId: 'helper', name: reassign ? 'Helper' : name, requestId: `request-${sent.length}` }] }
          },
          assignment: async () => ({ status: 'completed', result: sent.length === 1 ? 'Initial review' : 'Current corrected review' }),
          file: async input => { written.push(input); return { ok: true, output: input.path } },
        },
        save: state => { saved = structuredClone(state) },
        events: { started() {}, ended() {} },
      }
      let result = await startRun({ name: 'review', botId: 'lead', threadId: 'source', sha256: 'revision', workflow }, deps)
      if (reassign) {
        assert.equal(result.requiresInput.type, 'missing_bot')
        result = await resumeRun(saved, 'Helper', deps)
      }
      assert.equal(result.requiresInput.type, 'teammates')
      assert.equal((await resumeRun(saved, 'back', deps)).requiresInput.type, 'review')
      result = await resumeRun(saved, JSON.stringify({ redo: { [name]: 'Correct the review' } }), deps)
      assert.equal(result.requiresInput.type, 'teammates')
      assert.equal(sent[1].rework, true)
      assert.match(sent[1].message, /^Correct the review/)
      assert.equal((await resumeRun(saved, 'back', deps)).status, 'ok')
      assert.equal(written.length, 1)
      assert.match(written[0].content, /Current corrected review/)
      assert.equal(sent.length, 2)
    })
  }
  test(`review sends no work for an inherited ${name} correction`, async () => {
    const sent = []
    await sendRound({ tasks: [{ bot: { name }, message: 'Review the report' }] }, {
      who: { [name]: { id: 'helper', name: 'Helper' } }, round: 2,
    }, () => undefined, { delegate: async input => { sent.push(input); return { ok: true } } }, undefined, {})
    assert.deepEqual(sent, [])
  })
}

test('reassignment keeps unanswered inherited and ordinary part names missing', () => {
  const missing = ['constructor', 'toString', 'Analyst'].map(name => ({ bot: { name } }))
  const result = readReassignment('Other=Helper', missing, [{ id: 'helper', name: 'Helper' }])
  assert.match(result.error, /constructor/)
  assert.match(result.error, /toString/)
  assert.match(result.error, /Analyst/)
})
