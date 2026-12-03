// Behavioral assertions adapted from OpenMausBot server/skill-burger/{skipped-delegation,delegation-output,browser-actions}.test.ts
// at e76e23ddec18e3483428c31adebf4b3a5a2b61c3. Apache-2.0; see NOTICE.
// Copyright 2026 Milind Soni and OpenMausBot contributors.
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { resumeRun, startRun } from '../src/host/workflows/core/runner.js'
import { draftWorkflow } from '../src/shared/workflows/draft.js'
import { workflowSchema } from '../src/shared/workflows/format.js'
import { burgerLayers } from '../src/shared/workflows/layers.js'

function delegationHarness(parts, roster, { review = false, refuse = false } = {}) {
  let paused
  const sent = []
  const checked = []
  const written = []
  const ended = []
  const deps = {
    exec: {
      teammates: async () => roster,
      delegate: async input => {
        sent.push(input)
        if (refuse) return { ok: false, error: 'The hand-off was refused' }
        return { ok: true, receipts: input.botIds.map(botId => ({ botId, name: roster.find(bot => bot.id === botId).name, requestId: `request-${sent.length}-${botId}` })) }
      },
      assignment: async id => {
        checked.push(id)
        return { status: 'completed', result: id.includes('request-2-') ? 'Corrected inspection' : 'Current inspection' }
      },
      file: async ({ path, content }) => {
        written.push({ path, content })
        return { ok: true, output: path }
      },
    },
    events: { started() {}, ended: (_run, _name, step, result) => ended.push({ id: step.id, state: result.state }) },
    save: state => { paused = structuredClone(state) },
  }
  const workflow = workflowSchema.parse({ version: 1, summary: 'Prepare and inspect the report', args: {}, steps: [
    { id: 's1', kind: 'file', label: 'Prepare', path: 'prepared.txt', content: 'prepared' },
    { id: 's2', kind: 'delegate', label: 'Inspect', tasks: parts.map(name => ({ bot: { id: name.toLowerCase(), name, role: 'Inspector' }, message: `Inspect ${name}'s part` })), ...(review ? { review: { rounds: 1 } } : {}) },
    { id: 's3', kind: 'file', label: 'Finish', path: 'finished.txt', content: { $step: 's1' } },
  ] })
  return {
    workflow, sent, checked, written, ended,
    start: () => startRun({ name: 'inspection', botId: 'lead', threadId: 'thread', sha256: 'revision', workflow }, deps),
    resume: response => resumeRun(paused, response, deps),
  }
}

for (const parts of [['Kiwi'], ['Kiwi', 'Rio']]) {
  it(`continues without sending when all ${parts.length} missing saved parts are skipped`, async () => {
    const h = delegationHarness(parts, [])
    assert.equal((await h.start()).requiresInput.type, 'missing_bot')
    const done = await h.resume(parts.length === 1 ? 'skip' : 'Kiwi=skip, Rio=skip')
    assert.equal(done.status, 'ok')
    assert.deepEqual(done.steps.map(({ id, state }) => ({ id, state })), [
      { id: 's1', state: 'done' }, { id: 's2', state: 'skipped' }, { id: 's3', state: 'done' },
    ])
    assert.deepEqual(h.sent, [])
    assert.deepEqual(h.checked, [])
    assert.deepEqual(h.written, [{ path: 'prepared.txt', content: 'prepared' }, { path: 'finished.txt', content: 'prepared.txt' }])
    assert.deepEqual(h.ended, [{ id: 's1', state: 'done' }, { id: 's2', state: 'skipped' }, { id: 's3', state: 'done' }])
  })
}

it('keeps an unresolved skip choice pending and preserves a real hand-off refusal', async () => {
  const unresolved = delegationHarness(['Kiwi', 'Rio'], [])
  await unresolved.start()
  assert.equal((await unresolved.resume('Kiwi=skip')).requiresInput.type, 'missing_bot')
  assert.deepEqual(unresolved.sent, [])
  assert.equal(unresolved.ended.some(step => step.id === 's2'), false)
  const refused = delegationHarness(['Kiwi'], [{ id: 'kiwi', name: 'Kiwi' }], { refuse: true })
  const failed = await refused.start()
  assert.equal(failed.ok, false)
  assert.equal(failed.error.type, 'step_failed')
  assert.equal((await refused.resume('Try again')).ok, false)
  assert.equal(refused.sent.length, 2)
  assert.equal(refused.ended.some(step => step.state === 'skipped'), false)
})

