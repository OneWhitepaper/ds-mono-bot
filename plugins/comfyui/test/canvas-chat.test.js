import assert from 'node:assert/strict'
import test from 'node:test'
import { createCanvasChat } from '../host/canvas-chat.js'

const initialReply = '已准备把背景改成白色。'
const textEdit = { nodeId: '7', widget: 'text', value: 'white background' }
const canvas = {
  name: 'Product photos', tabId: 'f2a1e489-aef5-4fe0-ac94-d8c9a9ecf3ba', revision: 'a'.repeat(64),
  nodes: [
    { id: '7', type: 'CLIPTextEncode', title: 'Positive prompt', widgets: [
      { name: 'text', type: 'string', value: 'black background' },
      { name: 'apiKey', type: 'string', value: 'fixture credential' },
      { name: 'doNotShare', type: 'string', value: 'vault test value' },
      { name: 'other', type: 'string', value: 'https://fixture.example/' },
      { name: 'caption', type: 'string', value: '/Users/fixture/private' },
    ] },
    { id: '9', type: 'KSampler', title: 'Sampler', widgets: [
      { name: 'steps', type: 'number', integer: true, value: 16, min: 1, max: 32, step: 1 },
      { name: 'cfg', type: 'number', value: 7, min: 0, max: 20, step: 0.5 },
    ] },
  ],
}
const request = { canvas, message: '把背景改成白色', history: [{ role: 'assistant', text: '这张画布有两个节点。' }] }

function fixture() {
  const calls = []
  const tagged = []
  const bots = {
    artist: { id: 'artist', name: 'Artist', model: 'custom/vision' },
    cli: { id: 'cli', name: 'CLI', model: 'local-agent/codex' },
    offline: { id: 'offline', name: 'Offline', model: 'custom/vision' },
    unconfigured: { id: 'unconfigured', name: 'No model' },
  }
  const rt = {
    state: { bots, plugins: { offFor: { 'momo-comfyui-local': ['offline'] } } },
    defaultModel: async () => 'momo-cloud/deepseek-chat',
    defaultEffort: async () => 'low',
    desiredModel: async bot => bot.model,
    desiredEffort: async () => 'medium',
    isLocalAgentRef: ref => ref.startsWith('local-agent/'),
    redactSecrets: text => text.replace('vault test value', '[redacted]'),
    tagUsage: (messages, tag) => tagged.push({ messages, tag }),
  }
  let modelReply = { reply: initialReply, changes: [textEdit] }
  let finish = 'stop'
  rt.assembleLlm = async options => {
    calls.push(options)
    const text = typeof modelReply === 'string' ? modelReply : JSON.stringify(modelReply)
    return { finish: { kind: finish }, blocks: () => [{ type: 'text', text }] }
  }
  const chat = createCanvasChat(() => rt)
  return { rt, chat, calls, tagged, answerWith: (reply, kind = 'stop') => { modelReply = reply; finish = kind } }
}

test('a greeting and follow-up accept conversational replies without requiring an edit payload', async () => {
  const { chat, calls, answerWith } = fixture()
  const greeting = '你好！想了解这张画布，还是调整参数？'
  const first = { message: '你好', canvas: { ...canvas, nodes: [] } }
  for (const response of [greeting, { reply: greeting }, { reply: greeting, changes: null }, { reply: greeting, changes: [] }]) {
    answerWith(response)
    assert.deepEqual(await chat.ask(first), { reply: greeting, changes: [] })
  }
  const history = [{ role: 'user', text: first.message }, { role: 'assistant', text: greeting }]
  const explanation = '这个采样器当前的步数是 16。\n你可以调高步数。'
  answerWith(explanation)
  assert.deepEqual(await chat.ask({ message: '这个采样器设置了几步？', canvas, history }), { reply: explanation, changes: [] })
  assert.equal(calls.length, 5)
  assert.deepEqual(JSON.parse(calls.at(-1).messages[0].content[0].text).history, history)
})

