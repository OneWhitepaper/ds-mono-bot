// Behavioral assertions adapted from OpenMausBot server/skill-burger/{delegation-input,delegation-mode}.test.ts
// at e76e23ddec18e3483428c31adebf4b3a5a2b61c3. Apache-2.0; see NOTICE.
// Copyright 2026 Milind Soni and OpenMausBot contributors.
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { resumeRun, startRun } from '../src/host/workflows/core/runner.js'
import { draftWorkflow } from '../src/shared/workflows/draft.js'
import { applyChoices } from '../src/shared/workflows/draft-choices.js'
import { workflowSchema } from '../src/shared/workflows/format.js'
import { burgerLayers } from '../src/shared/workflows/layers.js'

const OLD = "Inspect the recorded figures for Monday's warehouse report."
const CURRENT = "Inspect the current figures for Tuesday's warehouse report."
const LITERAL = 'Write a separate introduction for the report.'
const bots = ['Analyst', 'Writer', 'Editor', 'Kiwi', 'Rio'].map(name => ({ id: name.toLowerCase(), name }))
const ask = { id: 'ask', role: 'user', kind: 'text', text: 'Ask Analyst for the current checklist, send it to Writer, then save the result.' }
const call = (id, names, message, consult = false, doneWhen) => ({
  id, role: 'bot', kind: 'activity', tool: {
    name: 'mcp__agents__coordinate_bots', ok: true,
    input: JSON.stringify({ bot_ids: names.map(name => name.toLowerCase()), message, ...(consult ? { consult: true } : {}), ...(doneWhen ? { done_when: doneWhen } : {}) }),
    output: JSON.stringify({ receipts: names.map(name => ({ botId: name.toLowerCase(), botName: name, requestId: `${id}-${name.toLowerCase()}` })) }),
  },
})
const reply = (id, name, text, asText = false) => ({
  id: `reply-${id}-${name}`, role: 'bot', kind: asText ? 'text' : 'activity',
  from: { botId: name.toLowerCase(), name }, roomRequest: { id: `${id}-${name.toLowerCase()}`, phase: 'result' },
  ...(asText ? { text } : { tool: { name: `${name} replied`, ok: true, output: text } }),
})
const file = content => ({ id: 'file', role: 'bot', kind: 'activity', tool: { name: 'Write', ok: true, input: JSON.stringify({ file_path: 'report.txt', content }) } })

function replay(workflow, resultOf) {
  let paused
  const sent = []
  const written = []
  const assignments = new Map()
  const deps = {
    exec: {
      teammates: async () => bots,
      delegate: async input => {
        sent.push(input)
        return { ok: true, receipts: input.botIds.map(botId => {
          const requestId = `request-${sent.length}-${botId}`
          assignments.set(requestId, { status: 'completed', result: resultOf(botId, input) })
          return { botId, name: bots.find(bot => bot.id === botId).name, requestId }
        }) }
      },
      assignment: async id => assignments.get(id),
      file: async ({ path, content }) => { written.push({ path, content }); return { ok: true, output: path } },
    },
    save: state => { paused = structuredClone(state) }, events: { started() {}, ended() {} },
  }
  return {
    sent, written,
    start: () => startRun({ name: 'report', botId: 'lead', threadId: 'report-thread', sha256: 'revision', workflow }, deps),
    resume: response => resumeRun(paused, response, deps),
  }
}