for (const [name, bot, pick] of [
  ['renamed', { id: 'kiwi', name: 'Ada' }, false],
  ['replaced by role', { id: 'ada', name: 'Ada', title: 'Inspector' }, false],
  ['reassigned', { id: 'ada', name: 'Ada' }, true],
  ['unchanged', { id: 'kiwi', name: 'Kiwi' }, false],
]) {
  it(`keeps the saved reply reference when the teammate is ${name}`, async () => {
    const h = delegationHarness(['Kiwi'], [bot])
    h.workflow.steps[2].content = { $step: 's2', path: 'replies.Kiwi' }
    let waiting = await h.start()
    if (pick) {
      assert.equal(waiting.requiresInput.type, 'missing_bot')
      waiting = await h.resume('Ada')
    }
    assert.equal(waiting.requiresInput.type, 'teammates')
    assert.equal((await h.resume('back')).status, 'ok')
    assert.deepEqual(h.written.at(-1), { path: 'finished.txt', content: 'Current inspection' })
    assert.equal(h.sent.length, 1)
  })
}

it('keeps the saved reply reference after reviewing a replacement', async () => {
  const h = delegationHarness(['Kiwi'], [{ id: 'ada', name: 'Ada', title: 'Inspector' }], { review: true })
  h.workflow.steps[2].content = { $step: 's2', path: 'replies.Kiwi' }
  await h.start()
  const review = await h.resume('back')
  assert.equal(review.requiresInput.type, 'review')
  assert.match(review.requiresInput.input, /Ada \(for Kiwi\)/)
  assert.equal((await h.resume('{"redo":{"Ada":"Inspect once more"}}')).requiresInput.type, 'teammates')
  assert.equal(h.sent[1].rework, true)
  assert.equal((await h.resume('back')).status, 'ok')
  assert.deepEqual(h.written.at(-1), { path: 'finished.txt', content: 'Corrected inspection' })
})

const activity = (id, name, input) => ({ id, role: 'bot', kind: 'activity', tool: { name, ok: true, input: JSON.stringify(input) } })
const browser = (id, name, input) => activity(id, `mcp__browser__${name}`, input)
const ask = { id: 'ask', role: 'user', kind: 'text', text: 'Update the form and save a completion note' }

for (const [name, input] of [
  ['agent_browser_check', { selector: '#include-tax' }],
  ['agent_browser_check', { selector: '#include-tax', checked: false }],
  ['agent_browser_tabs', { action: 'new', url: 'https://example.test/review' }],
  ['agent_browser_tabs', { action: 'switch', tab: 't2' }],
  ['agent_browser_tabs', { action: 'close', tab: 't2' }],
  ['agent_browser_close', {}],
  ['agent_browser_uncheck', { selector: '#include-tax' }],
]) {
  it(`keeps ${name} ${JSON.stringify(input)} as a manual step`, () => {
    const drafted = draftWorkflow([
      ask, browser('open', 'agent_browser_open', { url: 'https://example.test/form' }),
      browser('change', name, input), activity('note', 'Write', { file_path: 'done.txt', content: 'finished' }),
    ])
    assert.deepEqual(drafted.workflow.steps.map(step => step.kind), ['browser', 'ai', 'file'])
    assert.match(drafted.workflow.steps[1].prompt, new RegExp(name))
    assert.equal(drafted.workflow.steps[1].prompt.includes(JSON.stringify(input)), true)
  })
}

for (const [name, input] of [
  ['agent_browser_snapshot', {}], ['agent_browser_tabs', { action: 'list' }],
  ['agent_browser_tab_list', {}], ['agent_browser_read', {}], ['agent_browser_status', {}],
]) {
  it(`leaves the browser observation ${name} out of replay`, () => {
    assert.deepEqual(burgerLayers([ask, browser('observation', name, input)]), [])
  })
}

for (const [name, input] of [['agent_browser_tabs', { action: 'list' }], ['agent_browser_tab_list', {}]]) {
  it(`writes a fresh summary after the observation ${name}`, () => {
    const example = 'The old browser session has several documentation tabs open. '.repeat(4)
    const drafted = draftWorkflow([
      ask, browser('look', name, input), activity('summary', 'Write', { file_path: 'summary.txt', content: example }),
      activity('done', 'Write', { file_path: 'done.txt', content: 'finished' }),
    ])
    assert.equal(drafted.workflow.steps[0].kind, 'ai')
    assert.match(drafted.workflow.steps[0].prompt, /what you read or look at now/)
    assert.equal(drafted.workflow.steps[0].example, example)
  })
}
