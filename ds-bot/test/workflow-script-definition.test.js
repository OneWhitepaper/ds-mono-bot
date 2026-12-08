import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isScriptWorkflow, SCRIPT_RUNTIME, workflowDefinitionSchema } from '../src/shared/workflows/script-definition.js'

const script = { version: 1, kind: 'script', summary: 'Report', args: { lines: { default: ['one'] } }, source: 'return args.lines', runtime: SCRIPT_RUNTIME }

test('script and legacy step definitions validate without changing the saved source', () => {
  const saved = workflowDefinitionSchema.parse(script)
  assert.deepEqual(saved, script)
  assert.equal(isScriptWorkflow(saved), true)
  const steps = { version: 1, summary: 'Write', args: {}, steps: [{ kind: 'file', id: 'a', label: 'Write', path: 'report', content: 'one' }] }
  assert.deepEqual(workflowDefinitionSchema.parse(steps), steps)
  assert.equal(isScriptWorkflow(steps), false)
})

test('script source is bounded in UTF-8 bytes and only the supported runtime and JSON inputs are accepted', () => {
  for (const overrides of [
    { source: '雪'.repeat(11000) }, { runtime: { ...SCRIPT_RUNTIME, version: 'unknown' } }, { args: { Bad: {} } },
    { args: { value: { default: Infinity } } }, { args: { constructor: {} } }, { steps: [] }, { source: '  ' },
  ]) assert.equal(workflowDefinitionSchema.safeParse({ ...script, ...overrides }).success, false)
})
