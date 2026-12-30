import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { compactColdCacheSurface, reloadableColdSkills } from '../src/host/cold-cache-compactor.js'
import { isSessionPrefixWarm, noteSentRequest, observeCacheRetention, releaseSentRequests } from '../src/host/cache-prefix.js'
import { inspectDeliveryStatusFromEvents } from '../src/host/dsh-adapter.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const appendUser = (session, text, source) => session.append('user/message', createUserMessage({
  content: [{ type: 'text', text }], source,
}), { surfaceOp: 'append' })

const appendRead = (session, turn, callId, cwd, text) => {
  session.append('tool/call', { turn, step: 1, callId, name: 'read', arguments: JSON.stringify({ path: join(cwd, 'src', 'app.js') }) })
  return session.append('tool/result', {
    turn, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: false }),
  }, { surfaceOp: 'append' })
}

const fullText = 'const example = "long source statement";\n'.repeat(600)
const finish = (session, turn) => session.append('turn/end', { turn, reason: { kind: 'stop' } })

async function jsonlSession(t, run) {
  const dir = mkdtempSync(join(tmpdir(), 'momo-cold-compaction-'))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(jsonlPersistence, { root: dir, compression: 'none' }).await()
    await ctx.plugin(TokenMeter).await()
    const session = await createLiveSession(ctx, { id: SessionId('momo-cold'), meta: { cwd: dir } })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('You are a Bot.') }, { surfaceOp: 'append' })
    await run(ctx, session, dir)
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('cold compaction preserves archive, active turns and delivery identity in published Harness JSONL sessions', async t => {
  await jsonlSession(t, async (ctx, session, cwd) => {
    session.append('turn/start', { turn: 1 })
    const oldSkill = `<skill_content name="fmt">\n${'Use consistent formatting. '.repeat(420)}\n</skill_content>`
    const invocation = appendUser(session, `Format the code.\n${oldSkill}`, { kind: 'skill-invocation', name: 'fmt', idempotencyKey: 'old-delivery' })
    const oldRead = appendRead(session, 1, ToolCallId('old-read'), cwd, fullText)
    finish(session, 1)
    session.append('turn/start', { turn: 2 })
    const latestRead = appendRead(session, 2, ToolCallId('recent-read'), cwd, fullText + '\n// newer')
    const protectedSkill = appendUser(session, oldSkill, { kind: 'skill-invocation', name: 'fmt' })
    finish(session, 2)
    const active = session.append('turn/start', { turn: 3 })
    const meter = ctx.get('tokenMeter')
    const countBefore = meter.measure(session).totalTokens
    const compacted = compactColdCacheSurface(session, {
      beforeSeq: active.seq,
      meter,
      activeSkillContents: new Map([['fmt', oldSkill]]),
      recallScope: { groupId: 'room-id', partNumber: 2 },
    })
    assert.deepEqual(compacted.replaced.map(item => item.originalSeq), [invocation.seq, oldRead.seq])
    assert.ok(meter.measure(session).totalTokens < countBefore)
    assert.equal(session.eventAt(oldRead.seq).data.message.content[0].text, fullText)
    assert.equal(session.eventAt(latestRead.seq).data.message.content[0].text, fullText + '\n// newer')
    assert.ok(session.surface.nodes.includes(protectedSkill.seq))
    assert.equal(session.eventAt(compacted.replaced[0].replacementSeq).data.source.idempotencyKey, undefined)
    assert.match(session.eventAt(compacted.replaced[1].replacementSeq).data.message.content[0].text, /read_own_chat\(\{ group: "room-id", call_id: "old-read", around: "part 2 #\d+" \}\)/)
    finish(session, 3)
    await ctx.sessions.flush(session)
    const persistence = ctx.get('sessionPersistence')
    assert.ok((await persistence.stat(session.id)).revision)
    const events = Array.from({ length: session.seq }, (_, seq) => session.eventAt(seq))
    const delivery = inspectDeliveryStatusFromEvents(events, { idempotencyKey: 'old-delivery' }, { liveStatus: 'idle' })
    assert.equal(delivery.turn, 1)
  })
})

