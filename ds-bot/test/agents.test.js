import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { CATALOG_PACK_TOOLS, GROUP_ONLY_TOOLS, TEAM_TOOLS, VAULT_SHELL_TOOL, WATCH_TOOLS } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'
import { installAgentForks } from '../src/client/agent-fork.js'
import { agentSessionMenuState } from '../src/host/agents.js'

const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }

// Enough of the dsh services for the roster and the agents module; tool restrict
// calls and archived Sessions are recorded for the assertions.
let rt
function start(team, { config = {}, lock } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-agents-'))
  if (team !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (lock !== undefined) writeFileSync(join(home, 'state.lock'), JSON.stringify(lock))
  const ctx = fakeContext()
  const workspaces = new Map()
  const created = []
  const archived = []
  const failArchive = { on: false }
  // Session id -> the id a WorkspaceUnknownSessionError names (usually itself):
  // the Session a third-party manager permanently deleted.
  const missing = new Map()
  const restricted = []
  const scoped = []
  const renamed = []
  let sessions = 0
  ctx.tools.schemas = () => [...TEAM_TOOLS, 'read', 'write'].map(name => ({ name }))
  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(workspace => workspace.path === path),
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId) => {
        if (missing.has(sessionId)) {
          throw Object.assign(
            new Error(`cannot archive session '${missing.get(sessionId)}': live sessions and session persistence hold no such session`),
            { name: 'WorkspaceUnknownSessionError', sessionId: missing.get(sessionId) },
          )
        }
        if (failArchive.on) throw new Error('session is running')
        archived.push(sessionId)
      },
    },
    sessionController: {
      create: async (options) => {
        created.push(options)
        return { sessionId: `s${++sessions}` }
      },
      resolveAgent: async (sessionId) => {
        const agent = {
          session: { id: sessionId },
          ctx: {
            tools: {
              register: (tool) => { scoped.push({ sessionId, name: tool.name }); return () => {} },
              restrict: (filter) => { restricted.push({ sessionId, filter }); return () => {} },
            },
            effect: execute => execute(),
          },
          followup() {},
        }
        return { agent }
      },
      selectModel: async () => {},
    },
    sessionTitle: { rename: async (session, title) => { renamed.push({ id: session.id, title }) } },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const createdAgents = payload => (ctx.listeners.get('agent/created') ?? []).map(listener => listener(payload))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, stop, home, created, archived, failArchive, missing, restricted, scoped, renamed, createdAgents, ctx, rt }
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 2,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('add-agent creates one record with a first Session in the MoMo bot workspace', async (t) => {
  const { call, stop, created } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal(agent.name, 'MoMo agent')
  assert.equal(agent.sessions.length, 1)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents.map(entry => entry.id), [agent.id])
  // The Session was created in the workspace the Bots live in.
  const workspaceId = view.workspaceId
  assert.equal(created.at(-1).workspaceId, workspaceId)
})

for (const [savedName, publicName] of [['DSH Agent', 'MoMo agent'], ['Research desk', 'Research desk']]) {
  test(`agent state projects ${savedName} as ${publicName} without changing the saved record`, async (t) => {
    const agent = { id: 'a1', name: savedName, sessions: ['s1'], createdAt: 5 }
    const { call, stop, home } = start({ ...TEAM, agents: { [agent.id]: agent } })
    t.after(stop)
    const view = (await call('state', {})).value
    assert.deepEqual(view.agents, [{ ...agent, name: publicName }])
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents[agent.id], agent)
  })
}

test('agent-chat pages the newest Session of MoMo agent and refuses an unknown one', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  const pages = []
  ctx.sessionController.page = async (query) => { pages.push(query); return { records: [], hasMore: false } }
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  const page = (await call('agent-chat', { agentId: agent.id })).value
  assert.equal(page.sessionId, second.sessionId)
  assert.deepEqual(page.items, [])
  assert.equal(page.cursor, null)
  assert.equal(pages.at(-1).address.sessionId, second.sessionId)
  await call('agent-archive', { agentId: agent.id, sessionId: agent.sessions[0] })
  await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })
  const empty = (await call('agent-chat', { agentId: agent.id })).value
  assert.equal(empty.sessionId, undefined)
  assert.deepEqual(empty.items, [])
  const missing = await call('agent-chat', { agentId: 'nope' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bot/not-found')
})

