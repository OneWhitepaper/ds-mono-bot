import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'momo-install-channel-'))
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  // This rig tests admission and provenance; storage confirmation is covered by
  // web-dm-send-durability with a real persisted session.
  const send = rt.sendUser
  rt.sendUser = async input => ({ ...await send(input), sessionId: input.sessionId, durable: true, userMessage: true })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  return { rt, ctx, call }
}

test('installer channel forwards only authenticated local API authority and keeps inspection available in read-only mode', async t => {
  const { rt, call } = start(t)
  await rt.load()
  const seen = []
  rt.capabilityInstaller = { endpoint: async (...args) => { seen.push(args); return { action: args[0] } } }
  assert.deepEqual(await call('capability-install-resolve', { input: 'npx demo' }), { ok: true, value: { action: 'resolve' } })
  assert.equal(seen[0][3].local, true)
  assert.equal(seen[0][3].remote, false)
  rt.readOnly = () => 'Read only fixture'
  for (const action of ['list', 'status']) assert.equal((await call(`capability-install-${action}`, { id: 'plan' })).ok, true)
  for (const action of ['resolve', 'apply', 'cancel', 'remove']) {
    const result = await call(`capability-install-${action}`, { id: 'plan' })
    assert.equal(result.error?.code, 'bot/read-only')
  }
  assert.equal(seen.length, 3)
})

test('remote installer requests are rejected before reaching any installer method', async t => {
  const { rt } = start(t)
  await rt.load()
  let called = false
  rt.capabilityInstaller = { endpoint: async () => { called = true } }
  for (const action of ['list', 'resolve', 'apply', 'status', 'cancel', 'remove']) {
    const result = await rt.channelCall(`capability-install-${action}`, { input: 'npx demo', local: true, confirmed: true }, undefined, true)
    assert.equal(result.error?.code, 'bot/refused')
  }
  assert.equal(called, false)
})

test('only the local send endpoint passes host-held direct installation intent provenance', async t => {
  const { rt, call } = start(t)
  await rt.load()
  const sent = []
  rt.sendUser = async request => {
    sent.push(request)
    return { sessionId: request.sessionId, durable: true, userMessage: true }
  }
  const body = { sessionId: 'fixture', text: 'Install npx demo', local: true, confirmed: true }
  assert.equal((await call('send', body)).ok, true)
  assert.equal(typeof sent[0].installIntent, 'symbol')
  assert.equal((await rt.channelCall('send', body, undefined, true)).ok, true)
  assert.equal(sent[1].installIntent, undefined)
  assert.equal((await rt.channelCall('send', body)).ok, true)
  assert.equal(sent[2].installIntent, undefined)
})

test('local direct intent is captured before submission and revoked when the prompt fails', async t => {
  const { rt, ctx, call } = start(t)
  await rt.load()
  const seen = []
  rt.ensureCapabilities = async () => {}
  rt.capabilityInstaller = {
    clearIntent: id => seen.push(['clear', id]),
    captureIntent: async (id, input, meta) => {
      seen.push(['capture', id, input, meta.kind])
      assert.equal(typeof meta.requestId, 'string')
      return () => seen.push(['revoke', id])
    },
  }
  ctx.sessionController = { prompt: async () => { seen.push(['prompt']); throw new Error('fixture submission failed') } }
  const response = await call('send', { sessionId: 'fixture', text: '安装 MCP：npx -y @example/server@1.2.3' })
  assert.equal(response.ok, false)
  assert.deepEqual(seen, [
    ['clear', 'fixture'], ['capture', 'fixture', 'npx -y @example/server@1.2.3', 'mcp'], ['prompt'], ['revoke', 'fixture'],
  ])
  seen.length = 0
  await rt.sendUser({ sessionId: 'fixture', content: [{ type: 'text', text: 'Install npx example' }], installIntent: true }).catch(() => {})
  assert.equal(seen.some(item => item[0] === 'capture'), false)
})

test('a direct local install with a literal credential never reaches the model or prompt submission', async t => {
  const { rt, ctx, call } = start(t)
  await rt.load()
  let sent = false
  ctx.sessionController = { prompt: async () => { sent = true } }
  for (const text of [
    'Install npx demo --api-key fixture-private-value',
    'Install MCP: `npx demo --api-key fixture-private-value`',
    'Install MCP:`npx demo --api-key fixture-private-value`',
    'Add a MCP server: npx demo --api-key fixture-private-value',
    'Install "https://example.invalid/mcp?token=fixture-private-value"',
    "Install 'npx' demo --api-key fixture-private-value",
    "Install 'n''p''x' demo --api-key fixture-private-value",
    'Install claude mcp add demo -- npx demo --api-key fixture-private-value',
    `Install npx demo --api-key fixture-private-value ${'x'.repeat(25_000)}`,
    '安装 MCP：{"url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer fixture-private-value"}}',
  ]) {
    const result = await call('send', { sessionId: 'fixture', text })
    assert.equal(result.ok, false)
    assert.match(result.error.message, /credential/i)
    assert.doesNotMatch(JSON.stringify(result), /fixture-private-value/)
  }
  assert.equal(sent, false)
})

test('local prompt acceptance is confirmed only after successful submission', async t => {
  const { rt, ctx, call } = start(t)
  await rt.load()
  const seen = []
  rt.ensureCapabilities = async () => {}
  const revoke = () => seen.push('revoke')
  revoke.accept = () => seen.push('accepted')
  rt.capabilityInstaller = { captureIntent: async () => revoke }
  ctx.sessionController = { prompt: async () => { seen.push('prompt') } }
  assert.equal((await call('send', { sessionId: 'fixture', text: 'Install npx demo' })).ok, true)
  assert.deepEqual(seen, ['prompt', 'accepted'])
})

test('ordinary Add or Install work requests still reach prompt submission', async t => {
  const { rt, ctx, call } = start(t)
  await rt.load()
  const sent = []
  rt.ensureCapabilities = async () => {}
  ctx.sessionController = { prompt: async body => { sent.push(body.content[0].text) } }
  const requests = ['Add a regression test for this bug.', '请添加一句说明。', 'Install dependencies with the project’s lockfile.']
  for (const text of requests) assert.equal((await call('send', { sessionId: 'fixture', text })).ok, true)
  assert.deepEqual(sent, requests)
})
