// Adapted from OpenMausBot server/skill-burger/nested-cases.test.ts at e76e23ddec18e3483428c31adebf4b3a5a2b61c3.
// Copyright 2026 Milind Soni and OpenMausBot contributors. Apache-2.0; see NOTICE.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEdit } from '../src/host/workflows/core/edit.js'
import { resumeRun, startRun } from '../src/host/workflows/core/runner.js'
import { onCase, workflowSchema } from '../src/shared/workflows/format.js'

function fixture(sales) {
  return workflowSchema.parse({ version: 1, summary: 'Route a request', args: {}, steps: [
    { id: 'start', kind: 'file', label: 'Start', path: 'start.txt', content: 'started' },
    { id: 'outer', kind: 'decide', label: 'Routing', cases: sales ? ['support', 'sales'] : ['support'], prompt: 'Support or sales?' },
    { id: 'kind', kind: 'decide', label: 'Request kind', cases: ['bug', 'question'], prompt: 'Bug or question?', when: onCase('outer', 'support') },
    { id: 'severity', kind: 'decide', label: 'Severity', cases: ['urgent', 'normal'], prompt: 'Urgent or normal?', when: onCase('kind', 'bug') },
    { id: 'urgent', kind: 'file', label: 'Write urgent', path: 'urgent.txt', content: 'urgent', when: onCase('severity', 'urgent') },
    { id: 'question', kind: 'file', label: 'Write question', path: 'question.txt', content: 'question', when: onCase('kind', 'question') },
    ...(sales ? [{ id: 'sales', kind: 'file', label: 'Write sales', path: 'sales.txt', content: 'sales', when: onCase('outer', 'sales') }] : []),
    { id: 'shared', kind: 'file', label: 'Keep the shared result', path: 'shared.txt', content: { $step: 'start' } },
    { id: 'quiet', kind: 'file', label: 'Only for another result', path: 'quiet.txt', content: 'must not run', when: { $step: 'start', op: 'eq', value: 'another result' } },
    { id: 'finish', kind: 'file', label: 'Finish', path: 'finish.txt', content: 'finished' },
  ] })
}

for (const { name, decide, remove, answers, expected, kept } of [
  { name: 'an outer case', decide: 'outer', remove: 'support', answers: ['sales'], expected: 'sales', kept: ['start', 'outer', 'sales', 'shared', 'quiet', 'finish'] },
  { name: 'an inner case', decide: 'kind', remove: 'bug', answers: ['support', 'question'], expected: 'question', kept: ['start', 'outer', 'kind', 'question', 'sales', 'shared', 'quiet', 'finish'] },
  { name: 'the final outer case', decide: 'outer', remove: 'support', answers: [], expected: undefined, kept: ['start', 'shared', 'quiet', 'finish'] },
  { name: 'a leaf case', decide: 'severity', remove: 'urgent', answers: ['support', 'question'], expected: 'question', kept: ['start', 'outer', 'kind', 'severity', 'question', 'sales', 'shared', 'quiet', 'finish'] },
]) {
  test(`removing ${name} removes its nested descendants and preserves the remaining run`, async () => {
    const workflow = fixture(name !== 'the final outer case')
    const before = structuredClone(workflow)
    const changed = applyEdit(workflow, { action: 'remove_case', decide, case: remove })
    assert.equal(changed.error, undefined)
    assert.deepEqual(changed.steps.map(step => step.id), kept)
    assert.equal(workflowSchema.safeParse(changed).success, true)
    assert.deepEqual(changed.steps.filter(step => ['start', 'shared', 'quiet', 'finish'].includes(step.id)), before.steps.filter(step => ['start', 'shared', 'quiet', 'finish'].includes(step.id)))
    assert.deepEqual(workflow, before)

    const files = new Map()
    let state
    const deps = {
      exec: { file: async ({ path, content }) => { files.set(path, content); return { ok: true, output: path } } },
      events: { started() {}, ended() {} },
      save: next => { state = structuredClone(next) },
    }
    let result = await startRun({ name: 'route-request', botId: 'lead', threadId: 'requests', sha256: 'fixture', workflow: changed }, deps)
    for (const answer of answers) {
      assert.equal(result.requiresInput.type, 'decide')
      result = await resumeRun(state, answer, deps)
    }
    assert.equal(result.status, 'ok')
    assert.equal(files.get('finish.txt'), 'finished')
    assert.equal(files.get('shared.txt'), 'start.txt')
    assert.equal(files.has('quiet.txt'), false)
    assert.equal(files.has('urgent.txt'), false)
    assert.equal(files.has('sales.txt'), expected === 'sales')
    assert.equal(files.has('question.txt'), expected === 'question')
  })
}