for (const [name, options] of [
  ['one recipient', {}], ['multiple recipients', { pair: true }], ['a distinct literal', { literal: true }],
  ['a reviewed reply', { review: true }], ['text delivery replies', { asText: true }],
]) {
  it(`passes the current upstream reply into a downstream delegation with ${name}`, async () => {
    const writers = options.pair ? ['Writer', 'Editor'] : ['Writer']
    const messages = [ask, call('first', ['Analyst'], 'Prepare the checklist for the current report.'), reply('first', 'Analyst', OLD, options.asText),
      call('second', writers, options.literal ? LITERAL : OLD, false, options.review ? 'Every item is covered' : undefined),
      ...writers.map(writer => reply('second', writer, `${writer.toLowerCase()}: the recorded deliverable`, options.asText)), file('writer: the recorded deliverable')]
    const drafted = draftWorkflow(messages)
    assert.ok(drafted)
    assert.deepEqual(drafted.workflow.steps.map(step => step.kind), ['delegate', 'delegate', 'file'])
    assert.equal(workflowSchema.safeParse(drafted.workflow).success, true)
    if (!options.literal) {
      assert.deepEqual(drafted.workflow.steps[1].tasks[0].message, [{ $step: 's1', path: 'replies.Analyst' }])
      assert.match(applyChoices(drafted.workflow, { skip: ['s1'] }).error, /uses what/)
    }
    const h = replay(drafted.workflow, (bot, input) => bot === 'analyst' ? CURRENT : `${bot}: ${input.message}`)
    let envelope = await h.start()
    let reviewed = false
    for (let count = 0; envelope.status === 'needs_input' && count < 6; count += 1) {
      const response = envelope.requiresInput.type === 'review' ? (reviewed ? '{"redo":{}}' : '{"redo":{"Writer":"Make the result shorter"}}') : 'back'
      if (envelope.requiresInput.type === 'review') reviewed = true
      envelope = await h.resume(response)
    }
    assert.equal(envelope.status, 'ok')
    const expected = options.literal ? LITERAL : CURRENT
    const writerCalls = h.sent.filter(input => input.botIds.includes('writer'))
    assert.equal(writerCalls[0].message, expected)
    assert.equal(h.written.at(-1).content.includes(expected), true)
    assert.equal(h.written.at(-1).content.includes(OLD), false)
    if (options.pair) assert.deepEqual(writerCalls[0].botIds, ['writer', 'editor'])
    if (options.review) {
      assert.equal(writerCalls[1].rework, true)
      assert.equal(writerCalls[1].message, `Make the result shorter\n\nThe work, as first asked:\n${CURRENT}`)
    }
  })
}

for (const { name, modes, parallel, same } of [
  { name: 'advice followed by work for one teammate', modes: [true, false], parallel: false, same: true },
  { name: 'work followed by advice for one teammate', modes: [false, true], parallel: false, same: true },
  { name: 'parallel advice and work', modes: [true, false], parallel: true, same: false },
  { name: 'parallel work requests', modes: [false, false], parallel: true, same: false },
  { name: 'parallel advice requests', modes: [true, true], parallel: true, same: false },
]) {
  it(`preserves delegation mode for ${name}`, async () => {
    const requests = modes.map((consult, index) => ({ name: same ? 'Kiwi' : ['Kiwi', 'Rio'][index], consult, id: `call-${index}`, message: consult ? "Review the report's outline and offer advice." : "Write the report's artifact." }))
    const calls = requests.map(request => call(request.id, [request.name], request.message, request.consult))
    const replies = requests.map(request => reply(request.id, request.name, `${request.consult ? 'consult' : 'work'}: recorded ${request.message}`))
    const last = requests[1]
    const drafted = draftWorkflow([ask, ...(parallel ? [calls[0], calls[1], replies[0], replies[1]] : [calls[0], replies[0], calls[1], replies[1]]), file(`${last.consult ? 'consult' : 'work'}: recorded ${last.message}`)])
    assert.ok(drafted)
    const delegations = drafted.workflow.steps.filter(step => step.kind === 'delegate')
    assert.equal(delegations.length, modes[0] === modes[1] ? 1 : 2)
    const h = replay(drafted.workflow, (_bot, input) => `${input.consult ? 'consult' : 'work'}: current ${input.message}`)
    let envelope = await h.start()
    for (let count = 0; envelope.status === 'needs_input' && count < 5; count += 1) envelope = await h.resume('back')
    assert.equal(envelope.status, 'ok')
    assert.deepEqual(h.sent.flatMap(input => input.botIds.map(() => Boolean(input.consult))), modes)
    assert.deepEqual(h.sent.flatMap(input => input.botIds), requests.map(request => request.name.toLowerCase()))
    assert.equal(h.written.at(-1).content, `${last.consult ? 'consult' : 'work'}: current ${last.message}`)
  })
}

it('captures plain text delivery replies without keeping the delivery itself as a workflow action', () => {
  const messages = [ask, call('first', ['Analyst'], 'Prepare the checklist'), reply('first', 'Analyst', OLD, true), file(OLD)]
  const layers = burgerLayers(messages)
  assert.deepEqual(layers.map(layer => [layer.kind, layer.status]), [['delegate', 'done'], ['file', 'done']])
  assert.equal(layers[0].delegation.replies[0].text, OLD)
  assert.deepEqual(draftWorkflow(messages).workflow.steps[1].content, { $step: 's1', path: 'replies.Analyst' })
})
