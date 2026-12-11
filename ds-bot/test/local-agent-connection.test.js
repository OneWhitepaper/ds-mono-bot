import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { testLocalAgentConnection } from '../src/host/local-agents/connection.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-local-agent-connection.mjs', import.meta.url))

async function testCli(t, { kind, scenario = 'ok', id, timeoutMs, signal } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-cli-connection-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const trace = join(dir, 'trace.jsonl')
  const spec = { kind, id, args: [fixture, kind, scenario, trace], env: { MOMO_CONNECTION_FIXTURE_PROFILE: 'retained' } }
  const result = await testLocalAgentConnection({ spec, executable: process.execPath, timeoutMs, signal })
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls[0].profile, 'retained')
  assert.equal(calls[0].hostKeyInherited, false)
  await assert.rejects(access(calls[0].cwd), { code: 'ENOENT' })
  return { result, calls }
}

test('runs isolated connection checks using the Codex, Claude and Gemini protocols', async t => {
  for (const kind of ['codex', 'claude', 'acp']) await t.test(kind, async st => {
    const id = kind === 'acp' ? 'gemini-cli' : undefined
    const { result, calls } = await testCli(st, { kind, id })
    assert.deepEqual(result, { status: 'ok' })
    if (kind === 'acp') assert.ok(calls.some(call => call.method === 'session/close'))
  })
})

test('returns only an authentication category when a CLI fails authentication', async t => {
  for (const kind of ['codex', 'claude', 'acp']) await t.test(kind, async st => {
    const { result } = await testCli(st, { kind, scenario: 'auth' })
    assert.deepEqual(result, { status: 'auth' })
  })
})

test('checks ACP mode before prompting and denies permission requests', async t => {
  const refused = await testCli(t, { kind: 'acp', scenario: 'unsupported' })
  assert.deepEqual(refused.result, { status: 'unsupported' })
  assert.ok(!refused.calls.some(call => call.method === 'session/prompt'))
  const switched = await testCli(t, { kind: 'acp', scenario: 'switch-mode' })
  assert.deepEqual(switched.result, { status: 'ok' })
  assert.ok(switched.calls.some(call => call.method === 'session/set_mode'))
  const permission = await testCli(t, { kind: 'acp', scenario: 'permission' })
  assert.deepEqual(permission.result, { status: 'request' })
  const empty = await testCli(t, { kind: 'acp', scenario: 'no-answer' })
  assert.deepEqual(empty.result, { status: 'request' })
})

test('distinguishes Gemini configuration, network, and provider access failures', async t => {
  for (const [scenario, status] of [
    ['invalid-endpoint', 'endpoint'], ['offline', 'network'], ['unexpected-acp', 'request'],
    ['rejected-key', 'auth'], ['model-denied', 'denied'],
  ]) {
    const { result } = await testCli(t, { kind: 'acp', id: 'gemini-cli', scenario })
    assert.deepEqual(result, { status })
  }
})

test('bounds a hung CLI and distinguishes missing launchers and cancellation', async t => {
  const hung = await testCli(t, { kind: 'codex', scenario: 'hang', timeoutMs: 750 })
  assert.deepEqual(hung.result, { status: 'timeout' })
  const absent = await testLocalAgentConnection({ spec: { kind: 'codex' } })
  assert.deepEqual(absent, { status: 'launch' })
  const cancelled = await testLocalAgentConnection({ signal: AbortSignal.abort() })
  assert.deepEqual(cancelled, { status: 'cancelled' })
})
