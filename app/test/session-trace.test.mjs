import assert from 'node:assert/strict'
import { test } from 'node:test'

const model = await import('../ui/src/session-trace-model.js')

test('trajectory classifies recorded contexts, tool changes, inference, retries and errors', () => {
  assert.equal(typeof model.buildSessionTrace, 'function')
  const entries = model.buildSessionTrace({ events: [
    { type: 'system/message', seq: 1, data: { turn: 1, message: { source: { kind: 'agent', form: 'instructions' }, content: [{ type: 'text', text: 'Follow the task.' }] } } },
    { type: 'user/message', seq: 2, data: { turn: 1, source: { kind: 'skills', form: 'catalog' }, content: [{ type: 'text', text: 'A skill.' }] } },
    { type: 'developer/message', seq: 3, data: { turn: 1, step: 1, message: { toolUpdates: { add: ['tool'] } } } },
    { type: 'request/header', seq: 4, data: { turn: 1, step: 1, provider: 'test' } },
    { type: 'assistant/attempt', seq: 5, data: { turn: 1, step: 1, stream: [] } },
    { type: 'llm/retry', seq: 6, data: { turn: 1, step: 1, retry: 1 } },
    { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } },
    { type: 'new-plugin/event', seq: 8, data: { summary: 'Keep unknown events visible.' } },
  ] })
  assert.deepEqual(entries.map(entry => entry.category), ['context', 'context', 'tools', 'inference', 'inference', 'errors', 'errors', 'other'])
  assert.equal(entries[0].context.source.form, 'instructions')
  assert.equal(entries[1].context.source.form, 'catalog')
})

test('trajectory masks structured credentials and credentials embedded in prose before rendering', () => {
  const secret = ['ghp', '123456789012345678901234567890123456'].join('_')
  const entries = model.buildSessionTrace({ events: [{ type: 'request/header', seq: 1, data: {
    turn: 1, authorization: 'Bearer private-short-value', nested: { apiKey: 'private-key', cookie: 'private-cookie' },
    text: `Header API_KEY=private-short-value\n${secret}\nhttps://user:private-password@example.test`,
  } }] })
  const text = JSON.stringify(entries)
  for (const value of [secret, 'private-short-value', 'private-key', 'private-cookie', 'private-password']) assert.equal(text.includes(value), false, value)
  assert.ok(text.includes('[redacted]'))
})

test('trajectory is bounded and does not mutate the session log or expose binary payloads', () => {
  const event = { type: 'assistant/message', seq: 3, data: { text: 'x'.repeat(100_000), audioBase64: 'private-binary', content: 'data:image/png;base64,private-image' } }
  const original = JSON.stringify(event)
  const entries = model.buildSessionTrace({ events: [event] })
  assert.ok(JSON.stringify(entries).length < 40_000)
  assert.equal(JSON.stringify(entries).includes('private-binary'), false)
  assert.equal(JSON.stringify(entries).includes('private-image'), false)
  assert.equal(JSON.stringify(event), original)
})

test('trajectory masks quoted JSON credentials, escaped assignments and credential-shaped object keys', () => {
  const secretKey = ['ghp', '123456789012345678901234567890123456'].join('_')
  const jsonKey = 'private-json-key'
  const entries = model.buildSessionTrace({ events: [{ type: 'request/context', seq: 1, data: {
    raw: `{"apiKey":"${jsonKey}", "refresh_token": "private-refresh"}`,
    escaped: '{\\"password\\":\\"private-escaped-password\\"}',
    header: 'Authorization: Basic private-basic-credential',
    [secretKey]: 'object-key',
    ['large'.repeat(10_000)]: 'large-key-value',
  } }] })
  const rendered = JSON.stringify(entries)
  for (const value of ['private-json-key', 'private-refresh', 'private-escaped-password', 'private-basic-credential', secretKey]) assert.equal(rendered.includes(value), false, value)
  assert.ok(rendered.length < 3000)
})

test('Inspect selects the requested event or the latest failure in its turn', () => {
  const entries = model.buildSessionTrace({ events: [
    { type: 'request/header', seq: 1, data: { turn: 1 } },
    { type: 'llm/retry', seq: 2, data: { turn: 1 } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'error' } } },
    { type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'done' } } },
  ] })
  assert.equal(model.traceFocusSeq(entries, { seq: 2, turn: 1 }), 2)
  assert.equal(model.traceFocusSeq(entries, { turn: 1 }), 3)
  assert.equal(model.traceFocusSeq(entries, { turn: 2 }), 4)
  assert.equal(model.traceFocusSeq(entries, {}), null)
})

test('trace preserves numeric usage counters while masking credential-shaped values', () => {
  assert.deepEqual(model.safeValue({ inputTokens: 24, outputTokens: 12, totalTokens: 36, firstTokenTime: null, accessToken: 1234,
    reasoningTokens: 'private-token-value', cacheReadTokens: 0, cacheWriteTokens: 2 }), {
    inputTokens: 24, outputTokens: 12, totalTokens: 36, firstTokenTime: null, accessToken: '[redacted]',
    reasoningTokens: '[redacted]', cacheReadTokens: 0, cacheWriteTokens: 2,
  })
})

test('trace detail budgets report actual omissions without calling redaction an omission', () => {
  const complete = { chars: 100, nodes: 30 }
  model.safeValue({ authorization: 'private', text: 'Readable' }, complete)
  assert.equal(complete.omitted, undefined)
  for (const [value, budget] of [
    ['long text', { chars: 2, nodes: 30 }], [Array(81).fill(0), { chars: 100, nodes: 100 }],
    [{ a: { b: true } }, { chars: 100, nodes: 2 }],
  ]) {
    model.safeValue(value, budget)
    assert.equal(budget.omitted, true)
  }
})
