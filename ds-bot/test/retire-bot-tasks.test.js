// MoMo retains per-Bot tasks and foreground handoff. Saved work must keep
// its task session, and old task sessions must stay private after deletion.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { TEAM_TOOLS, BACKGROUND_WAIT_MS } from '../src/host/constants.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
const disposers = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-task-compat-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (disposers.length > 0) {
    try { await disposers.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('MoMo background task compatibility', () => {
  it('keeps task tools beside team delegation and native shell jobs', () => {
    const taskTools = ['task_start', 'task_send', 'task_stop', 'task_list', 'task_read']
    for (const name of taskTools) {
      assert.equal(TEAM_TOOLS.includes(name), true, `${name} must remain in TEAM_TOOLS`)
    }
    assert.ok(TEAM_TOOLS.includes('delegate_work'))
    assert.ok(TEAM_TOOLS.includes('cancel_work'))
    assert.ok(TEAM_TOOLS.includes('note_bot'))
    assert.equal(BACKGROUND_WAIT_MS, 5_000)

    const home = makeHome('tools')
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    const names = rt.teamTools.map(tool => tool.name)
    for (const name of taskTools) {
      assert.equal(names.includes(name), true, `${name} must remain registered in rt.teamTools`)
    }
  })

  it('settles a stranded saved task without moving its chat or retiring unrelated delegation', async () => {
    const home = makeHome('legacy-upgrade')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: {
          id: 'main',
          name: 'Chief',
          sessionId: 'sess-main',
          createdAt: 1,
          segments: [],
          tasks: [
            { id: 't-active', title: 'Old running task', sessionId: 'sess-t-active', status: 'running', createdAt: 10, updatedAt: 10 },
            { id: 't-done', title: 'Old finished task', sessionId: 'sess-t-done', status: 'done', createdAt: 5, finishedAt: 8 },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Seed a legacy open `task:*` row in coordination.sqlite AND a live Bot-to-Bot delegation work
    // (which uses `logicalAddress: task:<exchangeId>` with a real request).
    const db = rt.coordDb
    db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    db.createWork({
      workId: 'task:t-active',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:t-active',
      sessionId: 'sess-t-active',
    })
    db.createWork({
      workId: 'ex-live-delegation',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:ex-live-delegation',
      sessionId: 'sess-main',
      title: 'Real multi-Bot delegation',
    })
    db.receiveMessage({
      workId: 'ex-live-delegation',
      kind: 'request',
      senderBotId: 'helper',
      bodyPreview: 'Please review PR',
    })

    const reports = []
    rt.deliver = async (input) => { reports.push(input) }
    await rt.reconcileTasksAfterRestart()

    const bot = rt.botOf('main')
    const interrupted = bot.tasks.find(t => t.id === 't-active')
    assert.equal(interrupted.status, 'interrupted')
    assert.equal(interrupted.sessionId, 'sess-t-active')
    assert.equal(rt.taskViewOf(bot).find(t => t.id === 't-active').status, 'interrupted')
    assert.equal(bot.tasks.find(t => t.id === 't-done').status, 'done')
    assert.equal(rt.chatOf(bot.id), 'sess-main')
    assert.ok(reports.some(report => report.taskId === 't-active' && report.role === 'task-report'))

    assert.equal(db.getWork('task:t-active').status, 'stopped')
    assert.notEqual(db.getWork('ex-live-delegation').status, 'stopped')
  })

  it('preserves legacy bot.tasks session IDs in state.privateArchives when deleting a private Bot (P0 regression)', async () => {
    const home = makeHome('private-delete')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'main',
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main', createdAt: 1, segments: [] },
        priv: {
          id: 'priv',
          name: 'Vault',
          private: true,
          sessionId: 'sess-priv',
          createdAt: 2,
          segments: [],
          tasks: [
            {
              id: 't-priv-1',
              title: 'Secret audit',
              from: 'sess-priv',
              sessionId: 'sess-priv-task-cur',
              status: 'completed',
              startedAt: 10,
              updatedAt: 20,
              segments: [{ sessionId: 'sess-priv-task-seg0', endedAt: 15 }],
            },
          ],
        },
      },
      rooms: {},
    }), 'utf8')

    const ctx = fakeContext()
    ctx.workspaceRegistry = { archivedSessionIds: new Set(), archiveSession: async () => {} }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    await rt.deleteBot('priv')

    const archive = (rt.state.privateArchives ?? []).find(entry => entry.id === 'priv')
    assert.ok(archive, 'deleted private Bot must keep a privateArchives entry')
    assert.ok(archive.sessionIds.includes('sess-priv-task-cur'), 'legacy task sessionId must remain protected in privateArchives')
    assert.ok(archive.sessionIds.includes('sess-priv-task-seg0'), 'legacy task segment sessionId must remain protected in privateArchives')
  })

  it('restores queued and paused peer work in its original background sessions', async () => {
    const home = makeHome('saved-handoffs')
    const cases = [
      { id: 'queued', sessionId: 'sess-queued', status: 'queued', hasMetadata: true },
      { id: 'paused', sessionId: 'sess-paused', status: 'needs_verification', hasMetadata: false },
    ]
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'caller',
      bots: {
        caller: { id: 'caller', name: 'Caller', sessionId: 'sess-caller', createdAt: 1 },
        worker: {
          id: 'worker', name: 'Worker', sessionId: 'sess-worker', createdAt: 2,
          tasks: cases.map(({ id, sessionId }) => ({
            id, sessionId, title: id, status: 'running', origin: 'bot-handoff',
            exchangeId: `ex-${id}`, from: 'sess-worker', startedAt: 10, updatedAt: 10,
          })),
        },
      },
      rooms: {},
    }), 'utf8')

    const savedDb = openCoordinationDb({ home })
    try {
      for (const { id, sessionId, status, hasMetadata } of cases) {
        const workId = `ex-${id}`
        savedDb.createWork({ workId, botId: 'worker', kind: 'task', logicalAddress: `task:${workId}`, sessionId, status })
        if (status === 'queued') {
          savedDb.receiveMessage({ workId, kind: 'request', dedupKey: `req-${id}`, senderBotId: 'caller', bodyPreview: `Goal ${id}`, wake: false })
        }
        if (hasMetadata) savedDb.updateApiMeta(workId, { taskId: id, origin: 'bot-handoff' })
      }
    } finally {
      savedDb.close()
    }

    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    // Inspect persisted recovery before dispatch claims the queued request.
    rt.kickScheduler = async () => {}
    await rt.adoptLiveWork()
    await rt.reconcileTasksAfterRestart()

    const db = rt.coordDb

    for (const { id, sessionId, status, hasMetadata } of cases) {
      const workId = `ex-${id}`
      const work = db.getWork(workId)
      assert.equal(work.sessionId, sessionId, 'a recovered delegation must never be rebound to the foreground')
      assert.equal(work.status, status)
      assert.equal(work.apiMeta?.taskId, hasMetadata ? id : undefined)
      assert.equal(db.listInbox(workId, { unreadOnly: true }).length, status === 'queued' ? 1 : 0)
      assert.equal(rt.taskOwners.get(sessionId)?.taskId, id)
      const task = rt.taskViewOf(rt.botOf('worker')).find(item => item.id === id)
      assert.equal(task.sessionId, sessionId)
      assert.equal(task.status, status === 'queued' ? 'running' : 'waiting_work')
    }
    assert.equal(rt.chatOf('worker'), 'sess-worker')
  })

  it('degrades user steer to queue during a hidden peer delegation turn and prevents steerWaiters wake (P1 regression)', async () => {
    const home = makeHome('steer-hidden-peer')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotId: 'chief',
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1, segments: [] },
      },
      rooms: {},
    }), 'utf8')

    const prompts = []
    const ctx = fakeContext()
    ctx.sessionController = {
      prompt: async (args) => { prompts.push(args) },
    }
    const rt = createRuntime(ctx, { home })
    disposers.push(() => ctx.dispose?.())
    await rt.load()

    // Simulate an active hidden peer delegation turn on Chief's chat session.
    rt.live.set('sess-chief', {
      turn: 1,
      info: { role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true },
      claimed: [{ role: 'request', fromId: 'helper', exchangeId: 'ex-hidden-1', hidden: true }],
    })
    assert.equal(rt.isHiddenBotWorkTurn('chief', rt.live.get('sess-chief').info), true)

    // User sends mode: 'steer' (e.g. IM /steer) -> must degrade cleanly to 'queue' so it never enters the hidden peer turn.
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'User private message' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].mode, 'queue', 'user steer must degrade to queue while hidden peer delegation runs')

    // Clear hidden peer turn -> normal foreground user turn still accepts mode: 'steer'.
    rt.live.set('sess-chief', { turn: 2, info: undefined, claimed: [] })
    await rt.sendUser({
      sessionId: 'chief',
      content: [{ type: 'text', text: 'Steer normal turn' }],
      mode: 'steer',
    })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].mode, 'steer')
  })
})