test('only byte-identical scoped model-invocable skills are reloadable', async t => {
  await jsonlSession(t, async (_ctx, session, cwd) => {
    session.append('turn/start', { turn: 1 })
    const original = `<skill_content name="local">\n${'local instructions\n'.repeat(270)}\n</skill_content>`
    appendUser(session, original, { kind: 'skill-invocation', name: 'local' })
    finish(session, 1)
    session.append('turn/start', { turn: 2 })
    finish(session, 2)
    const active = session.append('turn/start', { turn: 3 })
    const agent = { id: session.id, session }
    let visible = true
    let content = original
    const tool = { output: { render: (_args, value) => [{ type: 'text', text: value.content }] } }
    const definition = { name: 'local', provider: 'test', invocation: { modelInvocable: true } }
    const fixture = {
      tools: { get: () => visible ? tool : undefined },
      workingDirectory: { get: () => cwd },
      skills: {
        async snapshot(options) {
          assert.equal(options.scope, agent)
          assert.equal(options.cwd, cwd)
          return { complete: true, skills: [definition] }
        },
        async get() { return { ...definition, content } },
      },
    }
    const reloaded = await reloadableColdSkills(fixture, agent, active.seq)
    assert.equal(reloaded.get('local'), original)
    content = original.replace('local instructions', 'edited instructions')
    const edited = await reloadableColdSkills(fixture, agent, active.seq)
    assert.equal(compactColdCacheSurface(session, { beforeSeq: active.seq, activeSkillContents: edited }).replaced.length, 0)
    visible = false
    assert.equal((await reloadableColdSkills(fixture, agent, active.seq)).size, 0)
  })
})

test('the normal Bot pre-step uses cold compaction only when archived history can be recalled', async t => {
  await jsonlSession(t, async (dsh, session, cwd) => {
    const home = join(cwd, 'momo')
    mkdirSync(home)
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['b1'],
      revision: 1,
      bots: { b1: { id: 'b1', sessionId: session.id, name: 'Builder', createdAt: 1, workDir: cwd, segments: [] } },
      rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
    }))
    const ctx = fakeContext()
    let canRecall = false
    ctx.tools.get = name => name === 'read_own_chat' && canRecall ? { name } : undefined
    ctx.sessions = { flush: value => dsh.sessions.flush(value) }
    ctx.workingDirectory = { get: () => cwd }
    const rt = createRuntime(ctx, { home })
    try {
      await rt.load()
      session.append('turn/start', { turn: 1 })
      const priorCatalog = appendUser(session, 'Old catalog entry. '.repeat(1500), {
        kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'old', description: 'Previous skill' }],
      })
      finish(session, 1)
      session.append('turn/start', { turn: 2 })
      appendUser(session, 'New catalog entry', {
        kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'new', description: 'Replacement skill' }],
      })
      session.append('assistant/message', {
        turn: 2, step: 1, stream: [], usage: { inputTokens: 4000, outputTokens: 12 },
        message: createAssistantMessage({ content: [{ type: 'text', text: 'Updated' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      }, { surfaceOp: 'append' })
      finish(session, 2)
      session.append('turn/start', { turn: 3 })
      const preStep = ctx.listeners.get('agent/pre-step').find(listener => /compactColdCacheSurface/.test(String(listener)))
      const agent = { id: session.id, session, inbox: { nextStep: [], nextTurn: [] } }
      const payload = { agent, step: 1, messages: [], modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } }
      await preStep(payload, async () => ({ kind: 'allow' }))
      assert.ok(session.surface.nodes.includes(priorCatalog.seq))
      canRecall = true
      await preStep(payload, async () => ({ kind: 'allow' }))
      assert.ok(!session.surface.nodes.includes(priorCatalog.seq))
      assert.equal(session.eventAt(priorCatalog.seq).data.content[0].text, 'Old catalog entry. '.repeat(1500))
      finish(session, 3)
    } finally {
      await ctx.dispose()
    }
  })
})

test('cache expiry requires repeated unchanged model requests that missed the prefix', () => {
  const events = []
  const session = { id: 'momo-cold-evidence', get seq() { return events.length }, eventAt: seq => events[seq] }
  const provider = 'momo-cold-evidence'
  const route = { provider, model: 'mock' }
  const base = Date.now() - 30 * 60_000
  const one = { role: 'user', content: [{ type: 'text', text: '1' }] }
  const first = { ...route, messages: [one] }
  const answer = (minutes, cacheReadTokens, options = first) => {
    const at = base + minutes * 60_000
    events.push({ type: 'step/start', time: at })
    noteSentRequest(session.id, options, { now: at, atSeq: events.length })
    events.push({
      type: 'assistant/message', time: at + 1000,
      data: { message: { source: route }, usage: { inputTokens: 10_000, cacheReadTokens } },
    })
    observeCacheRetention(session)
  }
  try {
    answer(0, 9000)
    answer(6, 0)
    assert.equal(isSessionPrefixWarm(session, { now: base + 20 * 60_000 }), true)
    answer(12, 0)
    assert.equal(isSessionPrefixWarm(session, { now: base + 13 * 60_000 }), true)
    assert.equal(isSessionPrefixWarm(session, { now: base + 20 * 60_000 }), false)
  } finally {
    releaseSentRequests(session.id)
  }
})