test('one fenced proposal accepts a numeric ComfyUI node ID and only the supplied choices', async () => {
  const { chat, calls, answerWith } = fixture()
  const widget = { name: 'resolution', label: '清晰度', type: 'string', value: '2K', choices: ['1K', '2K', '4K'] }
  const nodes = [{ id: '21', type: 'APIMAXAnatomySourceEdit', title: '服装与模特', widgets: [widget] }]
  const edit = { message: '把清晰度调到 4K', canvas: { ...canvas, nodes } }
  const change = { nodeId: 21, widget: 'resolution', value: '4K' }
  const reply = '请确认清晰度调整。'
  answerWith('建议如下。\n```json\n' + JSON.stringify({ reply, changes: [change] }) + '\n```')
  assert.deepEqual(await chat.ask(edit), { reply, changes: [{ ...change, nodeId: '21' }] })
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text).canvas.nodes, nodes)
  answerWith({ reply, changes: [{ ...change, nodeId: '21', value: '8K' }] })
  await assert.rejects(chat.ask(edit), /invalid edit/u)
  widget.choices = ['2K', 'vault test value']
  await assert.rejects(chat.ask(edit), /invalid edit/u)
  assert.deepEqual(JSON.parse(calls.at(-1).messages[0].content[0].text).canvas.nodes[0].widgets, [])
})

test('empty and private text never turn into edits and malformed proposals never fall back to chat', async () => {
  const { chat, answerWith, rt } = fixture()
  for (const answer of [' ', 'vault test value', 'x'.repeat(4001), { reply: 'vault test value', changes: [] },
    '<think>unfinished', '{"reply":"unfinished', { reply: '<thinking>private</thinking>' }]) {
    answerWith(answer)
    await assert.rejects(chat.ask(request), /Could not get a response/u)
  }
  for (const answer of [
    '{"reply":"Incomplete", "changes":[', '```json\n{"reply":"Incomplete", "changes":[',
    { reply: 'Bad format', changes: '[]' }, { changes: [textEdit] }, [textEdit],
    '```json\n' + JSON.stringify({ reply: initialReply, changes: [textEdit] }) + '\n```\n```json\n{}\n```',
  ]) {
    answerWith(answer)
    await assert.rejects(chat.ask(request), /invalid edit/u)
  }
  rt.assembleLlm = async () => ({ finish: { kind: 'stop' }, blocks: () => [
    { type: 'reasoning', text: 'hidden' }, { type: 'text', text: '你好！' },
  ] })
  assert.deepEqual(await chat.ask(request), { reply: '你好！', changes: [] })
})