test('a running DSH Agent shows in the work view, and stop-agent cancels its turn', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal((await call('stop-agent', { agentId: agent.id })).value, false)
  const cancels = []
  rt.resolveAgent = async sessionId => ({ cancel: reason => cancels.push([sessionId, reason.kind]) })
  const emit = async event => { for (const listener of ctx.listeners.get('session/event') ?? []) await listener({ id: agent.sessions[0] }, event) }
  await emit({ type: 'turn/start', time: 5, data: { turn: 1 } })
  assert.equal((await call('state', {})).value.work.agents[agent.id].since, 5)
  assert.equal((await call('stop-agent', { agentId: agent.id })).value, true)
  assert.deepEqual(cancels, [[agent.sessions[0], 'user']])
  await emit({ type: 'turn/end', data: { turn: 1 } })
  assert.deepEqual(rt.agentWorkView(), {})
})

test('a team holds at most one MoMo agent', async (t) => {
  const { call, stop } = start(TEAM)
  t.after(stop)
  await call('state', {})
  assert.equal((await call('add-agent')).ok, true)
  const again = await call('add-agent')
  assert.equal(again.ok, false)
  assert.equal(again.error.message, 'The team already has a MoMo agent')
})

test('agent-session appends Sessions; agent-archive removes one and archives it', async (t) => {
  const { call, stop, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal((await call('state', {})).value.agents[0].sessions.length, 2)
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents[0].sessions, agent.sessions)
  assert.deepEqual(archived, [second.sessionId])
})

test('a failed archive keeps the Session in the Agent and answers with the error', async (t) => {
  const { call, stop, archived, failArchive } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  failArchive.on = true
  const failed = await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })
  assert.equal(failed.ok, false)
  // The Session stays with the Agent, so the restriction and the retry stay.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.deepEqual(archived, [])
  failArchive.on = false
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
})

test('agent-archive clears a Session another plugin deleted outright', async (t) => {
  const { call, stop, archived, missing } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  // The Session body is gone: only its id is left in the Agent's list.
  missing.set(second.sessionId, second.sessionId)
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: second.sessionId })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  assert.deepEqual(archived, [], 'nothing was archived: the Session was already gone')
  // A miss that names another Session is not this Session's definite miss.
  const third = (await call('agent-session', { agentId: agent.id })).value
  missing.set(third.sessionId, 'someone-else')
  const failed = await call('agent-archive', { agentId: agent.id, sessionId: third.sessionId })
  assert.equal(failed.ok, false)
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [...agent.sessions, third.sessionId])
})

test('remove-agent drops a Session deleted outright and removes the Agent', async (t) => {
  const { call, stop, archived, missing } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  missing.set(second.sessionId, second.sessionId)
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents, [])
  assert.deepEqual(archived, [agent.sessions[0]])
})

test('a permanent-delete notification drops the reference, once, and it stays gone', async (t) => {
  const { call, stop, home, ctx } = start(TEAM)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  // The same notification again, and one naming no Agent Session, change nothing.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 'not-in-any-agent' })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, agent.sessions)
  // The reference must not come back on a restart.
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  await stop()
  const again = start(JSON.parse(saved))
  t.after(again.stop)
  assert.deepEqual((await again.call('state', {})).value.agents[0].sessions, agent.sessions)
})

test('a failed save keeps the reference and its Agent index for a retry', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { call, stop, home, ctx, rt } = start(TEAM)
  t.after(async () => { chmodSync(home, 0o700); await stop() })
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal(rt.agentOf(second.sessionId)?.id, agent.id)
  // A write that cannot land, as when the disk is full or the team moved to another
  // host. The save rebuilds the Agent index before it writes, so the failure leaves
  // the Session unindexed unless the listener rebuilds it with the reference.
  chmodSync(home, 0o500)
  try {
    await assert.rejects(
      ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId }),
      /EACCES|EPERM|permission denied/i,
    )
  } finally {
    chmodSync(home, 0o700)
  }
  // The reference is back in the list, and windows still see it as the Agent's own.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.equal(rt.agentOf(second.sessionId)?.id, agent.id)
  // Once a write can land, the same notice clears the reference and its index entry.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId })
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0]])
  assert.equal(rt.agentOf(second.sessionId), undefined)
})

