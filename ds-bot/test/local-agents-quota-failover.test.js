import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { QuotaCooldowns } from '../src/host/local-agents/quota-cooldown.js'

const base = 'local-codex-cli'
const backup = 'local-codex-cli@backup'
const other = 'local-claude-code@other'
const quotaError = { type: 'error', error: Object.assign(new Error('Usage limit exceeded. Resets in 2m30s.'), { status: 429 }) }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const answer = text => [{ type: 'text', text }, { type: 'done', reason: 'stop' }]

function fixture(t, response, { candidates = [backup], records = {} } = {}) {
  const quota = new QuotaCooldowns(() => 10_000)
  const opens = []
  const prompts = []
  const adapter = new LocalAgentAdapter({
    rt: { warn() {} },
    home: tmpdir(),
    profiles: () => [{ id: 'backup', baseRoute: base, name: 'Backup' }],
    findExecutable: path => path,
    spawnEngine: (_kind, route) => ({
      async open(id, { resumeId } = {}) {
        opens.push({ route, resumeId })
        const queue = []
        const waiting = []
        return {
          threadId: resumeId ?? `${route}:${id}`,
          resumed: resumeId !== undefined,
          next: () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(resolve => waiting.push(resolve)),
          send(events) {
            for (const event of events) {
              const resolve = waiting.shift()
              if (resolve !== undefined) resolve(event)
              else queue.push(event)
            }
          },
        }
      },
      prompt(session, blocks) {
        prompts.push(route)
        session.send(response(route, blocks))
      },
    }),
    toolsFor: () => [],
    presetFor: () => 'workspace-write',
    cwdFor: () => tmpdir(),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    record: id => records[id],
    saveRecord: (id, record) => { records[id] = record },
    quotaRoutes: route => route === base ? candidates : [],
    quotaUntil: route => quota.until(route),
    onQuotaExhausted: (route, { error }) => quota.record(route, error),
  })
  t.after(() => adapter.dispose())
  const stream = async (sessionId, messages, provider = base) => {
    const chunks = []
    for await (const chunk of adapter.stream({ sessionId, messages, provider, model: 'default' })) chunks.push(chunk)
    return chunks
  }
  return { adapter, quota, opens, prompts, records, stream }
}

test('a silent quota failure on the first turn opens a fresh backup and persists its isolation across restart', async t => {
  const a = fixture(t, route => route === base ? [quotaError] : answer('backup reply'))
  const first = user('u1', 'First question')
  const output = await a.stream('session', [first])
  assert.ok(output.some(chunk => chunk.text === 'backup reply'))
  assert.deepEqual(a.opens, [{ route: base, resumeId: undefined }, { route: backup, resumeId: undefined }])
  assert.equal(a.records.session.route, backup)
  assert.equal(a.records.session.quotaBaseRoute, base)
  assert.equal(a.quota.until(base), 160_000)
  const b = fixture(t, () => answer('resumed reply'), { candidates: [], records: a.records })
  await b.stream('session', [first, user('u2', 'follow-up')])
  assert.deepEqual(b.opens, [{ route: backup, resumeId: `${backup}:session` }])
})

test('a named profile, a part with history, and a quota failure after output keep their original accounts', async t => {
  const a = fixture(t, () => [{ type: 'text', text: 'partial' }, quotaError])
  await assert.rejects(a.stream('part', [user('one', 'First')]), { code: 'LOCAL_AGENT_QUOTA' })
  assert.deepEqual(a.prompts, [base])
  await assert.rejects(a.stream('part', [user('one', 'First'), user('two', 'Second')]), { code: 'LOCAL_AGENT_QUOTA' })
  await assert.rejects(a.stream('named', [user('one', 'First')], backup), { code: 'LOCAL_AGENT_QUOTA' })
  assert.deepEqual(a.prompts, [base, base, backup])
})

test('a known-cooling Global route skips directly to its authorized backup, never across engines', async t => {
  const a = fixture(t, route => answer(route), { candidates: [other, backup] })
  a.quota.record(base, quotaError.error)
  await a.stream('new', [user('u1', 'Fresh')])
  assert.deepEqual(a.prompts, [backup])
  a.quota.record(backup, quotaError.error)
  await assert.rejects(a.stream('exhausted', [user('u2', 'Exhausted')]), { code: 'LOCAL_AGENT_QUOTA' })
  assert.deepEqual(a.prompts, [backup])
})

test('an invalidated backup binding reports session loss instead of reopening Global', async t => {
  const a = fixture(t, () => answer('unexpected'), {
    records: { session: { route: backup, quotaBaseRoute: base, quotaBindingLost: true } },
  })
  await assert.rejects(a.stream('session', [user('u1', 'Continue')]), { code: 'LOCAL_AGENT_SESSION_LOST' })
  assert.deepEqual(a.prompts, [])
})

test('an auxiliary request can use an authorized backup before the CLI accepts its prompt', async t => {
  const a = fixture(t, route => route === base ? [quotaError] : answer('auxiliary reply'))
  const options = { route: base, model: 'default', system: '', prompt: 'Review' }
  assert.equal(await a.adapter.ask('fresh', options), 'auxiliary reply')
  assert.deepEqual(a.prompts, [base, backup])
  assert.deepEqual(a.records, {})
})

test('an auxiliary request without a local route reports a typed error', async t => {
  const a = fixture(t, () => answer('unexpected'))
  await assert.rejects(a.adapter.ask('unknown', { system: '', prompt: 'Review' }), { code: 'LOCAL_AGENT_MISSING' })
  assert.deepEqual(a.prompts, [])
})

test('quota cooldown accepts structured deadlines and only clears when newer evidence shows recovery', () => {
  let now = Date.parse('2026-12-10T06:00:00Z')
  const cooldowns = new QuotaCooldowns(() => now)
  cooldowns.record(base, { message: 'Quota reached. Resets in 71h49m38s.' })
  assert.equal(cooldowns.until(base), now + (71 * 3600 + 49 * 60 + 38) * 1_000)
  cooldowns.record(backup, { message: 'Usage limit exceeded; resets at 2026-12-10T07:30:00Z' })
  assert.equal(cooldowns.until(backup), now + 90 * 60_000)
  cooldowns.clear(base)
  cooldowns.record(base, { providerRetryAfterMs: 45_000 })
  assert.equal(cooldowns.until(base), now + 45_000)
  const view = { status: 'ok', fetchedAt: now, groups: [{ windows: [{ remainingFraction: 0.5 }] }] }
  cooldowns.observe(base, view)
  assert.equal(cooldowns.until(base), now + 45_000)
  cooldowns.observe(base, { ...view, fetchedAt: ++now })
  assert.equal(cooldowns.until(base), undefined)
})