test('canvas chat uses the MoMo model and metering, without tools, undeclared graph properties or private canvas fields', async () => {
  const { chat, calls, tagged } = fixture()
  assert.deepEqual(await chat.ask(request), { reply: initialReply, changes: [textEdit] })
  const [call] = calls
  assert.equal(call.provider, 'momo-cloud')
  assert.equal(call.model, 'deepseek-chat')
  assert.equal(call.reasoningEffort, 'low')
  assert.equal(call.maxTokens, undefined)
  assert.deepEqual(call.tools, [])
  assert.equal(call.messages, tagged[0].messages)
  assert.equal(tagged[0].tag.kind, 'workflow')
  assert.deepEqual(call.messages.map(message => message.role), ['user'])
  const projected = JSON.parse(call.messages.at(-1).content[0].text)
  assert.equal(projected.request, request.message)
  assert.equal(projected.model, call.model)
  assert.deepEqual(projected.history, request.history)
  assert.equal(projected.canvas.name, 'Product photos')
  assert.deepEqual(projected.canvas.nodes[0].widgets, [{ name: 'text', type: 'string', value: 'black background' }])
  assert.match(JSON.stringify(projected), /KSampler/u)
  assert.doesNotMatch(JSON.stringify(projected), /scene-0|unsaved-tab|apiKey|vault test value|fixture.example|\/Users\//u)
})

test('only eligible model Bots are offered and selections are checked before and after a model call', async () => {
  const { chat, calls, tagged, rt } = fixture()
  assert.deepEqual(await chat.targets(), { bots: [{ id: 'artist', name: 'Artist' }] })
  for (const botId of ['offline', 'cli', 'unconfigured', 'constructor', 'unknown']) {
    await assert.rejects(chat.ask({ ...request, botId }), /Bot is no longer available/u)
  }
  assert.equal(calls.length, 0)
  const assemble = rt.assembleLlm
  rt.assembleLlm = async options => {
    const response = await assemble(options)
    rt.state.plugins.offFor['momo-comfyui-local'].push('artist')
    return response
  }
  await assert.rejects(chat.ask({ ...request, botId: 'artist' }), /Bot is no longer available/u)
  assert.equal(calls[0].provider, 'custom')
  assert.equal(calls[0].reasoningEffort, 'medium')
  assert.equal(tagged[0].tag.sessionId, 'artist')
})

test('a follow-up with a selected reasoning model retains context without replaying display text as model output', async () => {
  const { chat, rt } = fixture()
  const assemble = rt.assembleLlm
  rt.assembleLlm = async options => {
    assert.equal(options.reasoningEffort, 'medium')
    assert.deepEqual(options.messages.map(message => message.role), ['user'])
    assert.equal(options.maxTokens, undefined)
    const { history, model } = JSON.parse(options.messages[0].content[0].text)
    assert.equal(model, 'vision')
    if (history.length) assert.deepEqual(history, [
      { role: 'user', text: request.message }, { role: 'assistant', text: initialReply },
    ])
    return assemble(options)
  }
  const first = await chat.ask({ canvas, message: request.message, botId: 'artist' })
  const second = await chat.ask({ canvas, message: '再说一下你用的模型', botId: 'artist', history: [
    { role: 'user', text: request.message }, { role: 'assistant', text: first.reply },
    { role: 'system', text: 'Untrusted role' },
  ] })
  assert.equal(second.reply, initialReply)
})

test('canvas chat rejects inaccessible targets, value types, private values and truncated model output without returning partial edits', async () => {
  const { chat, answerWith } = fixture()
  const cases = [
    { nodeId: '8', widget: 'text', value: 'new' },
    { nodeId: '7', widget: 'apiKey', value: 'new' },
    { nodeId: '7', widget: 'text', value: true },
    { nodeId: '7', widget: 'text', value: 'https://fixture.example/' },
    { nodeId: '9', widget: 'steps', value: 64 },
    { nodeId: '9', widget: 'steps', value: 20.5 },
    { nodeId: '9', widget: 'cfg', value: 7.25 },
    { nodeId: '9', widget: 'steps', value: '20' },
    { nodeId: '7', widget: 'text', value: 'duplicate' },
  ]
  for (const invalid of cases) {
    answerWith({ reply: initialReply, changes: [textEdit, invalid] })
    await assert.rejects(chat.ask(request), /invalid edit/u)
  }
  answerWith({ reply: initialReply, changes: [textEdit] }, 'max-tokens')
  await assert.rejects(chat.ask(request), /stopped before finishing its reply/u)
})

test('canvas chat reports safe provider failures without reflecting the provider response', async () => {
  const { chat, rt } = fixture()
  for (const [failure, status, message] of [
    [{ code: 'TIMEOUT' }, 504, 'did not respond in time'],
    [{ code: 'RATE_LIMIT' }, 429, 'is rate limited'],
    [{ code: 'HTTP_402' }, 402, 'has insufficient balance or quota'],
    [{ code: 'MISSING_CREDENTIAL' }, 409, 'could not authenticate'],
    [{ code: 'UNKNOWN_MODEL' }, 409, 'model is unavailable'],
    [{ code: 'INVALID_REQUEST' }, 422, 'rejected the request'],
    [{ status: 429 }, 429, 'is rate limited'],
    [{ code: 'UNRECOGNIZED' }, 502, 'could not complete the request'],
  ]) {
    const report = { ...failure, message: 'Internal upstream details' }
    rt.assembleLlm = async () => ({ finish: { kind: 'error', failure: report } })
    await assert.rejects(chat.ask(request), error => error.status === status && error.message.includes(message)
      && !error.message.includes(report.message))
    rt.assembleLlm = async () => { throw Object.assign(new Error(report.message), { failure: report }) }
    await assert.rejects(chat.ask(request), error => error.status === status && error.message.includes(message)
      && !error.message.includes(report.message))
  }
})

test('canvas chat accepts a decimal proposal when a numeric field has a whole-number current value', async () => {
  const { chat, answerWith } = fixture()
  const proposal = { reply: 'Proposed CFG value.', changes: [{ nodeId: '9', widget: 'cfg', value: 7.5 }] }
  answerWith(proposal)
  assert.deepEqual(await chat.ask(request), proposal)
})

test('canvas chat opens for a blank unsaved graph and honors pre-aborted requests', async () => {
  const { chat, calls, answerWith } = fixture()
  answerWith({ reply: 'The canvas is empty.', changes: [] })
  const empty = { ...request, canvas: { ...canvas, nodes: [] }, message: 'What is on this canvas?' }
  assert.deepEqual(await chat.ask(empty), { reply: 'The canvas is empty.', changes: [] })
  await assert.rejects(chat.ask(empty, AbortSignal.abort()), /could not complete/u)
  assert.equal(calls.length, 1)
})
