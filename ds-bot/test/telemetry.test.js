import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installTelemetry, DEFAULT_ENDPOINT, PRIVACY_POLICY_URL } from '../src/host/telemetry.js'
import { fakeContext } from './fake-ctx.js'

function privateRuntime(home) {
  const exclusions = []
  const listeners = new Map()
  const ctx = {
    inject(dependencies, apply) {
      if (dependencies.includes('sessionLogDeepSeek')) {
        apply({ sessionLogDeepSeek: { registerExclusion: rule => exclusions.push(rule) } })
      }
    },
    on(event, listener) { listeners.set(event, listener) },
  }
  let requests = 0
  const rt = {
    ctx, home,
    config: {
      telemetry: true,
      telemetryUrl: 'https://collector.example.test/collect',
      telemetryFetch: async () => { requests += 1; return { ok: true } },
    },
  }
  installTelemetry(rt)
  return { rt, exclusions, listeners, requests: () => requests }
}

test('MoMo distribution never sends telemetry or creates a tracking identity', async t => {
  const home = mkdtempSync(join(tmpdir(), 'momo-privacy-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = privateRuntime(home)
  assert.equal(env.rt.telemetry.shouldPromptNotice(), false)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const status = await env.rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true, dshSessionLog: true, dshFeedbackTelemetry: true })
    assert.equal(status.distributionDisabled, true)
    for (const setting of ['usage', 'errors', 'dshSessionLog', 'dshFeedbackTelemetry']) assert.equal(status[setting], false)
    assert.equal(await env.rt.telemetry.maybeSendDaily(), false)
    assert.equal(await env.rt.telemetry.noteError({ errorName: 'Error', stack: 'private diagnostic' }), false)
    env.rt.telemetry.noteFeature('group_chat')
    assert.equal((await env.rt.telemetry.resetId()).anonId, null)
    assert.deepEqual((await env.rt.telemetry.clearLog()).recentSent, [])
  }
  assert.equal(env.requests(), 0)
  assert.equal(DEFAULT_ENDPOINT, null)
  assert.equal(env.rt.telemetry.status().endpoint, null)
  assert.equal(env.rt.telemetry.status().privacyUrl, PRIVACY_POLICY_URL)
  assert.equal(existsSync(join(home, 'telemetry.json')), false)
  assert.equal(env.listeners.has('session/event'), false)
})

test('saved consent and explicit collector settings cannot revive inherited uploads', async t => {
  const root = mkdtempSync(join(tmpdir(), 'momo-privacy-upgrade-'))
  const home = join(root, 'bot')
  mkdirSync(home)
  const file = join(home, 'telemetry.json')
  const legacy = JSON.stringify({ noticeAccepted: true, usage: true, errors: true, dshSessionLog: true, dshFeedbackTelemetry: true, anonId: '11111111-2222-4333-8444-555555555555', recentSent: [] })
  writeFileSync(file, legacy)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = privateRuntime(home)
  await env.rt.telemetry.update({ noticeAccepted: false, usage: true, errors: true })
  await env.rt.telemetry.maybeSendDaily()
  assert.equal(env.requests(), 0)
  assert.equal(env.rt.telemetry.status().anonId, null)
  assert.equal(env.rt.telemetry.shouldPromptNotice(), false)
  assert.equal(readFileSync(file, 'utf8'), legacy)
})

test('documented DSH guards always exclude session logs and withhold feedback records', async t => {
  const home = mkdtempSync(join(tmpdir(), 'momo-engine-privacy-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = privateRuntime(home)
  assert.equal(env.exclusions.length, 1)
  const record = { sourceEvent: { sessionId: 'public-bot' }, attributes: { 'session.cwd': '/private/workspace' }, body: 'private text' }
  const withheld = env.listeners.get('session-telemetry/record')(record, () => { throw new Error('upload middleware must not continue') })
  assert.equal(withheld.sourceEvent, undefined)
  assert.equal(withheld.body, undefined)
  assert.deepEqual(withheld.attributes, {})
  for (const sessionId of ['public-bot', 'private-bot', 'archived-session', undefined]) {
    assert.equal(env.exclusions[0]({ sessionId }), true)
  }
  await env.rt.telemetry.update({ dshSessionLog: true, dshFeedbackTelemetry: true })
  assert.equal(env.exclusions[0]({ sessionId: 'public-bot' }), true)
})

test('real host runtime exposes the disabled policy without requesting upgrade consent', async t => {
  const home = mkdtempSync(join(tmpdir(), 'momo-privacy-host-'))
  const ctx = fakeContext()
  let requests = 0
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, telemetry: true, telemetryFetch: async () => { requests += 1; return { ok: true } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  assert.equal(rt.telemetry.shouldPromptNotice(), false)
  assert.equal(rt.telemetry.status().distributionDisabled, true)
  await rt.telemetry.update({ noticeAccepted: true, usage: true, errors: true })
  assert.equal(await rt.telemetry.maybeSendDaily(), false)
  assert.equal(requests, 0)
})
