import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEdit } from '../src/host/workflows/core/edit.js'

test('a missing delegate task list names the field so a model can repair its edit', () => {
  const workflow = { version: 1, summary: 'Save report', args: {}, steps: [{ id: 'save', kind: 'file', label: 'Save', path: 'report.txt', content: 'Report' }] }
  const value = applyEdit(workflow, { action: 'add_case', decide: { after: 'save' }, case: 'peer', steps: [{ id: 'peer', kind: 'delegate', label: 'Ask peer' }] })
  assert.match(value.error, /tasks:.*expected array/)
  assert.equal(workflow.steps.length, 1)
})
