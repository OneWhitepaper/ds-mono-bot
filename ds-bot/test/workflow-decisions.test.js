import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import * as capture from '../src/host/workflows/capture.js'

const preview = (...args) => (capture.previewCapturedWorkflow ?? capture.draftCapturedWorkflow)(...args)
const context = {
  kind: 'agent', sessionId: 'source-session', cwd: '/projects/source',
  agent: { model: { current: () => ({ provider: 'mock-source', model: 'source-model' }) } },
}
const captured = () => ({ messages: [
  { id: 'u', role: 'user', kind: 'text', text: 'Read status and write the report only if ready.' },
  { id: 'r', role: 'bot', kind: 'activity', tool: {
    name: 'Read', nativeName: 'read', input: JSON.stringify({ file_path: 'status.json' }),
    output: JSON.stringify({ ready: true, rows: [{ title: 'raw-result-must-stay-local' }], token: 'sensitive-fixture' }), ok: true,
  } },
  { id: 'b', role: 'bot', kind: 'text', text: 'Write the report only when the returned ready field is true.' },
  { id: 'w', role: 'bot', kind: 'activity', tool: {
    name: 'Write', nativeName: 'write', input: JSON.stringify({ file_path: 'report.txt', content: 'Prepared report' }), output: 'saved', ok: true,
  } },
] })

function fixture(reply, finish = { kind: 'stop' }) {
  const requests = []
  const rt = {
    redactSecrets: value => value.replaceAll('sensitive-fixture', '••••••'),
    assembleLlm: async request => {
      requests.push(request)
      const assembler = new BlockAssembler()
      assembler.push({ type: 'block-start', index: 0, blockType: 'text' })
      assembler.push({ type: 'text-delta', index: 0, text: reply })
      assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: reply } })
      assembler.push({ type: 'finish', reason: finish })
      return assembler
    },
  }
  return { rt, requests }
}

test('preview adds an explicit result gate without changing action arguments or sending result values', async () => {
  const f = fixture(JSON.stringify({ conditions: [{ step: 's2', when: { $step: 's1', path: 'ready', op: 'eq', value: true } }] }))
  const source = captured()
  const base = capture.draftCapturedWorkflow(f.rt, context, source)
  const result = await preview(f.rt, context, source)
  assert.equal(result.decisionStatus, 'detected')
  assert.deepEqual(result.workflow.steps[1].when, { $step: 's1', path: 'ready', op: 'eq', value: true })
  const { when: _gate, ...action } = result.workflow.steps[1]
  assert.deepEqual(action, base.workflow.steps[1])
  assert.deepEqual(result.workflow.steps[0], base.workflow.steps[0])
  assert.deepEqual(result.draft.steps[1].needs, ['s1'])
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].provider, 'mock-source')
  assert.equal(f.requests[0].model, 'source-model')
  const prompt = JSON.stringify(f.requests[0].messages)
  assert.match(prompt, /ready: boolean/)
  assert.doesNotMatch(prompt, /raw-result-must-stay-local|sensitive-fixture|Prepared report|file_path/)
})

test('preview inserts the upstream judgement fork and keeps captured actions in order', async () => {
  const f = fixture(JSON.stringify({ fork: { after: 's1', question: 'Is the report ready?', cases: ['ready', 'wait'], taken: 'ready', steps: ['s2'] } }))
  const base = capture.draftCapturedWorkflow(f.rt, context, captured())
  const result = await preview(f.rt, context, captured())
  assert.equal(result.decisionStatus, 'detected')
  assert.deepEqual(result.workflow.steps.map(step => step.id), ['s1', 'd1', 's2'])
  assert.equal(result.workflow.steps[1].kind, 'decide')
  assert.deepEqual(result.workflow.steps[2].when, { $step: 'd1', path: 'case', op: 'eq', value: 'ready' })
  assert.deepEqual(result.workflow.steps[0], base.workflow.steps[0])
  const { when: _gate, ...action } = result.workflow.steps[2]
  assert.deepEqual(action, base.workflow.steps[1])
})

