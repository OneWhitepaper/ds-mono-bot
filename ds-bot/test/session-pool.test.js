import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import AttachmentStore from '@deepseek-ai/dsh-attachment-local'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { customRoute } from '../src/host/local-agents/engines.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')
// Tracks real unhashed SessionIds whose turn/end event has fired on each test host
// (LlmAdapter.stream receives a hashed sessionId, so seenPrompts keys are not raw SessionIds).
const completedTurnsByRoot = new WeakMap()

test('a new Agent session keeps its supplied published model after restarting before its first turn', async t => {
  const host = await createRealDshHost(t, { extraProviders: ['published-test'] })
  const { sessionId } = await host.rt.createManagedSession({ cwd: host.teamDir, initialModel: { provider: 'published-test', model: 'm1' } })
  const agent = await host.rt.resolveAgent(sessionId)
  assert.equal(agent.model.current().provider, 'published-test')
  await host.root.fiber.dispose()
  const reopened = await createRealDshHost(t, { extraProviders: ['published-test'], existingHome: host.home, existingRootDir: host.baseDir })
  assert.equal((await reopened.rt.resolveAgent(sessionId)).model.current().provider, 'published-test')
})

test('new Agent sessions adopt the selected route’s personal level and keep it across restart', async t => {
  const options = { extraProviders: ['published-test'], reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
  const host = await createRealDshHost(t, options)
  await host.rt.load()
  host.rt.momoCloudDefaultRef = () => 'published-test/m1'
  host.rt.momoModelPreferences = ref => ({ 'published-test/m1': { effort: 'high' }, 'pool-test/m1': { effort: 'low' } })[ref]

  const agentRecord = await host.rt.addAgent(undefined, host.workspace.id)
  const [publishedId] = agentRecord.sessions
  assert.deepEqual((await host.rt.resolveAgent(publishedId)).model.current(), { provider: 'published-test', model: 'm1', reasoningEffort: 'high' })

  host.rt.momoCloudDefaultRef = () => undefined
  const profileId = await host.rt.createAgentSession(agentRecord.id, host.workspace.id)
  assert.deepEqual((await host.rt.resolveAgent(profileId)).model.current(), { provider: 'pool-test', model: 'm1', reasoningEffort: 'low' })
  const switchId = await host.rt.createAgentSession(agentRecord.id, host.workspace.id)
  const switched = await host.rt.sessionControlsEndpoint('model', { sessionId: switchId, ref: 'published-test/m1' })
  assert.equal(switched.model.effort, 'high')
  assert.deepEqual(host.root.agentDefaultModel.currentSelection(), { provider: 'pool-test', model: 'm1' }, 'an inherited selection leaves the profile default alone')
  await host.root.agentDefaultModel.saveSelection({ provider: 'pool-test', model: 'm1', reasoningEffort: 'high' })
  const explicitId = await host.rt.createAgentSession(agentRecord.id, host.workspace.id)
  assert.deepEqual((await host.rt.resolveAgent(explicitId)).model.current(), { provider: 'pool-test', model: 'm1', reasoningEffort: 'high' })

  await host.root.fiber.dispose()
  const reopened = await createRealDshHost(t, { ...options, existingHome: host.home, existingRootDir: host.baseDir })
  await reopened.rt.load()
  assert.deepEqual((await reopened.rt.resolveAgent(publishedId)).model.current(), { provider: 'published-test', model: 'm1', reasoningEffort: 'high' })
  assert.deepEqual((await reopened.rt.resolveAgent(profileId)).model.current(), { provider: 'pool-test', model: 'm1', reasoningEffort: 'low' })
})

// Boots a real DSH host stack (JSONL persistence on disk, SQLite
// SessionQuery, WorkspaceRegistry, SessionTitle, AgentRegistry, AgentLoop,
// TypertRegistry, and the REAL SessionController Cordis Service).
async function createRealDshHost(t, {
  onStream,
  existingHome,
  existingRootDir,
  extraProviders = [],
  reasoning,
  withAttachments = false,
  withLocalAgent = false,
} = {}) {
  const baseDir = existingRootDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-pool-'))
  if (!existingRootDir) tempDirs.push(baseDir)
  const home = existingHome ?? join(baseDir, 'bot-home')
  const dshDir = join(baseDir, 'dsh')
  const teamDir = join(baseDir, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshDir, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshDir, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)

  const seenPrompts = new Map()
  const seenSystems = new Map()
  const completedTurns = new Set()
  root.on('session/event', (session, event) => {
    if (event?.type === 'turn/end' && typeof session?.id === 'string') completedTurns.add(session.id)
  })
  completedTurnsByRoot.set(root, completedTurns)

  class PoolTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [await this.resolveModel(provider, 'm1')]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: withAttachments ? ['text', 'image'] : ['text'], context: { contextWindow: 128_000 }, reasoning }
    }
    async *stream(options) {
      const history = options.messages.map(m => ({ role: m.role, text: textOf(m) }))
      const list = seenPrompts.get(options.sessionId) ?? []
      list.push(history)
      seenPrompts.set(options.sessionId, list)
      const sysText = options.messages.filter(m => m.role === 'system').map(textOf).join('\n')
      const sysList = seenSystems.get(options.sessionId) ?? []
      sysList.push(sysText)
      seenSystems.set(options.sessionId, sysList)
      onStream?.(options)

      const lastUser = options.messages.findLast(m => m.role === 'user')
      const lastText = textOf(lastUser)



      const reply = `Reply(${options.sessionId}): ${lastText.slice(-80)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['pool-test', ...extraProviders], new PoolTestAdapter())
  if (withLocalAgent) {
    const records = new Map()
    const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
    const adapter = new LocalAgentAdapter({
      rt: { ctx: root, warn() {} },
      customAgents: () => [{ id: 'edit-test', name: 'Edit CLI', command: 'x', args: [] }],
      findExecutable: path => path,
      spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
        ...spec, command: process.execPath, args: [fixture, '--record', join(baseDir, 'local-agent.jsonl')],
      }, { findExecutable: path => path }),
      record: id => records.get(id),
      saveRecord: (id, record) => { records.set(id, record) },
      presetFor: () => 'workspace-write',
      cwdFor: async () => teamDir,
      probeCwd: () => teamDir,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())
    root.llm.registerAdapter([customRoute('edit-test')], adapter)
  }
  await mountAgentLoopTestHarness(root)

  const defaultSelection = { provider: 'pool-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })
  root.provide('connection', {
    fetch: { register: () => () => {} },
    listen: () => () => {},
  })

  // Real TypertRegistry + minimal non-core providers required to mount the real
  // `@deepseek-ai/dsh-api-session-controller` Service.
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  if (withAttachments) {
    root.provide('commands', { list: () => [], registerFileReceiptResolver: () => () => {} })
    await root.plugin(AttachmentStore, { dshHome: dshDir })
    await root.plugin(FileUploads)
  } else {
    root.provide('attachments', {
      imageLimits: {
        maxImageBytes: 5_000_000,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 20_000_000,
        maxImagePixels: 16_000_000,
        maxImageDimension: 4096,
        mediaTypes: ['image/png'],
      },
      admitPromptContent: async content => content,
    })
    root.provide('fileUploads', {
      registerAgentResolver: () => () => {},
      resolve: () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    })
  }
  const activeSkills = new Map()
  root.provide('skills', {
    register: (skill) => {
      const list = activeSkills.get(skill.name) ?? []
      list.push(skill)
      activeSkills.set(skill.name, list)
      return () => {
        const cur = activeSkills.get(skill.name)
        if (!cur) return
        const idx = cur.indexOf(skill)
        if (idx >= 0) cur.splice(idx, 1)
        if (cur.length === 0) activeSkills.delete(skill.name)
      }
    },
  })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController)

  const workspace = await root.workspaceRegistry.resolveByPath(teamDir) ?? await root.workspaceRegistry.create(teamDir, 'DS Bot')

  const mountPlugin = async () => {
    let mountedRt
    const plugin = {
      name: 'ds-bot-test-wrapper',
      inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection'],
      apply(ctx) {
        mountedRt = createRuntime(ctx, {
          home,
          memory: false,
        })
      },
    }
    const mountedFiber = root.plugin(plugin)
    await settle(() => mountedRt !== undefined, 2000, 'runtime created')
    return { fiber: mountedFiber, rt: mountedRt }
  }

  const { fiber, rt } = await mountPlugin()
  t.after(async () => {
    await root.fiber.dispose()
  })

  return {
    root,
    fiber,
    rt,
    mountPlugin,
    home,
    baseDir,
    teamDir,
    workspace,
    seenPrompts,
    seenSystems,
    activeSkills,
  }
}

let nextReqId = 0
const sendUser = (root, sessionId, text) => root.sessionController.prompt({
  sessionId,
  content: [{ type: 'text', text }],
  requestId: `req-${++nextReqId}`,
}, new AbortController().signal)

const promptHistory = (seenPrompts) => [...seenPrompts.values()].flat()

const waitKickoffs = async (root, rt, _seenPrompts, sessionIds, label = 'kickoffs settled') => {
  const completedTurns = completedTurnsByRoot.get(root)
  await settle(
    () => rt.sessionPoolStats().activeLeases === 0
      && sessionIds.every(id => completedTurns?.has(id) === true)
      && sessionIds.every(id => (root.agents.get(id)?.status ?? 'idle') === 'idle'),
    5000,
    () => `${label}: activeLeases=${rt.sessionPoolStats().activeLeases} completed=${JSON.stringify([...(completedTurns ?? [])])} expected=${JSON.stringify(sessionIds)} statuses=${JSON.stringify(sessionIds.map(id => root.agents.get(id)?.status))}`,
  )
}

test('real DSH SessionController: cold reads (boot catchUp, capabilities, chatPage, roomChat, readSessionHeader/Seq/Folder/Inbox, stopChat) wake 0 Agents', async (t) => {
  const { root, rt, baseDir, home, seenPrompts } = await createRealDshHost(t, {
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Reader', role: 'Analyst', model: 'pool-test/m1' })
  const peer = await rt.createBot({ name: 'Peer', role: 'QA', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  const peerSid = rt.chatOf(peer.id)
  await waitKickoffs(root, rt, seenPrompts, [sid, peerSid])

  await sendUser(root, sid, 'Archive test line')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('Archive test line')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'turn completed',
  )
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'Review' })
  await settle(() => root.agents.list().every(a => a.status === 'idle'), 4000, 'all idle')

  await root.fiber.dispose()
  const { rt: coldRt, root: coldRoot } = await createRealDshHost(t, { existingHome: home, existingRootDir: baseDir })
  await coldRt.load()
  assert.equal(coldRoot.agents.list().length, 0)
  assert.equal(coldRoot.sessions.list().length, 0)

  // Exercise every cold-read & live-only path — NONE may wake any Agent!
  const header = await coldRt.readSessionHeader(sid)
  assert.equal(header?.id, sid)
  assert.ok(header?.cwd)

  const seq = await coldRt.readSessionSeq(sid)
  assert.ok(typeof seq === 'number' && seq > 1, `expected cold seq > 1, got ${seq}`)

  const folder = await coldRt.readSessionFolder(sid)
  assert.ok(typeof folder === 'string' && folder.length > 0)

  const inbox = await coldRt.readSessionInbox(sid)
  assert.equal(inbox?.live, false)
  assert.equal(inbox?.inboxPresent, true)

  const page = await coldRt.chatPage(bot.id)
  assert.ok(page.items.length > 0, 'chatPage returned persisted items cold')

  const roomPage = await coldRt.channelCall('room-chat', { roomId: room.id })
  assert.equal(roomPage.ok, true)

  const stopped = await coldRt.stopChat(bot.id)
  assert.equal(stopped, false)

  assert.equal(coldRoot.agents.list().length, 0, 'all cold reads woke 0 Agents')
  assert.equal(coldRoot.sessions.list().length, 0, 'all cold reads published 0 live Sessions')

  // Simulate a fresh restart on the same disk state with a Bot that has attached capabilities:
  // boot-time `capabilities` startup and `memory-review` catchUp must wake 0 dormant Bots.
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...coldRt.state,
    capabilities: {
      'skill-a': { kind: 'skill', name: 'skill-a', content: 'Be helpful.', updatedAt: 1 },
    },
    bots: {
      ...coldRt.state.bots,
      [bot.id]: { ...coldRt.state.bots[bot.id], capabilities: ['skill-a'] },
    },
  }))
  await coldRoot.fiber.dispose()

  const restarted = await createRealDshHost(t, {
    existingHome: home,
    existingRootDir: baseDir,
  })
  await restarted.rt.load()
  await delay(120)
  assert.equal(restarted.root.agents.list().length, 0, 'cold restart with Bot capabilities woke 0 dormant Bots')
  assert.equal(restarted.root.sessions.list().length, 0, 'cold restart published 0 live Sessions')
})

test('real DSH SessionController: workspace/session-archived yields outside registry lock and disposes archived handle without re-emitting api-session/added', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Disposable', role: 'Temp', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])
  assert.ok(root.agents.get(sid) !== undefined, 'agent is live before archive')

  const events = []
  let agentStillLiveDuringArchiveCallback = false
  root.on('workspace/session-archived', ({ sessionId }) => {
    if (sessionId === sid) agentStillLiveDuringArchiveCallback = root.agents.get(sid) !== undefined
  })
  root.on('api-session/removed', (id) => { if (id === sid) events.push({ type: 'removed', id }) })
  root.on('api-session/added', (summary) => { if (summary?.sessionId === sid) events.push({ type: 'added', summary }) })

  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  assert.equal(agentStillLiveDuringArchiveCallback, true, 'archived disposal yields asynchronously outside workspace/session-archived callback')
  await settle(
    () => root.agents.get(sid) === undefined && root.sessions.get(sid) === undefined,
    3000,
    'archived session immediately unloaded from V8 memory',
  )
  assert.equal(rt.sessionPoolStats().owned, 0)
  const removedIdx = events.findIndex(e => e.type === 'removed')
  assert.ok(removedIdx >= 0, 'archived unload emitted api-session/removed')
  assert.deepEqual(events.slice(removedIdx), [{ type: 'removed', id: sid }], 'archived unload does NOT re-emit api-session/added after api-session/removed')
})

test('real DSH SessionController: historical fork derives initial model route from the forked seed prefix, matching post-restart behavior (#3109)', async (t) => {
  const routedProviders = new Map()
  const trackRequests = (root) => {
    root.on('session/event', (session, ev) => {
      if (ev?.type !== 'request/header' || typeof session?.id !== 'string') return
      const provider = ev.data?.header?.config?.provider
      const list = routedProviders.get(session.id) ?? []
      list.push(provider)
      routedProviders.set(session.id, list)
    })
  }

  const host1 = await createRealDshHost(t, {
    extraProviders: ['pool-alt'],
  })
  trackRequests(host1.root)
  await host1.rt.load()
  // Create a plain managed session (no pre-turn model/selection event) and run its first turn
  // on default provider A (`pool-test`), so the first `turn/start` prefix has neither
  // `model/selection` nor `request/header`.
  const created = await host1.rt.createManagedSession({ cwd: host1.teamDir })
  const sourceSid = created.sessionId
  await sendUser(host1.root, sourceSid, 'first turn on default')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).includes('pool-test')
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    () => `source first turn on pool-test did not settle: ${JSON.stringify(routedProviders.get(sourceSid))}`,
  )

  // Switch the source session to provider B (`pool-alt`) and complete a turn there,
  // while keeping the host's profile default model on provider A (`pool-test`).
  await host1.root.sessionController.selectModel({ sessionId: sourceSid, provider: 'pool-alt', model: 'm1' })
  await host1.root.agentDefaultModel.saveSelection({ provider: 'pool-test', model: 'm1' })
  await sendUser(host1.root, sourceSid, 'turn on alt')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).includes('pool-alt')
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    () => `source turn on pool-alt did not settle: ${JSON.stringify(routedProviders.get(sourceSid))}`,
  )

  const observedBeforeBack = await host1.root.sessionQuery.observeSession(sourceSid)
  const firstTurnStart = observedBeforeBack.events.find(ev => ev.type === 'turn/start')
  const altTurnEnd = observedBeforeBack.events.findLast(ev => ev.type === 'turn/end')
  assert.ok(firstTurnStart !== undefined, 'source must contain an initial turn/start')
  assert.ok(altTurnEnd !== undefined, 'source must contain a completed turn on pool-alt')
  const earlyPrefix = observedBeforeBack.events.slice(0, firstTurnStart.seq + 1)
  assert.equal(
    earlyPrefix.some(ev => ev.type === 'model/selection' || ev.type === 'request/header'),
    false,
    'fixture check: early cut must have no recorded model/selection or request/header',
  )
  observedBeforeBack[Symbol.dispose]?.()

  // 1) While the source tail is currently on provider B (`pool-alt`), fork at the early
  // `turn/start` cut and immediately send: must route to default provider A (`pool-test`),
  // never leaking the later `pool-alt` selection from the source tail.
  const forkEarlyImmediate = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: firstTurnStart.seq })
  await sendUser(host1.root, forkEarlyImmediate.sessionId, 'first send on early fork')
  await settle(
    () => (routedProviders.get(forkEarlyImmediate.sessionId)?.length ?? 0) >= 1
      && host1.root.agents.get(forkEarlyImmediate.sessionId)?.status === 'idle',
    10_000,
    'early immediate fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkEarlyImmediate.sessionId)[0],
    'pool-test',
    'early fork without seed model record must route to default provider A',
  )

  // 2) Fork at the same early cut before host restart (sent only after restart below).
  const forkEarlyRestart = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: firstTurnStart.seq })

  // 3) Switch the source tail back to provider A (`pool-test`), then fork at the historical
  // `pool-alt` turn/end: the fork must honor the seeded `pool-alt` selection, not the later tail.
  await host1.root.sessionController.selectModel({ sessionId: sourceSid, provider: 'pool-test', model: 'm1' })
  await sendUser(host1.root, sourceSid, 'back to default')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).at(-1) === 'pool-test'
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    'source return turn on pool-test did not settle',
  )
  const forkMidAlt = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: altTurnEnd.seq })
  await sendUser(host1.root, forkMidAlt.sessionId, 'first send on alt fork')
  await settle(
    () => (routedProviders.get(forkMidAlt.sessionId)?.length ?? 0) >= 1
      && host1.root.agents.get(forkMidAlt.sessionId)?.status === 'idle',
    10_000,
    'mid-alt fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkMidAlt.sessionId)[0],
    'pool-alt',
    'historical fork at pool-alt cut must route to pool-alt from its seed',
  )

  await host1.root.fiber.dispose()

  const host2 = await createRealDshHost(t, {
    extraProviders: ['pool-alt'],
    existingHome: host1.home,
    existingRootDir: host1.baseDir,
  })
  trackRequests(host2.root)
  await host2.rt.load()
  await sendUser(host2.root, forkEarlyRestart.sessionId, 'first send after restart')
  await settle(
    () => (routedProviders.get(forkEarlyRestart.sessionId)?.length ?? 0) >= 1
      && host2.root.agents.get(forkEarlyRestart.sessionId)?.status === 'idle',
    10_000,
    'restarted early fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkEarlyRestart.sessionId)[0],
    'pool-test',
    'early fork resumed after restart must also route to default provider A',
  )
})

test('reply forks cut at a completed turn and discard inherited pending input', async (t) => {
  const { root, rt, workspace, seenPrompts, baseDir, home } = await createRealDshHost(t)
  await rt.load()
  const { id: agentId, sessions: [sourceId] } = await rt.addAgent(undefined, workspace.id)
  const first = 'first original message'
  const original = 'prompt answered before branching'
  const later = 'message queued before the prompt was answered'
  let entered = false
  const release = Promise.withResolvers()
  const stop = root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent.id === sourceId && payload.messages.some(message => textOf(message) === original)) {
      entered = true
      await release.promise
    }
    return next()
  })
  t.after(() => { release.resolve(); stop() })

  const source = root.agents.get(sourceId)
  await sendUser(root, sourceId, first)
  await source.whenIdle()
  await sendUser(root, sourceId, original)
  try {
    await settle(() => entered, 5000, 'chosen prompt reached pre-step before it was committed')
    await sendUser(root, sourceId, later)
  } finally {
    release.resolve()
  }
  await source.whenIdle()

  const readEvents = async sessionId => {
    const observation = await root.sessionQuery.observeSession(sessionId)
    try { return [...observation.events] } finally { observation[Symbol.dispose]?.() }
  }
  const title = '分支测试'
  await rt.renameAgentSession(agentId, sourceId, title)
  const sourceEvents = await readEvents(sourceId)
  const userEvents = sourceEvents.filter(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  assert.deepEqual(userEvents.map(event => textOf(event.data)), [first, original, later])
  const pending = sourceEvents.find(event => event.type === 'agent/inbox/spliced'
    && event.data.inserted.some(message => textOf(message) === later))
  const replyEnd = sourceEvents.find(event => event.type === 'turn/end' && event.seq > userEvents[1].seq)
  assert.ok(pending.seq < replyEnd.seq && replyEnd.seq < userEvents[2].seq, 'fixture leaves the later input in the inherited queue')

  const workspaceSessions = [...root.workspaceRegistry.get(workspace.id).sessionIds]
  const rejectedEdit = await rt.channelCall('session-fork', { sessionId: sourceId, beforeUserSeq: userEvents[1].seq })
  assert.equal(rejectedEdit.ok, false)
  assert.equal(rejectedEdit.error.code, 'session/edit-unavailable')
  const rejectedBoundary = await rt.channelCall('session-fork', { sessionId: sourceId, atSeq: userEvents[1].seq, settledAtReply: true })
  assert.equal(rejectedBoundary.ok, false)
  assert.equal(rejectedBoundary.error.message, 'This reply is no longer available to branch from')
  assert.deepEqual(root.workspaceRegistry.get(workspace.id).sessionIds, workspaceSessions)

  const forked = await rt.channelCall('session-fork', { sessionId: sourceId, atSeq: replyEnd.seq, settledAtReply: true })
  assert.equal(forked.ok, true, forked.error?.message)
  const { sessionId } = forked.value
  assert.equal(forked.value.title, '分支测试（2）')
  const child = root.agents.get(sessionId)
  assert.equal(child.session.header.cwd, source.session.header.cwd)
  assert.ok(root.workspaceRegistry.get(workspace.id).sessionIds.includes(sessionId))
  const prompt = 'first prompt sent in the new branch'
  await sendUser(root, sessionId, prompt)
  await child.whenIdle()
  const branchCalls = [...seenPrompts.values()].find(calls => calls.some(history => history.at(-1)?.text === prompt))
  assert.equal(branchCalls?.length, 1)
  assert.deepEqual(branchCalls[0].filter(row => row.role === 'user').map(row => row.text), [first, original, prompt])
  assert.match(branchCalls[0].filter(row => row.role === 'assistant').at(-1)?.text ?? '', /prompt answered before branching/)
  assert.deepEqual((await readEvents(sourceId)).map(event => event.seq), sourceEvents.map(event => event.seq))

  await root.fiber.dispose()
  const reopened = await createRealDshHost(t, { existingRootDir: baseDir, existingHome: home })
  const restoredSource = await reopened.rt.resolveAgent(sourceId)
  const restoredChild = await reopened.rt.resolveAgent(sessionId)
  assert.equal(reopened.root.sessionTitle.get(restoredSource.session)?.title, title)
  assert.equal(reopened.root.sessionTitle.get(restoredChild.session)?.title, '分支测试（2）')
})

test('editing an earlier Agent message keeps one visible session and runs only the corrected history', async t => {
  const host = await createRealDshHost(t, { extraProviders: ['pool-alt'] })
  const { root, rt, workspace, seenPrompts } = host
  await rt.load()
  const { id: agentId, sessions: [sessionId] } = await rt.addAgent(undefined, workspace.id)
  const source = await rt.resolveAgent(sessionId)
  await sendUser(root, sessionId, 'context before the edit')
  await source.whenIdle()
  await sendUser(root, sessionId, 'old question')
  await source.whenIdle()
  await sendUser(root, sessionId, 'later question')
  await source.whenIdle()
  await root.sessionController.selectModel({ sessionId, provider: 'pool-alt', model: 'm1' })
  await rt.renameAgentSession(agentId, sessionId, 'Original conversation')

  const observation = await root.sessionQuery.observeSession(sessionId)
  const seq = observation.events.find(event => event.type === 'user/message' && textOf(event.data) === 'old question').seq
  const inheritedEventCount = observation.events.slice(0, seq).findLast(event => event.type === 'turn/start').seq
  observation[Symbol.dispose]?.()
  const request = { executionId: sessionId, seq, text: 'corrected question', requestId: 'edit-request-1' }
  const result = await rt.editAgentMessage(sessionId, request)
  const { executionId } = result
  assert.deepEqual(result, { sessionId, executionId })
  assert.notEqual(executionId, sessionId)
  assert.deepEqual(rt.agentById(agentId).sessions, [sessionId])
  assert.equal(rt.agentExecutionOwner(executionId), sessionId)
  assert.equal(rt.activeAgentExecution(sessionId), executionId)
  assert.deepEqual(rt.getAgentConversationVersions(sessionId), [
    { executionId: sessionId }, { executionId, parentExecutionId: sessionId, beforeSeq: seq, inheritedEventCount },
  ])
  const child = await rt.resolveAgent(executionId)
  await child.whenIdle()
  assert.equal(child.session.header.cwd, source.session.header.cwd)
  assert.deepEqual(child.model.current(), { provider: 'pool-alt', model: 'm1' })
  const calls = [...seenPrompts.values()].find(list => list.some(history => history.some(row => row.text === 'corrected question')))
  assert.equal(calls?.length, 1)
  assert.deepEqual(calls[0].filter(row => row.role === 'user' || row.role === 'assistant')
    .filter(row => !row.text.startsWith('[model changed:')).map(row => [row.role, row.text.replace(/^Reply\([^)]*\): /, '')]),
  [['user', 'context before the edit'], ['assistant', 'context before the edit'], ['user', 'corrected question']])
  assert.deepEqual(child.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind),
    ['completed', 'completed'])
  assert.equal(root.sessionTitle.get(source.session)?.title, 'Original conversation')
  assert.deepEqual(await rt.editAgentMessage(sessionId, request), result)
  await assert.rejects(rt.editAgentMessage(sessionId, { ...request, text: 'other edit' }), { code: 'session/edit-conflict' })
  await assert.rejects(rt.editAgentMessage(sessionId, { ...request, requestId: 'another-edit' }), { code: 'session/edit-stale' })

  await root.fiber.dispose()
  const reopened = await createRealDshHost(t, { extraProviders: ['pool-alt'], existingHome: host.home, existingRootDir: host.baseDir })
  await reopened.rt.load()
  assert.equal(reopened.rt.activeAgentExecution(sessionId), executionId)
  assert.deepEqual(await reopened.rt.editAgentMessage(sessionId, request), result)
  assert.equal((await reopened.rt.resolveAgent(executionId)).model.current().provider, 'pool-alt')
})

test('editing the first Agent message keeps its image and its original uploaded file', async t => {
  const { root, rt, workspace } = await createRealDshHost(t, { withAttachments: true })
  await rt.load()
  const { sessions: [sessionId] } = await rt.addAgent(undefined, workspace.id)
  const bytes = Buffer.from('retained source document')
  const { receiptId } = await root.fileUploads.uploadStream({
    sessionId, name: 'document.txt', data: (async function* () { yield bytes })(),
  })
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII='
  await root.sessionController.prompt({
    sessionId,
    requestId: 'original-with-attachments',
    content: [
      { type: 'text', text: 'first draft' }, { type: 'file', receiptId },
      { type: 'image', name: 'picture.png', mediaType: 'image/png', data: image },
    ],
  }, AbortSignal.timeout(5000))
  const original = await rt.resolveAgent(sessionId)
  await original.whenIdle()
  const first = original.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source?.rpcId === 'original-with-attachments')
  assert.ok(first)
  const { executionId } = await rt.editAgentMessage(sessionId, { executionId: sessionId, seq: first.seq, text: 'first revision', requestId: 'with-attachments' })
  const edited = await rt.resolveAgent(executionId)
  await edited.whenIdle()
  assert.deepEqual(edited.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['completed'])
  const inputs = edited.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  assert.equal(inputs.length, 1)
  const blocks = inputs[0].data.content
  assert.deepEqual(blocks.map(block => block.type), ['text', 'file', 'image'])
  assert.equal(blocks[0].text, 'first revision')
  assert.equal(blocks[1].attachment.name, 'document.txt')
  const read = await Array.fromAsync(root.attachments.readFileStream(blocks[1].attachment))
  assert.deepEqual(Buffer.concat(read), bytes)
  assert.equal(blocks[2].attachment.attachmentId, first.data.content[2].attachment.attachmentId)
})

test('editing a steering message keeps the earlier work in the same Agent turn', async t => {
  let source
  let queued = false
  const { root, rt, workspace, seenPrompts } = await createRealDshHost(t, {
    onStream() {
      if (queued) return
      queued = true
      source.inbox.append('next-step', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'old steering' }],
      }))
    },
  })
  await rt.load()
  const { sessions: [sessionId] } = await rt.addAgent(undefined, workspace.id)
  source = await rt.resolveAgent(sessionId)
  await sendUser(root, sessionId, 'original opening')
  await source.whenIdle()
  const events = source.session.snapshotEvents()
  const seq = events.find(event => event.type === 'user/message' && textOf(event.data) === 'old steering').seq
  assert.equal(events.slice(0, seq).some(event => event.type === 'turn/end'), false)
  assert.ok(events.slice(0, seq).some(event => event.type === 'assistant/message'))

  const { executionId } = await rt.editAgentMessage(sessionId, {
    executionId: sessionId, seq, text: 'corrected steering', requestId: 'steering-edit',
  })
  const edited = await rt.resolveAgent(executionId)
  await edited.whenIdle()
  assert.equal(edited.session.inheritedEventCount, seq)
  const history = [...seenPrompts.values()].flat().find(messages => messages.some(row => row.text === 'corrected steering'))
  assert.deepEqual(history.filter(row => row.role === 'user').map(row => row.text), ['original opening', 'corrected steering'])
  assert.match(history.find(row => row.role === 'assistant')?.text ?? '', /original opening/)
})

test('a restart recovers an admitted edit without running its prompt a second time', async t => {
  const host = await createRealDshHost(t)
  const { root, rt, workspace } = host
  await rt.load()
  const { sessions: [sessionId] } = await rt.addAgent(undefined, workspace.id)
  const source = await rt.resolveAgent(sessionId)
  await sendUser(root, sessionId, 'first draft before restart')
  await source.whenIdle()
  const seq = source.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source?.kind === 'user').seq
  const confirm = rt.confirmAgentEditPrompt
  let physicalId
  rt.confirmAgentEditPrompt = async (delivered, requestId, executionId) => {
    const result = await confirm(delivered, requestId, executionId)
    assert.equal(result.durable, true)
    physicalId = executionId
    return { durable: false }
  }
  const request = { executionId: sessionId, seq, text: 'revise before restarting', requestId: 'restart-during-edit' }
  await assert.rejects(rt.editAgentMessage(sessionId, request), { code: 'session/edit-pending' })
  assert.equal(rt.activeAgentExecution(sessionId), sessionId)
  await (await rt.resolveAgent(physicalId)).whenIdle()
  await root.fiber.dispose()

  const reopened = await createRealDshHost(t, { existingHome: host.home, existingRootDir: host.baseDir })
  await reopened.rt.load()
  await settle(() => reopened.rt.activeAgentExecution(sessionId) === physicalId, 5000, 'edit resumes after startup')
  assert.deepEqual(await reopened.rt.editAgentMessage(sessionId, request), { sessionId, executionId: physicalId })
  assert.equal(reopened.seenPrompts.size, 0, 'restart recognized the already dispatched prompt')
  const observation = await reopened.root.sessionQuery.observeSession(physicalId)
  try {
    const prompts = observation.events.filter(event => event.type === 'user/message' && event.data.source?.kind === 'user')
    assert.deepEqual(prompts.map(event => textOf(event.data)), ['revise before restarting'])
  } finally {
    observation[Symbol.dispose]?.()
  }
})

test('editing an Agent using a local CLI opens a new CLI session with only the retained prefix', async t => {
  const { root, rt, workspace, baseDir } = await createRealDshHost(t, { withLocalAgent: true })
  await rt.load()
  const { sessions: [sessionId] } = await rt.addAgent(undefined, workspace.id)
  const source = await rt.resolveAgent(sessionId)
  await root.sessionController.selectModel({ sessionId, provider: customRoute('edit-test'), model: 'default' })
  for (const text of ['retained prefix context', 'obsolete original request', 'obsolete later request']) {
    await sendUser(root, sessionId, text)
    await source.whenIdle()
  }
  assert.ok(source.session.snapshotEvents().some(event => event.type === 'assistant/message'), JSON.stringify(source.session.snapshotEvents().filter(event => /end|error/u.test(event.type)).map(event => event.data?.reason)))
  const seq = source.session.snapshotEvents().find(event => event.type === 'user/message' && textOf(event.data) === 'obsolete original request').seq
  const result = await rt.editAgentMessage(sessionId, { executionId: sessionId, seq, text: 'corrected CLI request', requestId: 'cli-edit' })
  await (await rt.resolveAgent(result.executionId)).whenIdle()
  const requests = readFileSync(join(baseDir, 'local-agent.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const prompts = requests.filter(request => request.method === 'session/prompt')
  assert.equal(prompts.length, 4)
  assert.notEqual(prompts[3].params.sessionId, prompts[2].params.sessionId)
  assert.equal(requests.some(request => request.method === 'session/load'), false)
  const replay = JSON.stringify(prompts[3].params.prompt)
  assert.match(replay, /retained prefix context/u)
  assert.match(replay, /corrected CLI request/u)
  assert.doesNotMatch(replay, /obsolete (original|later) request/u)
})