test('a read-only host ignores unrelated delete notices and refuses owned ones', async (t) => {
  // Another dsh host holds state.lock before this host even starts or loads state.json.
  const { call, stop, ctx, rt } = start(
    { ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s1'], createdAt: 1 } } },
    { lock: { pid: process.ppid, host: hostname(), token: 'other' } },
  )
  t.after(stop)
  // Deleting an unrelated non-Agent Session must not throw a read-only error.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 'not-in-any-agent' })
  assert.equal(typeof rt.readOnly(), 'string')
  // Deleting an owned Agent Session still refuses to write and leaves the reference intact.
  await assert.rejects(
    ctx.emitAsync('session-manager/session-deleted', { sessionId: 's1' }),
    /another dsh|read-only/i,
  )
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, ['s1'])
  assert.equal(rt.agentOf('s1')?.id, 'a1')
})

test('agent-rename retitles an owned Session and refuses others', async (t) => {
  const { call, stop, renamed } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: agent.sessions[0], title: '  Scratch  ' })).ok, true)
  assert.deepEqual(renamed.at(-1), { id: agent.sessions[0], title: 'Scratch' })
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: agent.sessions[0], title: '   ' })).ok, false)
  // A Bot's Session cannot be renamed through the agent endpoint.
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId: 'm1', title: 'x' })).ok, false)
})

test('agent-rename invalidates classic session metadata before the next list response', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sessionId] = agent.sessions
  let title = 'Original title'
  let reads = 0
  ctx.sessionController.list = async () => {
    reads++
    return { items: [{ sessionId, projections: { values: { title } } }] }
  }
  ctx.sessionTitle.rename = async (session, nextTitle) => {
    title = nextTitle
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      await listener(session, { type: 'session/title', seq: 1, data: { title } })
    }
  }
  assert.equal((await call('engine-classic-sessions')).value.sessions[0].title, 'Original title')
  assert.equal((await call('engine-classic-sessions')).value.sessions[0].title, 'Original title')
  assert.equal(reads, 1)
  assert.equal((await call('agent-rename', { agentId: agent.id, sessionId, title: 'New title' })).ok, true)
  assert.equal((await call('engine-classic-sessions')).value.sessions[0].title, 'New title')
  assert.equal(reads, 2)
})

test('agent-session-pin uses Harness pin state and rejects unowned, archived, and invalid targets', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const sessionId = agent.sessions[0]
  const calls = []
  ctx.workspaceRegistry.pinnedSessionIds = ['other-plugin']
  ctx.workspaceRegistry.archivedSessionIds = []
  ctx.workspaceRegistry.pinSession = async (id) => {
    calls.push(['pin', id])
    ctx.workspaceRegistry.pinnedSessionIds.unshift(id)
  }
  ctx.workspaceRegistry.unpinSession = async (id) => {
    calls.push(['unpin', id])
    ctx.workspaceRegistry.pinnedSessionIds = ctx.workspaceRegistry.pinnedSessionIds.filter(item => item !== id)
  }
  assert.deepEqual((await call('agent-session-pin', { sessionId, pinned: true })).value, { pinnedSessionIds: [sessionId] })
  assert.deepEqual((await call('engine-classic-sessions')).value.pinnedSessionIds, [sessionId])
  assert.deepEqual((await call('agent-session-pin', { sessionId, pinned: false })).value, { pinnedSessionIds: [] })
  for (const payload of [{ sessionId: 'm1', pinned: true }, { sessionId: 'unknown', pinned: true }, { sessionId, pinned: 'true' }]) {
    assert.equal((await call('agent-session-pin', payload)).ok, false)
  }
  ctx.workspaceRegistry.archivedSessionIds.push(sessionId)
  assert.equal((await call('agent-session-pin', { sessionId, pinned: true })).ok, false)
  assert.deepEqual(calls, [['pin', sessionId], ['unpin', sessionId]])
})