test('preview returns an honest base draft when decision analysis is unavailable or malformed', async () => {
  for (const reply of ['not json', '{"conditions":[{"step":"s1","when":{"$step":"s2","op":"exists"}}]}', '{"conditions":[],"steps":[{"run":"touch unwanted"}]}', '{"conditions":[{"step":"s2","when":{"$step":"s1","path":"__proto__.ready","op":"exists"}}]}', '{"conditions":[{"step":"s2","when":{"$step":"s1","path":"ready","op":"eq","value":"sensitive-fixture"}}]}']) {
    const f = fixture(reply)
    const base = capture.draftCapturedWorkflow(f.rt, context, captured())
    const result = await preview(f.rt, context, captured())
    assert.equal(result.decisionStatus, 'unavailable')
    assert.deepEqual(result.workflow, base.workflow)
  }
  const f = fixture('{}', { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'Not available' } })
  assert.equal((await preview(f.rt, context, captured())).decisionStatus, 'unavailable')
  assert.equal((await preview({}, context, captured())).decisionStatus, 'unavailable')
})

test('preview distinguishes no detected decision from unavailable analysis and skips single-action turns', async () => {
  const f = fixture('{}')
  assert.equal((await preview(f.rt, context, captured())).decisionStatus, 'none')
  assert.equal(f.requests.length, 1)
  const single = captured()
  single.messages = single.messages.filter(message => message.id !== 'w')
  assert.equal((await preview(f.rt, context, single)).decisionStatus, 'none')
  assert.equal(f.requests.length, 1)
  const noWords = captured()
  noWords.messages = noWords.messages.filter(message => message.kind !== 'text' || message.role !== 'bot')
  assert.equal((await preview(f.rt, context, noWords)).decisionStatus, 'none')
  assert.equal(f.requests.length, 1)
})

test('preview bounds unavailable analysis and propagates caller cancellation', async () => {
  let auxiliarySignal
  const rt = { assembleLlm: request => { auxiliarySignal = request.signal; return new Promise(() => {}) } }
  const result = await preview(rt, context, captured(), { timeoutMs: 10 })
  assert.equal(result.decisionStatus, 'unavailable')
  assert.equal(auxiliarySignal.aborted, true)
  const controller = new AbortController()
  const pending = preview(rt, context, captured(), { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(preview(rt, context, captured(), { signal: controller.signal }), { name: 'AbortError' })
})

test('preview never falls back to an unrelated model or analyses local CLI sessions', async () => {
  const f = fixture('{}')
  let fallbacks = 0
  f.rt.defaultModel = () => { fallbacks += 1; return 'unrelated/default' }
  const unavailable = { ...context, agent: undefined }
  assert.equal((await preview(f.rt, unavailable, captured())).decisionStatus, 'unavailable')
  const local = { ...context, agent: { model: { current: () => ({ provider: 'local-codex', model: 'local' }) } } }
  assert.equal((await preview(f.rt, local, captured())).decisionStatus, 'unavailable')
  assert.equal(fallbacks, 0)
  assert.equal(f.requests.length, 0)
})

test('preview uses the source Session request config when no live selection is exposed', async () => {
  const f = fixture('{}')
  const source = { ...context, agent: { session: { requestHeader: () => ({ config: { provider: 'saved-source', model: 'saved-model' } }) } } }
  assert.equal((await preview(f.rt, source, captured())).decisionStatus, 'none')
  assert.equal(f.requests[0].provider, 'saved-source')
  assert.equal(f.requests[0].model, 'saved-model')
})

test('preview excludes secret-bearing assistant text and rejects truncated decision replies', async () => {
  const f = fixture('{}', { kind: 'max-tokens' })
  const source = captured()
  source.messages.splice(3, 0, { id: 'private', role: 'bot', kind: 'text', text: 'A private value is sensitive-fixture.' })
  const result = await preview(f.rt, context, source)
  assert.equal(result.decisionStatus, 'unavailable')
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /sensitive-fixture|private value|raw-result-must-stay-local/)
  assert.doesNotMatch(JSON.stringify(result), /sensitive-fixture/)
})
