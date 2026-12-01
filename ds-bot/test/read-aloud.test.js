import assert from 'node:assert/strict'
import { test } from 'node:test'

import * as module from '../src/client/read-aloud.js'
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

test('completed-message reading has a shared controller', () => {
  assert.equal(typeof module.createReadAloud, 'function')
})

test('reading keeps prose and leaves code, tables, images and display formulas silent', () => {
  assert.equal(module.speechText('# Hello **MoMo**\n\n[Read this](https://example.test).\n\n```js\nsecret()\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n![cat](cat.png)\n\n$$x+y$$\n\nUse `name`. '), 'Hello MoMo\nRead this.\nUse name.')
})

test('the configured cloud voice never falls back to the system engine', async () => {
  const calls = []
  const speech = { cancel() { calls.push('cancel') }, speak() { calls.push('speak') } }
  const reader = module.createReadAloud({ speech: () => speech, utterance: text => ({ text }) })
  const errors = []
  const owner = {}
  const outcome = await reader.read({ owner, text: 'Hello.', prefs: { deepseekServices: { tts: 'deepseek', voice: 'tide' } }, reportError: error => errors.push(error) })
  assert.equal(outcome, 'failed')
  assert.equal(calls.includes('speak'), false)
  assert.equal(errors.length, 1)
  assert.equal(reader.getSnapshot().owner, null)
})

test('system reading recognizes Japanese containing Kanji before the Chinese fallback', async () => {
  const utterances = []
  const reader = module.createReadAloud({ speech: () => ({ cancel() {}, speak: utterance => utterances.push(utterance) }), utterance: text => ({ text }) })
  const outcome = reader.read({ owner: 'japanese', text: '日本語を読みます。' })
  await tick()
  assert.equal(utterances[0].lang, 'ja-JP')
  utterances[0].onend()
  assert.equal(await outcome, 'done')
})

test('system reading finishes and replacing it silences the previous reply', async () => {
  const utterances = []
  let cancelled = 0
  const speech = { cancel() { cancelled += 1 }, speak(value) { utterances.push(value) } }
  const reader = module.createReadAloud({ speech: () => speech, utterance: text => ({ text }) })
  const first = reader.read({ owner: 'a', text: 'First.' })
  await tick()
  utterances[0].onstart()
  assert.equal(reader.getSnapshot().phase, 'speaking')
  const second = reader.read({ owner: 'b', text: '你好。' })
  assert.equal(await first, 'aborted')
  await tick()
  assert.equal(utterances[1].lang, 'zh-CN')
  assert.equal(reader.getSnapshot().owner, 'b')
  assert.ok(cancelled >= 1)
  utterances[1].onend()
  assert.equal(await second, 'done')
  assert.equal(reader.getSnapshot().owner, null)
})

test('leaving a reply aborts its cloud request and ignores a late response', async () => {
  let signal
  let answer
  const reader = module.createReadAloud({ speech: () => null })
  const said = reader.read({ owner: 'bot', text: 'One. Two.', prefs: { deepseekServices: { tts: 'deepseek', voice: 'tide' } }, synthesize: (body, ownSignal) => {
    assert.equal(body.voice, 'tide')
    signal = ownSignal
    return new Promise(resolve => { answer = resolve })
  } })
  await tick()
  reader.stop('other')
  assert.equal(signal.aborted, false)
  reader.stop('bot')
  assert.equal(signal.aborted, true)
  answer({ audioBase64: 'AQID', mediaType: 'audio/wav' })
  assert.equal(await said, 'aborted')
  assert.equal(reader.getSnapshot().owner, null)
})

test('stopping while a folded message loads never starts speech after it leaves', async () => {
  let release
  let spoken = 0
  const reader = module.createReadAloud({ speech: () => ({ cancel() {}, speak() { spoken += 1 } }), utterance: text => ({ text }) })
  const said = reader.read({ owner: 'a', text: 'Preview', load: () => new Promise(resolve => { release = resolve }) })
  reader.stop('a')
  release('The whole message.')
  assert.equal(await said, 'aborted')
  assert.equal(spoken, 0)
})

test('a folded reply reads the full attachment contract and refuses a truncated load', async () => {
  const said = []
  const reader = module.createReadAloud({ speech: () => ({ cancel() {}, speak(value) { said.push(value); value.onend() } }), utterance: text => ({ text }) })
  assert.equal(await reader.read({ owner: 'a', text: 'Preview', load: async () => ({ text: 'Full reply.', whole: true }) }), 'done')
  assert.equal(said[0].text, 'Full reply.')
  assert.equal(await reader.read({ owner: 'b', text: 'Preview', load: async () => ({ text: 'Still partial', whole: false }) }), 'failed')
  assert.equal(said.length, 1)
})

test('a synthesis error returns an actionable failure and leaves the reader reusable', async () => {
  const errors = []
  const reader = module.createReadAloud({ speech: () => null })
  const states = []
  const off = reader.subscribe(() => states.push(reader.getSnapshot().phase))
  const said = await reader.read({ owner: 'a', text: 'Hello.', prefs: { deepseekServices: { tts: 'deepseek' } }, synthesize: async () => { throw new Error('upstream') }, reportError: value => errors.push(value.message) })
  assert.equal(said, 'failed')
  assert.deepEqual(errors, ["Couldn't read the reply"])
  assert.deepEqual(states, ['loading', 'loading', 'idle'])
  off()
  assert.equal(await reader.read({ owner: 'b', text: '```js\ncode\n```' }), 'done')
})