test('agent-session-unread shares Harness records, preserves newer completions, and closes baseline followers', async (t) => {
  const { call, stop, ctx, rt } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const sessionId = agent.sessions[0]
  const records = [
    { sessionId, completedTurn: 4, readTurn: 4, manualUnread: false },
    { sessionId: 'm1', completedTurn: 2, readTurn: 0, manualUnread: true },
  ]
  const marks = []
  let opened = 0
  let closed = 0
  let completionDuringMark = false
  ctx.sessionStatus = {
    async *follow(signal) {
      opened++
      try { yield { type: 'baseline', items: records.map(record => ({ ...record })) } }
      finally { assert.equal(signal.aborted, true); closed++ }
    },
    async mark(id, action) {
      marks.push([id, action])
      const record = records.find(item => item.sessionId === id)
      if (completionDuringMark) record.completedTurn++
      if (action.type !== 'acknowledge') record.manualUnread = action.type === 'unread'
      if (action.type !== 'unread') record.readTurn = Math.max(record.readTurn, Math.min(action.throughTurn, record.completedTurn))
    },
  }
  const marked = (await call('agent-session-unread', { sessionId, unread: true })).value
  assert.deepEqual(marked.unreadSessionIds, [sessionId])
  assert.deepEqual(marked.sessionReadStates, [{ sessionId, completedTurn: 4, readTurn: 4, manualUnread: true }])
  assert.deepEqual((await call('engine-classic-sessions')).value.unreadSessionIds, [sessionId])
  assert.deepEqual((await call('agent-session-unread', { sessionId, unread: false, throughTurn: 4, preserveManual: true })).value.unreadSessionIds, [sessionId])
  assert.deepEqual((await call('agent-session-unread', { sessionId, unread: false })).value.unreadSessionIds, [])
  completionDuringMark = true
  assert.deepEqual((await call('agent-session-unread', { sessionId, unread: false })).value.unreadSessionIds, [sessionId])
  for (const payload of [{ sessionId: 'm1', unread: true }, { sessionId: 'unknown', unread: false }, { sessionId, unread: 'false' },
    { sessionId, unread: false, throughTurn: -1 }, { sessionId, unread: false, preserveManual: 'true' }]) {
    assert.equal((await call('agent-session-unread', payload)).ok, false)
  }
  assert.deepEqual(marks, [
    [sessionId, { type: 'unread' }],
    [sessionId, { type: 'acknowledge', throughTurn: 4 }],
    [sessionId, { type: 'read', throughTurn: 4 }],
    [sessionId, { type: 'read', throughTurn: 4 }],
  ])
  ctx.workspaceRegistry.archivedSessionIds = [sessionId]
  assert.deepEqual((await agentSessionMenuState(rt)).unreadSessionIds, [])
  assert.equal((await call('agent-session-unread', { sessionId, unread: true })).ok, false)
  assert.equal(opened, closed)
})

test('Agent menu mutations leave unsupported Harness services and read-only windows untouched', async (t) => {
  const { call, stop, ctx, rt } = start({ ...TEAM, agents: { a1: { id: 'a1', sessions: ['s1'] } } })
  t.after(stop)
  await call('state', {})
  assert.equal((await call('agent-session-pin', { sessionId: 's1', pinned: true })).ok, false)
  assert.equal((await call('agent-session-unread', { sessionId: 's1', unread: true })).ok, false)
  assert.equal((await agentSessionMenuState(rt)).sessionUnreadAvailable, false)
  let mutations = 0
  ctx.workspaceRegistry.pinSession = async () => { mutations++ }
  ctx.sessionStatus = { mark: async () => { mutations++ }, follow: async function* () { yield { type: 'baseline', items: [] } } }
  rt.readOnly = () => 'Another dsh holds this team'
  for (const endpoint of ['agent-session-pin', 'agent-session-unread']) {
    const result = await call(endpoint, { sessionId: 's1', pinned: true, unread: true })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bot/read-only')
  }
  assert.equal(mutations, 0)
})

test('remove-agent keeps the Agent with the Sessions it could not archive', async (t) => {
  const { call, stop, archived, failArchive } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  failArchive.on = true
  const failed = await call('remove-agent', { agentId: agent.id })
  assert.equal(failed.ok, false)
  // Nothing archived, so the Agent stays whole; the retry then removes it.
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [agent.sessions[0], second.sessionId])
  assert.deepEqual(archived, [])
  failArchive.on = false
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.equal((await call('state', {})).value.agents.length, 0)
})

