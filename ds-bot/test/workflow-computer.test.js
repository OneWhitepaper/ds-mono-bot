import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computerActionProblem, computerActionSchema, workflowSchema, workflowStepSchema } from '../src/shared/workflows/format.js'
import { draftCapturedWorkflow } from '../src/host/workflows/capture.js'
import { resumeRun, runFrom, startRun } from '../src/host/workflows/core/runner.js'

const action = { tool: 'click', app: { bundleId: 'org.momo.WorkflowFixture', name: 'Workflow Fixture' }, window: { title: 'Workflow Fixture' }, element: { role: 'AXButton', label: 'Preview', path: [] } }
const step = { id: 's1', kind: 'computer', label: 'Preview', on: 'yourComputer', provider: 'cua', computerId: 'a'.repeat(64), actions: [action] }

test('computer workflows have structured action validation', () => {
  const schema = workflowSchema.safeParse({ version: 1, summary: 'Preview', args: {}, steps: [step] })
  assert.equal(schema.success, true)
  assert.equal(workflowSchema.safeParse({ version: 1, summary: 'Invalid', args: {}, steps: [{ ...step, actions: [{ ...action, element: undefined }] }] }).success, false)
})

const keyAction = { ...action, tool: 'press_key', key: 'ArrowDown', element: { role: 'AXTextField', label: 'Message', path: [] } }

test('CUA click and key workflows retain an explicit system input choice without adding a default', () => {
  for (const candidate of [action, { ...action, operation: 'click' }, keyAction]) {
    const withoutChoice = computerActionSchema.parse(candidate)
    assert.equal(Object.hasOwn(withoutChoice, 'useSystemInput'), false)
    for (const useSystemInput of [true, false]) {
      const recorded = { ...candidate, useSystemInput }
      const parsed = workflowSchema.parse({ version: 1, summary: 'Explicit input', args: {}, steps: [{ ...step, actions: [recorded] }] })
      assert.deepEqual(parsed.steps[0].actions[0], recorded)
      assert.deepEqual(workflowStepSchema.parse(parsed.steps[0]).actions[0], recorded)
      assert.equal(computerActionProblem(recorded, 'yourComputer', 'cua'), null)
    }
  }
})

test('system input is rejected for invoke, text, and every other computer action', () => {
  const misplaced = [
    { ...action, operation: 'invoke' },
    { ...keyAction, operation: 'invoke' },
    { ...keyAction, operation: 'click' },
    ...['double_click', 'right_click', 'type_text', 'set_value', 'hotkey', 'scroll', 'drag', 'invoke_menu', 'launch_app', 'bring_to_front'].map(tool => ({ ...action, tool })),
  ]
  for (const candidate of misplaced) for (const useSystemInput of [true, false]) {
    const recorded = { ...candidate, useSystemInput }
    assert.equal(computerActionSchema.safeParse(recorded).success, false, `${candidate.tool}/${candidate.operation ?? 'default'} must reject ${useSystemInput}`)
    assert.match(computerActionProblem(recorded, 'yourComputer', 'cua'), /useSystemInput/)
  }
})

test('system input requires a boolean and does not weaken strict action fields', () => {
  for (const useSystemInput of [0, 1, 'true', 'false', null, {}, []]) {
    const recorded = { ...action, useSystemInput }
    assert.equal(computerActionSchema.safeParse(recorded).success, false)
    assert.match(computerActionProblem(recorded, 'yourComputer', 'cua'), /useSystemInput/)
  }
  assert.equal(computerActionSchema.safeParse({ ...action, systemInput: true }).success, false)
  assert.equal(computerActionSchema.safeParse({ ...action, useSystemInput: true, extra: true }).success, false)
})

test('individual computer steps and full workflows reject system input for a different provider or computer', () => {
  for (const target of [
    { provider: 'cua-driver', on: 'yourComputer' },
    { provider: 'cua', on: 'localVm' },
    { provider: 'cua', on: 'cloud' },
  ]) for (const useSystemInput of [true, false]) {
    const recorded = { ...action, useSystemInput }
    const candidate = { ...step, ...target, actions: [recorded] }
    assert.equal(workflowStepSchema.safeParse(candidate).success, false)
    assert.equal(workflowSchema.safeParse({ version: 1, summary: 'Wrong target', args: {}, steps: [candidate] }).success, false)
    assert.match(computerActionProblem(recorded, target.on, target.provider), /useSystemInput/)
  }
  assert.match(computerActionProblem({ ...action, useSystemInput: true }, 'yourComputer'), /useSystemInput/)
})

