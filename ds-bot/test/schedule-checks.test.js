import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { installCheckSchedules, runCheckWorker } from '../src/host/schedule-checks.js'

const clock = () => new Date(Date.now() + 3_600_000).toISOString()
const body = (script, rest) => ({
  target: 'bot', title: 'Workspace check', prompt: 'Review the result', script,
  when: { kind: 'at', at: clock() }, ...rest,
})
const meta = { localUI: true, signal: new AbortController().signal }

async function fixture(t, { originalState, existingDeliveries = new Map() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'momo-check-schedule-'))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  await writeFile(join(cwd, 'sample.txt'), 'hello')
  await writeFile(join(directory, 'outside.txt'), 'outside')
  const ctx = new Context()
  ctx.provide('tools')
  ctx.provide('sessions')
  const bot = { id: 'bot', sessionId: 's1', conversations: [{ id: 'thread', sessionId: 's2' }] }
  const group = { id: 'group', sessionId: 'group-session', sessions: { bot: 'member' } }
  const state = originalState ?? {}
  const lease = {}
  let canWrite = true
  let groupLocked = false
  const reads = []
  const tool = defineTool({
    name: 'read', description: 'Read text', parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    async execute(args) { reads.push(args.file_path); return 'hello' },
  })
  ctx.set('tools', { get: name => name === 'read' ? tool : undefined, checkGuards: () => undefined })
  const agents = new Map()
  let flushFailed = false
  let approved = false
  const saved = new Set()
  const fake = {
    ctx, state, teamTools: [], chatOwners: new Map([['s1', 'bot'], ['s2', 'bot']]), groupOwners: new Map(),
    botOf: id => id === bot.id ? bot : undefined,
    roomOf: id => id === group.id ? group : undefined,
    chatOf: (_, id) => id === 'thread' ? bot.conversations[0].sessionId : bot.sessionId,
    sessionOfRoom: room => room.sessionId,
    groupVaultUnavailable: () => groupLocked,
    readOnly: () => canWrite ? undefined : 'Read-only',
    teamWriteAccess: () => canWrite ? 'locked' : undefined,
    teamWriteLease: () => lease,
    assertTeamWriteLease(ticket) { if (!canWrite || ticket !== lease) throw new Error('Lost write lease') },
    async save({ stage, commit }) { stage()(); commit(); for (const listener of saved) listener() },
    onSaved(fn) { saved.add(fn); return () => saved.delete(fn) },
    requestActionApproval: async () => approved ? 'allowed-once' : 'rejected',
    withSessionLease: async (_id, call) => call(),
    async resolveAgent(id) {
      if (!agents.has(id)) {
        const agent = {
          session: { id, header: { cwd } },
          followup(message, { idempotencyKey }) {
            if (!existingDeliveries.has(idempotencyKey)) existingDeliveries.set(idempotencyKey, { message, sessionId: id })
          },
        }
        const scope = createScope(ctx, agent)
        agent.ctx = scope.ctx
        agents.set(id, agent)
      }
      return agents.get(id)
    },
  }
  ctx.set('sessions', { async flush() { if (flushFailed) throw new Error('write interrupted') } })
  t.after(async () => { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  const service = installCheckSchedules(fake, {
    enabled: () => true,
    timingOf: when => when.kind === 'at' ? when : { kind: 'every', every_seconds: when.minutes * 60 },
    targetOf: value => value.target === 'group' ? { roomId: group.id }
      : { botId: bot.id, conversationId: value.conversationId ?? (value.sessionId === 's2' ? 'thread' : 'bot') },
    roomRunner: room => room.sessions.bot,
  })
  return { ...service, ...fake, bot, group, reads, cwd, deliveries: existingDeliveries, setWritable: x => { canWrite = x },
    setGroupLocked: x => { groupLocked = x }, setFlushFailed: x => { flushFailed = x }, setApproved: x => { approved = x } }
}

test('check worker compiles TypeScript, invokes host bindings and stops runaway execution', async () => {
  const calls = []
  const result = await runCheckWorker({
    source: 'const count: number = await state.get("count"); return count + 1;',
    timeoutMs: 5000, invoke: async (...args) => { calls.push(args.slice(0, 2)); return 3 },
  })
  assert.equal(result, 4)
  assert.deepEqual(calls, [['state.get', ['count']]])
  await assert.rejects(runCheckWorker({ source: 'while (true) {}', timeoutMs: 150 }), /timed out/i)
  assert.deepEqual(await runCheckWorker({
    source: 'return [typeof process, typeof require, typeof fetch, typeof Buffer]', timeoutMs: 5000,
  }), ['undefined', 'undefined', 'undefined', 'undefined'])
})

test('dry run leaves no state or message, then a saved check persists its cursor and wakes the current part', async t => {
  const f = await fixture(t)
  const input = body('const n = (await state.get("count")) ?? 0; await state.set("count", n + 1); return n === 0 ? false : "Inspect the workspace";', { conversationId: 'thread' })
  assert.equal((await f.endpoint('test', input, meta)).outcome, 'noop')
  assert.equal(f.state.checkSchedules, undefined)
  assert.equal(f.deliveries.size, 0)
  const task = await f.endpoint('create', input, meta)
  assert.equal(task.sessionId, 's2')
  assert.equal((await f.endpoint('run', task, meta)).outcome, 'noop')
  assert.equal(f.state.checkSchedules[0].data.count, 1)
  assert.equal(f.deliveries.size, 0)
  f.bot.conversations[0].sessionId = 's3'
  assert.equal((await f.endpoint('run', { id: task.id, sessionId: 's3' }, meta)).outcome, 'triggered')
  const [delivery] = f.deliveries.values()
  assert.equal(delivery.sessionId, 's3')
  assert.equal(delivery.message.source.kind, 'schedule')
  assert.match(delivery.message.content[0].text, /reminder_prompt_json: "Inspect the workspace"/)
  assert.equal(f.state.checkSchedules[0].data.count, 2)
  assert.equal(f.list(true)[0].script, undefined)
  assert.equal(f.list(true)[0].when, undefined)
})

test('failed wake resumes after restart with the same durable delivery key and commits cursor once', async t => {
  const f = await fixture(t)
  const task = await f.endpoint('create', body('await state.set("cursor", 7); return true;'), meta)
  f.setFlushFailed(true)
  const outcome = await f.endpoint('run', task, meta)
  assert.equal(outcome.outcome, 'error')
  assert.equal(f.deliveries.size, 1)
  assert.deepEqual(f.state.checkSchedules[0].data, {})
  assert.ok(f.state.checkSchedules[0].pending)
  const [pending] = f.list()
  await assert.rejects(f.endpoint('edit', { ...pending, script: 'return false' }, meta), /pending check delivery/)
  await f.endpoint('pause', pending, meta)
  assert.ok(f.state.checkSchedules[0].pending)
  const restarted = await fixture(t, { originalState: structuredClone(f.state), existingDeliveries: f.deliveries })
  assert.equal((await restarted.endpoint('run', task, meta)).outcome, 'triggered')
  assert.equal(restarted.deliveries.size, 1)
  assert.equal(restarted.state.checkSchedules[0].data.cursor, 7)
  assert.equal(restarted.state.checkSchedules[0].pending, undefined)
})

test('the timer closes one-time checks without a wake and waits when a group vault is locked', async t => {
  const f = await fixture(t)
  const read = body('await state.set("done", true); return false;')
  const task = await f.endpoint('create', read, meta)
  const group = await f.endpoint('create', { ...read, target: 'group' }, meta)
  f.setGroupLocked(true)
  for (const entry of f.state.checkSchedules) entry.record = { ...entry.record, scheduledAt: new Date(Date.now() - 100).toISOString() }
  f.arm()
  for (let attempt = 0; attempt < 50 && f.list()[0].status !== 'ended'; attempt++) await sleep(100)
  assert.deepEqual(f.list().map(x => [x.id, x.checks, x.status]), [[task.id, 1, 'ended'], [group.id, 0, 'active']])
  await assert.rejects(f.endpoint('run', group, meta), /Unlock the group vault/)
  assert.equal(f.deliveries.size, 0)
})

test('local read runs through Harness pipeline and path escapes are refused before dispatch', async t => {
  const f = await fixture(t)
  const testInput = file => body('return await tools.read({ file_path: ' + JSON.stringify(file) + ' })')
  const good = await f.endpoint('test', testInput('sample.txt'), meta)
  assert.equal(good.outcome, 'triggered', JSON.stringify(good))
  // The check resolves the file to its canonical name, which differs from the temporary folder's
  // given name where that is a Windows short name (RUNNER~1) or a macOS symlink (/var).
  assert.deepEqual(f.reads, [join(await realpath(f.cwd), 'sample.txt')])
  assert.equal((await f.endpoint('test', testInput('../outside.txt'), meta)).outcome, 'error')
  assert.equal(f.reads.length, 1)
  assert.equal((await f.endpoint('test', body('return tools.write({file_path:"sample.txt",content:"new"})'), meta)).outcome, 'error')
})

test('group checks route to the group; repeated errors pause and emit a single notice', async t => {
  const f = await fixture(t)
  const task = await f.endpoint('create', body('throw new Error("bad observation");', { target: 'group' }), meta)
  for (let index = 0; index < 3; index++) assert.equal((await f.endpoint('run', task, meta)).outcome, 'error')
  assert.equal(f.list()[0].status, 'paused')
  assert.equal(f.deliveries.size, 1)
  assert.equal([...f.deliveries.values()][0].sessionId, 'group-session')
})

test('script management rejects remote and read-only writes and requires explicit approval from a Bot', async t => {
  const f = await fixture(t)
  await assert.rejects(f.endpoint('create', body('return false'), { ...meta, remote: true }), /computer only/)
  f.setWritable(false)
  await assert.rejects(f.endpoint('create', body('return false'), meta), /writable/)
  f.setWritable(true)
  const tool = f.teamTools[0]
  const agent = await f.resolveAgent('s1')
  const exec = { agent, callId: 'call', signal: meta.signal }
  const args = { action: 'create', title: 'Bot check', minutes: 1, script: 'return false' }
  await assert.rejects(tool.execute(args, exec), /not approved/)
  f.setApproved(true)
  await tool.execute(args, exec)
  assert.equal(f.list().length, 1)
  const other = await f.resolveAgent('s2')
  const list = await tool.execute({ action: 'list' }, { ...exec, agent: other })
  assert.equal(list, '[]')
})