test('remove-agent archives every Session and drops the record', async (t) => {
  const { call, stop, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal((await call('remove-agent', { agentId: agent.id })).ok, true)
  assert.deepEqual((await call('state', {})).value.agents, [])
  assert.deepEqual([...archived].sort(), [agent.sessions[0], second.sessionId].sort())
})

test('agents survive a state reload', async (t) => {
  const { call, stop, home } = start(TEAM)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // Restart on the saved file: the agent record is adopted, not lost.
  const saved = readFileSync(join(home, 'state.json'), 'utf8')
  await stop()
  const again = start(JSON.parse(saved))
  t.after(again.stop)
  const view = (await again.call('state', {})).value
  assert.deepEqual(view.agents.map(entry => entry.id), [agent.id])
})

test('a fork without a parent is adopted through the Bot API and survives a restart', async (t) => {
  const env = start(TEAM)
  let fix
  let again
  t.after(async () => { await fix?.dispose(); await again?.stop() })
  await env.call('state', {})
  const agent = (await env.call('add-agent')).value
  let view = (await env.call('state', {})).value
  const sessions = {
    list: { getSnapshot: () => ({ byId: { fork: { id: 'fork', blank: false } } }) },
    fork: async (options) => { options.onCreated?.('fork'); return 'fork' },
  }
  fix = installAgentForks({
    sessions, pending: new Map(),
    ownerOf: id => view.agents.find(entry => entry.sessions.includes(id))?.id,
    hasAgent: id => view.agents.some(entry => entry.id === id),
    ready: async () => {},
    adopt: async (agentId, sessionId) => {
      const response = await env.call('agent-adopt', { agentId, sessionId })
      assert.equal(response.ok, true)
    },
    refresh: async () => { view = (await env.call('state', {})).value },
    report: error => { throw error },
  })
  assert.equal(await sessions.fork({ sessionId: agent.sessions[0] }), 'fork')
  assert.ok(view.agents[0].sessions.includes('fork'))
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.ok(saved.agents[agent.id].sessions.includes('fork'))
  await fix.dispose()
  await env.stop()
  again = start(saved)
  const restarted = (await again.call('state', {})).value
  assert.ok(restarted.agents[0].sessions.includes('fork'))
})

test('a corrupt agents field resets instead of crashing the view', async (t) => {
  const { call, stop } = start({ ...TEAM, agents: 'junk' })
  t.after(stop)
  const view = (await call('state', {})).value
  assert.deepEqual(view.agents, [])
})

test('TEAM_TOOLS names exactly the tools ds-bot defines for Bot sessions', async (t) => {
  // Enable the desktop-only browser tools without starting Electron.
  const previousAppFlag = process.env.DS_BOT_APP
  process.env.DS_BOT_APP = '1'
  t.after(() => {
    if (previousAppFlag === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = previousAppFlag
  })
  const { stop } = start(TEAM, { config: { browser: true } })
  t.after(stop)
  assert.deepEqual(rt.teamTools.map(d => d.name).sort(), [...TEAM_TOOLS].filter(name => name !== 'read_document').sort())
})

test('agent-session honors a known workspace and falls back to the team workspace', async (t) => {
  const { call, stop, created, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // An unknown workspace id falls back; a real one is used as given.
  await call('agent-session', { agentId: agent.id, workspaceId: 'nope' })
  assert.equal(created.at(-1).workspaceId, (await call('state', {})).value.workspaceId)
  const other = await ctx.workspaceRegistry.create('/tmp/elsewhere')
  await call('agent-session', { agentId: agent.id, workspaceId: other.id })
  assert.equal(created.at(-1).workspaceId, other.id)
})

test('agent-adopt takes an unowned Session and refuses team-owned ones', async (t) => {
  const { call, stop, restricted, scoped } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  // A plain root Session (the workspace picker's blank, or a fork) joins the Agent.
  const adopted = (await call('agent-adopt', { agentId: agent.id, sessionId: 'fresh' })).value
  assert.equal(adopted.sessionId, 'fresh')
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [...agent.sessions, 'fresh'])
  // The team tools live on Bot scopes only, so the adopted Session needs no mask.
  assert.equal(restricted.length, 0)
  assert.equal(scoped.some(entry => entry.sessionId === 'fresh'), false)
  // Adopting again is a no-op.
  assert.equal((await call('agent-adopt', { agentId: agent.id, sessionId: 'fresh' })).ok, true)
  // A Bot's Session and an unknown Agent are refused.
  assert.equal((await call('agent-adopt', { agentId: agent.id, sessionId: 'm1' })).ok, false)
  assert.equal((await call('agent-adopt', { agentId: 'none', sessionId: 'fresh2' })).error.message, 'Unknown MoMo agent')
})

test('a Bot Session gets the team tools in its own scope; a DSH Agent Session gets none', async (t) => {
  const { call, stop, restricted, scoped, createdAgents } = start(TEAM)
  t.after(stop)
  await call('state', {})
  // A Bot resolving its agent gets every team tool scoped to it and no mask.
  createdAgents({
    agent: {
      session: { id: 'm1' },
      ctx: {
        tools: {
          register: tool => { scoped.push({ sessionId: 'm1', name: tool.name }) },
          restrict: filter => { restricted.push({ sessionId: 'm1', filter }) },
        },
        effect: execute => execute(),
      },
    },
  })
  await flush()
  // Main Bot m1 in a team with no groups and no catalog packs omits group-only tools
  // (keeping create_group), delete_group, group_relay, and catalog pack tools.
  const prunedForGrouplessMain = new Set(['read_browser', 'open_browser', 'read_document', 'open_document', 'schedule_script', 'group_relay', 'delete_group', VAULT_SHELL_TOOL, ...GROUP_ONLY_TOOLS, ...CATALOG_PACK_TOOLS, ...WATCH_TOOLS])
  assert.deepEqual(scoped.filter(entry => entry.sessionId === 'm1').map(entry => entry.name).sort(),
    [...TEAM_TOOLS.filter(name => !prunedForGrouplessMain.has(name)), 'capability_install', 'capability_install_status'].sort())
  assert.equal(restricted.length, 0)
  // Ordinary Agent sessions get the common installer, while team tools remain Bot-only.
  const agent = (await call('add-agent')).value
  createdAgents({
    agent: {
      session: { id: agent.sessions[0] },
      ctx: {
        tools: {
          register: tool => { scoped.push({ sessionId: agent.sessions[0], name: tool.name }) },
          restrict: filter => { restricted.push({ sessionId: agent.sessions[0], filter }) },
        },
        effect: execute => execute(),
      },
    },
  })
  await flush()
  assert.equal(restricted.length, 0)
  assert.deepEqual(scoped.filter(entry => entry.sessionId === agent.sessions[0]).map(entry => entry.name).sort(), ['capability_install', 'capability_install_status'])
})

test('granting and revoking Watch access updates the current shared main chat tools only', async t => {
  const team = structuredClone(TEAM)
  team.bots.m1.conversations = [{ id: 'review', sessionId: 'review-session', title: 'Review' }]
  team.bots.m2 = { id: 'm2', sessionId: 'm2', name: 'Other', role: '', instructions: '', createdAt: 2 }
  const { call, stop, createdAgents } = start(team)
  t.after(stop)
  await call('state', {})
  const registrations = new Map()
  for (const id of ['m1', 'm2', 'review-session']) {
    const names = new Set()
    registrations.set(id, names)
    await Promise.all(createdAgents({ agent: { session: { id }, ctx: {
      effect: execute => execute(),
      tools: { register: tool => { names.add(tool.name); return () => names.delete(tool.name) } },
    } } }))
  }
  const available = id => WATCH_TOOLS.filter(name => registrations.get(id).has(name))
  assert.deepEqual(available('m1'), [])
  await rt.watchEndpoint('watch-bot-access', { botId: 'm1', allowed: true })
  assert.deepEqual(available('m1'), WATCH_TOOLS)
  assert.deepEqual(available('m2'), [])
  assert.deepEqual(available('review-session'), [])
  await rt.watchEndpoint('watch-bot-access', { botId: 'm1', allowed: false })
  assert.deepEqual(available('m1'), [])
})

test('session-fork forks a Classic agent session, adopts it into the agent, and agent-session honors explicit workDir', async (t) => {
  const { call, stop, ctx, created } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const sourceId = agent.sessions[0]

  const forkCalls = []
  ctx.sessionController.fork = async (opts) => {
    forkCalls.push(opts)
    return { sessionId: `forked-${forkCalls.length}` }
  }

  const forked = await call('session-fork', { sessionId: sourceId, atSeq: 5 })
  assert.equal(forked.ok, true)
  assert.equal(forked.value.sessionId, 'forked-1')
  assert.equal(forked.value.agentId, agent.id)
  assert.deepEqual(forkCalls[0], { sessionId: sourceId, atSeq: 5 })
  assert.ok((await call('state', {})).value.agents[0].sessions.includes('forked-1'))

  // Refuses forking a Bot session or unknown session.
  assert.equal((await call('session-fork', { sessionId: 'm1' })).ok, false)
  assert.equal((await call('session-fork', { sessionId: 'missing' })).ok, false)

  // Explicit workDir on agent-session registers or reuses a workspace at that folder.
  const customDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-classic-custom-dir-')))
  t.after(() => rmSync(customDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const withDir = await call('agent-session', { agentId: agent.id, workDir: customDir })
  assert.equal(withDir.ok, true)
  const lastCreated = created.at(-1)
  const resolvedPath = lastCreated.cwd ?? ctx.workspaceRegistry.get(lastCreated.workspaceId)?.path
  assert.equal(resolvedPath, customDir)
})

test('session forks use the current title and share a durable numbering sequence with archived siblings', async (t) => {
  const { call, stop, ctx, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sourceId] = agent.sessions
  const titles = new Map([[sourceId, '分支测试']])
  ctx.sessionController.list = async () => ({ items: [...titles].filter(([id]) => !archived.includes(id))
    .map(([id, title]) => ({ id, projections: { values: { title: id === sourceId ? '你好' : title } } })) })
  ctx.sessionQuery = {
    readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: { title: { title: titles.get(sessionId) } } })),
  }
  let forks = 0
  ctx.sessionController.fork = async () => {
    const sessionId = `forked-${++forks}`
    titles.set(sessionId, '你好')
    return { sessionId }
  }
  const flushed = []
  ctx.sessions.flush = async session => { flushed.push(session.id); return true }
  ctx.sessionTitle.rename = async (session, title) => {
    titles.set(session.id, title)
    return { title, eventSeq: 42 }
  }

  const first = await call('session-fork', { sessionId: sourceId, atSeq: 5 })
  assert.deepEqual(first.value, { sessionId: 'forked-1', agentId: agent.id, title: '分支测试（2）', titleSeq: 42 })
  await call('agent-archive', { agentId: agent.id, sessionId: first.value.sessionId })
  titles.set('forked-1', '分支测试 (2)')
  const next = await Promise.all([
    call('session-fork', { sessionId: sourceId }),
    call('session-fork', { sessionId: sourceId }),
  ])
  assert.deepEqual(next.map(result => result.value.title).sort(), ['分支测试（3）', '分支测试（4）'])
  const fromSibling = await call('session-fork', { sessionId: next[0].value.sessionId })
  assert.equal(fromSibling.value.title, '分支测试（5）')
  assert.equal(titles.get(sourceId), '分支测试')
  assert.deepEqual(flushed, ['forked-1', 'forked-2', 'forked-3', 'forked-4'])
})

test('session forks preserve a manually named numbered title when there is no existing branch family', async (t) => {
  const { call, stop, ctx } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sourceId] = agent.sessions
  ctx.sessionController.list = async () => ({ items: [{ sessionId: sourceId, title: '路线图（2026）' }] })
  ctx.sessionController.fork = async () => ({ sessionId: 'forked-roadmap' })
  const forked = await call('session-fork', { sessionId: sourceId })
  assert.equal(forked.value.title, '路线图（2026）（2）')
})