test('runner dispatches a structured computer step and retains partial progress on failure', async () => {
  const saved = []
  let calls = 0
  const workflow = { version: 1, summary: 'Preview', args: {}, steps: [step] }
  const result = await startRun({ name: 'Preview', botId: 'b', threadId: 't', sha256: 'x', workflow }, {
    exec: { computer: async input => { calls++; assert.deepEqual(input.actions, [action]); return { ok: false, done: 1, error: 'The target window changed.' } } },
    events: { started() {}, ended() {} }, save: value => saved.push(structuredClone(value)),
  })
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.equal(saved.at(-1).results.s1.detail.actionsDone, 1)
})

test('unrecorded computer calls explain why they need a person without retaining input', () => {
  const { workflow, draft } = draftCapturedWorkflow({}, { sessionId: 's', cwd: '/project' }, { messages: [
    { id: 'ask', role: 'user', kind: 'text', text: 'Preview the form' },
    { id: 'row', role: 'bot', kind: 'activity', tool: { name: 'cua', nativeName: 'cua', itemId: 'call', ok: true, input: JSON.stringify({ method: 'typeText', params: { appHandle: 'old', text: 'unexplained-input' } }) } },
  ] })
  assert.equal(workflow.steps[0].kind, 'ai')
  assert.match(draft.steps[0].manualReason, /recorded|recording/i)
  assert.equal(JSON.stringify(workflow).includes('unexplained-input'), false)
})

test('retry resumes after completed computer actions without dispatching them twice', async () => {
  const actions = [action, { ...action, element: { ...action.element, label: 'Next preview' } }]
  const workflow = { version: 1, summary: 'Preview', args: {}, steps: [{ ...step, actions }] }
  const sent = []
  const result = await resumeRun({ id: 'r', name: 'Preview', workflow, args: {}, results: { s1: { state: 'failed', detail: { actionsDone: 1, actionsTotal: 2 } } }, waiting: { step: 's1', type: 'failed' }, from: 0 }, '', { exec: { computer: async input => { sent.push(...input.actions); return { ok: true, output: { actions: input.actions.length } } } }, events: { started() {}, ended() {} }, save() {} })
  assert.equal(result.ok, true)
  assert.deepEqual(sent, [actions[1]])
  assert.deepEqual(result.output, { actions: 2 })
})

for (const failure of ['timeout', 'exception']) test(`computer ${failure} keeps the latest completed action checkpoint`, async () => {
  const results = {}
  const actions = [action, { ...action, element: { ...action.element, label: 'Next preview' } }]
  const workflow = { version: 1, summary: 'Preview', args: {}, steps: [{ ...step, actions, timeoutMs: 10 }] }
  const saved = []
  const outcome = await runFrom({ id: 'r', name: 'Preview', workflow, args: {}, results, from: 0 }, {
    exec: { computer: async () => {
      results.s1 = { state: 'handed', detail: { actionsDone: 1, actionsTotal: 2 } }
      if (failure === 'exception') throw new Error('Provider stopped after the first action')
      return new Promise(() => {})
    } },
    events: { started() {}, ended() {} }, save: value => saved.push(structuredClone(value)),
  })
  assert.equal(outcome.ok, false)
  assert.equal(saved.at(-1).results.s1.detail?.actionsDone, 1)
  const sent = []
  await resumeRun(saved.at(-1), '', { exec: { computer: async input => { sent.push(...input.actions); return { ok: true, output: { actions: input.actions.length } } } }, events: { started() {}, ended() {} }, save() {} })
  assert.deepEqual(sent, [actions[1]])
})

test('a failed result check does not repeat already completed computer actions', async () => {
  const workflow = { version: 1, summary: 'Preview', args: {}, steps: [{ ...step, check: true }] }
  const saved = []
  const sent = []
  const deps = { exec: { computer: async input => { sent.push(...input.actions); return { ok: true, output: { actions: input.actions.length } } } }, events: { started() {}, ended() {} }, save: value => saved.push(structuredClone(value)) }
  assert.equal((await runFrom({ id: 'r', name: 'Preview', workflow, args: {}, results: {}, from: 0 }, deps)).status, 'needs_input')
  assert.equal((await resumeRun(saved.at(-1), 'fail: Verify the preview', deps)).ok, false)
  await resumeRun(saved.at(-1), '', deps)
  assert.deepEqual(sent, [action])
})