test('session forks keep the suffix when the Unicode source title fills the Harness title limit', async (t) => {
  const { call, stop, ctx, renamed } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sourceId] = agent.sessions
  ctx.sessionController.list = async () => ({ items: [{ sessionId: sourceId, displayTitle: '📝'.repeat(20) }] })
  ctx.sessionController.fork = async () => ({ sessionId: 'forked-long' })
  const forked = await call('session-fork', { sessionId: sourceId })
  assert.equal(forked.value.title, `${'📝'.repeat(18)}（2）`)
  assert.deepEqual(renamed, [{ id: 'forked-long', title: forked.value.title }])
})

test('a failed fork title write archives the unadopted child and allows a retry', async (t) => {
  const { call, stop, ctx, archived } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = (await call('add-agent')).value
  const [sourceId] = agent.sessions
  ctx.sessionController.list = async () => ({ items: [{ sessionId: sourceId, title: 'Original' }] })
  let forks = 0
  ctx.sessionController.fork = async () => ({ sessionId: `forked-${++forks}` })
  const rename = ctx.sessionTitle.rename
  ctx.sessionTitle.rename = async () => { throw new Error('cannot rename') }
  assert.equal((await call('session-fork', { sessionId: sourceId })).ok, false)
  assert.deepEqual(archived, ['forked-1'])
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [sourceId])
  ctx.sessionTitle.rename = rename
  const retried = await call('session-fork', { sessionId: sourceId })
  assert.equal(retried.value.title, 'Original（2）')
})
