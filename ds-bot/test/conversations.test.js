import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { pushThreadPart } from '../src/host/threads.js'
import { fakeContext } from './fake-ctx.js'

async function start(t, saved) {
  const base = mkdtempSync(join(tmpdir(), 'momo-conversations-'))
  const home = join(base, 'data')
  const workspace = join(base, 'work')
  const project = join(base, 'project')
  for (const path of [home, workspace, project]) mkdirSync(path)
  writeFileSync(join(home, 'state.json'), JSON.stringify(saved ?? {
    version: 1, workspaceId: 'workspace', mainBotIds: ['chief'], bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'main-now', segments: [{ sessionId: 'main-old', note: 'Old evidence', endedAt: 2 }], createdAt: 1 },
      other: { id: 'other', name: 'Other', createdAt: 1 },
    }, rooms: {}, revision: 0,
  }))
  const ctx = fakeContext()
  const agents = new Map()
  const archived = []
  const restored = []
  const created = []
  const renamed = []
  let counter = 0
  const makeAgent = (id, cwd = workspace) => {
    const session = { id, header: { cwd }, requestHeader: () => undefined, snapshotEvents: () => [] }
    const agent = { id, session, ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, on: () => () => {}, effect: () => () => {} } }
    agents.set(id, agent)
    return agent
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'workspace', path: workspace }), list: () => [{ id: 'workspace', path: workspace }],
      resolveByPath: async () => undefined, create: async () => ({ id: 'workspace' }),
      archivedSessionIds: [],
      archiveSession: async id => { archived.push(id) },
      unarchiveSession: async id => { restored.push(id) },
    },
    sessionController: {
      create: async options => { const sessionId = `conversation-${++counter}`; created.push(options); makeAgent(sessionId, options.cwd ?? workspace); return { sessionId } },
      fork: async ({ sessionId: source }) => { const sessionId = `fork-${++counter}`; makeAgent(sessionId, agents.get(source)?.session.header.cwd); return { sessionId } },
      resolveAgent: async id => ({ agent: agents.get(id) ?? makeAgent(id) }),
      selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }),
      state: async () => ({ active: false, running: false, queue: null, pendingInput: [] }),
    },
    sessionTitle: { rename: async (session, title) => { renamed.push([session.id, title]) } }, sessions: { flush: async () => true },
  })
  const routes = new Map()
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = spec => { routes.set(spec.path, spec); return register(spec) }
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const call = async (endpoint, payload) => {
    const response = await routes.get('/api/bot').fetch(new Request('http://localhost/api/bot', {
      method: 'POST', body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  t.after(async () => { await ctx.dispose(); rmSync(base, { recursive: true, force: true, maxRetries: 5 }) })
  return { rt, ctx, call, home, workspace, project, created, archived, restored, agents, renamed }
}

test('concurrent new-chat clicks share one creation and later clicks reuse only proven empty conversations', async t => {
  const { rt, ctx, call } = await start(t)
  const results = await Promise.all(Array.from({ length: 4 }, () => call('bot-conversation-create', { botId: 'chief' })))
  assert.equal(results.every(result => result.ok), true)
  assert.equal(new Set(results.map(result => result.value.conversation.id)).size, 1)
  assert.deepEqual(rt.botOf('chief').conversations.map(item => item.id), [results[0].value.conversation.id])
  const first = results[0].value.conversation
  ctx.sessionController.list = async () => ({ items: [{ sessionId: first.sessionId, blank: true, running: false }] })
  assert.equal((await call('bot-conversation-create', { botId: 'chief' })).value.conversation.id, first.id)
  assert.deepEqual(rt.botOf('chief').conversations.map(item => item.id), [results[0].value.conversation.id])
  ctx.sessionController.state = async () => ({ active: true, running: true, queue: [], pendingInput: [] })
  const next = await call('bot-conversation-create', { botId: 'chief' })
  assert.notEqual(next.value.conversation.id, first.id)
  assert.equal(rt.botOf('chief').conversations.length, 2)
})

test('new-chat reuse preserves locally drafted conversations and can select another proven empty conversation', async t => {
  const { rt, ctx, call } = await start(t)
  const a = await rt.createConversation({ botId: 'chief', title: 'Drafted project' })
  const b = await rt.createConversation({ botId: 'chief', title: 'Empty project' })
  ctx.sessionController.list = async () => ({ items: [a, b].map(chat => ({ sessionId: chat.sessionId, blank: true, running: false })) })
  const reuse = await call('bot-conversation-create', { botId: 'chief', excludeConversationIds: [a.id] })
  assert.equal(reuse.ok, true)
  assert.equal(reuse.value.conversation.id, b.id)
  const fresh = await call('bot-conversation-create', { botId: 'chief', excludeConversationIds: [a.id, b.id] })
  assert.equal(fresh.ok, true)
  assert.notEqual(fresh.value.conversation.id, a.id)
  assert.notEqual(fresh.value.conversation.id, b.id)
  assert.equal(rt.botOf('chief').conversations.length, 3)
})

test('concurrent clients with different local drafts never share the wrong reusable conversation', async t => {
  const { rt, ctx, call } = await start(t)
  const a = await rt.createConversation({ botId: 'chief', title: 'Project A' })
  const b = await rt.createConversation({ botId: 'chief', title: 'Project B' })
  ctx.sessionController.list = async () => ({ items: [a, b].map(chat => ({ sessionId: chat.sessionId, blank: true, running: false })) })
  const [first, second] = await Promise.all([
    call('bot-conversation-create', { botId: 'chief', excludeConversationIds: [a.id] }),
    call('bot-conversation-create', { botId: 'chief', excludeConversationIds: [b.id] }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.value.conversation.id, b.id)
  assert.equal(second.value.conversation.id, a.id)
  assert.equal(rt.botOf('chief').conversations.length, 2)
})

test('equivalent exclusion lists share one in-flight creation after sorting and deduplication', async t => {
  const { rt, call, created } = await start(t)
  const results = await Promise.all([
    call('bot-conversation-create', { botId: 'chief', excludeConversationIds: ['draft-z', 'draft-a', 'draft-z'] }),
    call('bot-conversation-create', { botId: 'chief', excludeConversationIds: ['draft-a', 'draft-z'] }),
  ])
  assert.equal(results.every(result => result.ok), true)
  assert.equal(results[0].value.conversation.id, results[1].value.conversation.id)
  assert.equal(rt.botOf('chief').conversations.length, 1)
  assert.equal(created.length, 1)
})

for (const invalid of [null, 'draft', [''], ['  '], [1], ['a'.repeat(257)], Array(1001).fill('draft')]) {
  test(`new-chat refuses malformed conversation exclusions ${JSON.stringify(invalid).slice(0, 45)}`, async t => {
    const { rt, call, created } = await start(t)
    const result = await call('bot-conversation-create', { botId: 'chief', excludeConversationIds: invalid })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bot/invalid')
    assert.equal(rt.botOf('chief').conversations?.length ?? 0, 0)
    assert.equal(created.length, 0)
  })
}

test('conversation status reports only this Bot active conversations and never reuses earlier parts as empty', async t => {
  const { rt, ctx, call, home } = await start(t)
  const empty = await rt.createConversation({ botId: 'chief' })
  const used = await rt.createConversation({ botId: 'chief' })
  const archived = await rt.createConversation({ botId: 'chief' })
  await rt.updateConversation({ botId: 'chief', conversationId: archived.id, archived: true })
  ctx.sessionController.list = async () => ({ items: [
    { sessionId: 'main-now', blank: true, running: false },
    { sessionId: empty.sessionId, blank: true, running: false },
    { sessionId: used.sessionId, blank: false, running: false },
    { sessionId: archived.sessionId, blank: true, running: false },
    { sessionId: 'other', blank: true, running: false },
  ] })
  const before = readFileSync(join(home, 'state.json'), 'utf8')
  const status = await call('bot-conversation-status', { botId: 'chief' })
  assert.deepEqual(status, { ok: true, value: { conversations: [
    { id: 'chief', sessionId: 'main-now', blank: false, running: false },
    { id: empty.id, sessionId: empty.sessionId, blank: true, running: false },
    { id: used.id, sessionId: used.sessionId, blank: false, running: false },
  ] } })
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), before, 'reading reuse status does not change saved conversations')
})

test('conversation status keeps a rolled-over conversation nonempty even when its current part is blank', async t => {
  const { rt, ctx, call } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief' })
  pushThreadPart(rt.botOf('chief'), chat.sessionId, 'fresh-part', { sessionId: chat.sessionId, endedAt: 3 })
  ctx.sessionController.list = async () => [{ id: 'fresh-part', blank: true, running: false }]
  const status = await call('bot-conversation-status', { botId: 'chief' })
  assert.equal(status.ok, true)
  assert.deepEqual(status.value.conversations.at(-1), { id: chat.id, sessionId: 'fresh-part', blank: false, running: false })
})

for (const metadata of ['missing controller', 'failed listing', 'unknown blank', 'unknown running', 'absent session']) {
  test(`conversation status treats ${metadata} as nonempty instead of guessing from its title`, async t => {
    const { rt, ctx, call } = await start(t)
    const chat = await rt.createConversation({ botId: 'other' })
    if (metadata === 'failed listing') ctx.sessionController.list = async () => { throw new Error('fixture listing unavailable') }
    else if (metadata === 'unknown blank') ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, title: 'New conversation' }] })
    else if (metadata === 'unknown running') ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, blank: true }] })
    else if (metadata === 'absent session') ctx.sessionController.list = async () => ({ items: [] })
    const status = await call('bot-conversation-status', { botId: 'other' })
    assert.equal(status.ok, true)
    assert.equal(status.value.conversations.at(-1).blank, false)
  })
}

test('conversation status ignores non-waking runtime snapshots and notes in an otherwise empty conversation', async t => {
  const { rt, ctx, call, agents } = await start(t)
  const chat = await rt.createConversation({ botId: 'other' })
  ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, blank: true, running: false }] })
  const get = ctx.get
  ctx.get = name => name === 'agents' ? { get: id => agents.get(id) } : get(name)
  agents.get(chat.sessionId).inbox = { nextTurn: [], nextStep: [
    { source: { kind: 'runtime-context' } }, { source: { form: 'snapshot' } },
    { source: { kind: 'bot', role: 'note' } }, { source: { silent: true } },
  ] }
  const status = await call('bot-conversation-status', { botId: 'other' })
  assert.deepEqual(status.value.conversations.at(-1), { id: chat.id, sessionId: chat.sessionId, blank: true, running: false })
})

for (const busy of ['native running', 'live turn', 'delivery queue', 'agent inbox']) {
  test(`conversation status excludes a blank session with ${busy} from reuse`, async t => {
    const { rt, ctx, call, agents } = await start(t)
    const chat = await rt.createConversation({ botId: 'other' })
    ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, blank: true, running: busy === 'native running' }] })
    if (busy === 'live turn') rt.live.set(chat.sessionId, { turn: 0 })
    if (busy === 'delivery queue') rt.unreadOf = id => id === chat.sessionId ? [{ role: 'user' }] : []
    if (busy === 'agent inbox') {
      const get = ctx.get
      ctx.get = name => name === 'agents' ? { get: id => agents.get(id) } : get(name)
      agents.get(chat.sessionId).inbox = { nextTurn: [{ id: 'queued-user', source: { kind: 'user' } }], nextStep: [] }
    }
    const status = await call('bot-conversation-status', { botId: 'other' })
    assert.equal(status.ok, true)
    assert.deepEqual(status.value.conversations.at(-1), { id: chat.id, sessionId: chat.sessionId, blank: false, running: true })
  })
}

for (const busy of ['cold pending input', 'new native turn', 'queued turn', 'steering input', 'unclassified context']) {
  test(`conversation status checks passive state before reusing a blank session with ${busy}`, async t => {
    const { rt, ctx, call } = await start(t)
    const chat = await rt.createConversation({ botId: 'other' })
    ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, blank: true, running: false }] })
    const state = { active: false, running: false, queue: null, pendingInput: [] }
    if (busy === 'cold pending input') state.pendingInput = ['approval']
    if (busy === 'new native turn') state.running = true
    if (['queued turn', 'steering input', 'unclassified context'].includes(busy)) {
      state.active = true
      state.queue = [{ id: 'pending-message', placement: busy === 'queued turn' ? 'queued' : busy === 'steering input' ? 'steering' : 'context' }]
    }
    ctx.sessionController.state = async () => state
    ctx.sessionController.resolveAgent = async () => { throw new Error('A passive status read must not activate an Agent') }
    const status = await call('bot-conversation-status', { botId: 'other' })
    assert.equal(status.ok, true)
    assert.deepEqual(status.value.conversations.at(-1), { id: chat.id, sessionId: chat.sessionId, blank: false, running: true })
  })
}

for (const state of ['missing method', 'failed read', 'unknown active', 'unknown running', 'unknown queue', 'unknown pending input', 'active with unreadable queue']) {
  test(`conversation status treats ${state} state as unknown instead of empty`, async t => {
    const { rt, ctx, call } = await start(t)
    const chat = await rt.createConversation({ botId: 'other' })
    ctx.sessionController.list = async () => ({ items: [{ sessionId: chat.sessionId, blank: true, running: false }] })
    const value = { active: false, running: false, queue: null, pendingInput: [] }
    if (state === 'unknown active') delete value.active
    if (state === 'unknown running') delete value.running
    if (state === 'unknown queue') delete value.queue
    if (state === 'unknown pending input') delete value.pendingInput
    if (state === 'active with unreadable queue') value.active = true
    ctx.sessionController.state = state === 'missing method' ? undefined : state === 'failed read'
      ? async () => { throw new Error('fixture state unavailable') } : async () => value
    const status = await call('bot-conversation-status', { botId: 'other' })
    assert.equal(status.ok, true)
    assert.equal(status.value.conversations.at(-1).blank, false)
  })
}

test('conversation status reads passive state only for explicit blank candidates and permits proven non-waking context', async t => {
  const { rt, ctx, call, agents } = await start(t)
  const empty = await rt.createConversation({ botId: 'chief' })
  const used = await rt.createConversation({ botId: 'chief' })
  ctx.sessionController.list = async () => ({ items: [
    { sessionId: 'main-now', blank: true, running: false },
    { sessionId: empty.sessionId, blank: true, running: false },
    { sessionId: used.sessionId, blank: false, running: false },
  ] })
  const get = ctx.get
  ctx.get = name => name === 'agents' ? { get: id => agents.get(id) } : get(name)
  agents.get(empty.sessionId).inbox = { nextTurn: [], nextStep: [{ id: 'passive-context', source: { kind: 'runtime-context' } }] }
  const reads = []
  ctx.sessionController.state = async ({ sessionId }) => {
    reads.push(sessionId)
    return { active: true, running: false, queue: [{ id: 'passive-context', placement: 'context' }], pendingInput: [] }
  }
  const status = await call('bot-conversation-status', { botId: 'chief' })
  assert.deepEqual(reads, [empty.sessionId])
  assert.deepEqual(status.value.conversations.at(-1), { id: used.id, sessionId: used.sessionId, blank: false, running: false })
  assert.deepEqual(status.value.conversations[1], { id: empty.id, sessionId: empty.sessionId, blank: true, running: false })
})

test('conversation status is readable in a read-only host but rejects session aliases and unknown Bot identities', async t => {
  const { rt, ctx, call } = await start(t)
  let reads = 0
  ctx.sessionController.list = async () => { reads += 1; return { items: [] } }
  rt.readOnly = () => 'This host only reads the team'
  assert.equal((await call('bot-conversation-status', { botId: 'chief' })).ok, true)
  const before = reads
  for (const botId of ['main-now', 'main-old', 'missing-bot', null, {}]) {
    assert.equal((await call('bot-conversation-status', { botId })).ok, false)
  }
  assert.equal(reads, before, 'invalid Bot identities do not cause session discovery')
})

test('default conversation names remain eligible for native automatic titles', async t => {
  const { rt, renamed } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief' })
  assert.equal(chat.title, 'New conversation')
  assert.deepEqual(renamed, [])
  assert.equal(rt.botOf('chief').conversations[0].titleSource, 'auto')
})

test('explicit conversation names pin the native title exactly once and manual renames stay pinned', async t => {
  const { rt, renamed } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Release planning' })
  assert.deepEqual(renamed, [[chat.sessionId, 'Release planning']])
  assert.equal(rt.botOf('chief').conversations[0].titleSource, 'user')
  await rt.updateConversation({ botId: 'chief', conversationId: chat.id, title: 'New conversation' })
  assert.deepEqual(renamed.at(-1), [chat.sessionId, 'New conversation'])
  assert.equal(rt.botOf('chief').conversations[0].titleSource, 'user')
  await rt.updateConversation({ botId: 'chief', conversationId: 'chief', title: 'My main chat' })
  assert.deepEqual(renamed.at(-1), ['main-now', 'My main chat'])
  assert.equal(rt.botOf('chief').conversationTitleSource, 'user')
})

test('existing Bot history remains the default conversation while independent chats persist separately', async t => {
  const { rt, home, project, created } = await start(t)
  assert.deepEqual(rt.conversationView(rt.botOf('chief')).map(chat => [chat.id, chat.sessionId, chat.parts, chat.isMain]), [
    ['chief', 'main-now', ['main-old'], true],
  ])
  const chat = await rt.createConversation({ botId: 'chief', title: 'Project A', workDir: project })
  assert.equal(chat.botId, 'chief')
  assert.equal(chat.title, 'Project A')
  assert.equal(chat.workDir, realpathSync.native(project))
  assert.equal(rt.chatOf('chief'), 'main-now')
  assert.equal(rt.chatOf('chief', 'main-old'), 'main-now')
  assert.equal(rt.chatOf('chief', 'main-now'), 'main-now')
  assert.equal(rt.chatOf('chief', chat.id), chat.sessionId)
  assert.equal(rt.selfOf(chat.sessionId), 'chief')
  assert.equal(rt.chatOf('chief', 'other'), undefined)
  assert.equal(created.at(-1).cwd, realpathSync.native(project))
  const bot = rt.botOf('chief')
  pushThreadPart(bot, chat.sessionId, 'project-fresh', { sessionId: chat.sessionId, endedAt: 8 })
  await rt.save()
  assert.equal(rt.chatOf('chief', chat.id), 'project-fresh')
  assert.equal(rt.chatOf('chief', chat.sessionId), 'project-fresh')
  assert.equal(rt.pastOwners.get(chat.sessionId).conversationId, chat.id)
  assert.deepEqual(rt.partsOfThread('chief', 'project-fresh').map(part => part.sessionId), [chat.sessionId, 'project-fresh'])
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.chief
  assert.equal(disk.sessionId, 'main-now')
  assert.equal(disk.segments[0].sessionId, 'main-old')
  assert.equal(disk.conversations[0].sessionId, 'project-fresh')
})

test('conversation archives retain history but are not live delivery or restoration targets', async t => {
  const { rt, ctx, archived, restored } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Project' })
  await rt.updateConversation({ botId: 'chief', conversationId: chat.id, archived: true })
  assert.equal(rt.isBotSession(chat.sessionId), false)
  assert.equal(rt.selfOf(chat.sessionId), 'chief')
  assert.equal(rt.conversationView(rt.botOf('chief')).find(row => row.id === chat.id).archived, true)
  assert.ok(archived.includes(chat.sessionId))
  ctx.workspaceRegistry.archivedSessionIds = [chat.sessionId]
  rt.indexSessions()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(restored.includes(chat.sessionId), false)
  await rt.updateConversation({ botId: 'chief', conversationId: chat.id, archived: false, title: 'Restored', pinned: true })
  assert.equal(rt.isBotSession(chat.sessionId), true)
  assert.ok(restored.includes(chat.sessionId))
  assert.equal(rt.conversationView(rt.botOf('chief')).find(row => row.id === chat.id).title, 'Restored')
  await assert.rejects(rt.updateConversation({ botId: 'chief', conversationId: 'chief', archived: true }), /main conversation/i)
  await assert.rejects(rt.updateConversation({ botId: 'other', conversationId: chat.id, title: 'Stolen' }), /Unknown conversation/)
})

test('conversation creation validates directories and only branches from its own Bot histories', async t => {
  const { rt, home, project, agents } = await start(t)
  await assert.rejects(rt.createConversation({ botId: 'chief', title: 'Data', workDir: home }), /Harness data/)
  await assert.rejects(rt.createConversation({ botId: 'chief', title: 'Foreign', fromSessionId: 'other' }), /own conversation/)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Source', workDir: project })
  const branch = await rt.createConversation({ botId: 'chief', title: 'Branch', fromSessionId: chat.sessionId })
  assert.match(branch.sessionId, /^fork-/)
  assert.equal(branch.workDir, realpathSync.native(project))
  assert.equal(agents.get(branch.sessionId).session.header.cwd, realpathSync.native(project))
  assert.deepEqual(rt.partsOfThread('chief', branch.sessionId).map(part => part.sessionId), [branch.sessionId])
})

test('new and branched Bot chats keep the cloud model after its saved effort is withdrawn', async t => {
  const { rt, ctx } = await start(t)
  const provider = 'momo-cloud-responses'
  const model = 'cloud-model'
  const bot = rt.botOf('chief')
  Object.assign(bot, { model: `${provider}/${model}`, effort: 'max' })
  rt.isMoMoProvider = id => id === provider
  let efforts = ['high', 'max']
  ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: efforts.map(id => ({ id })) } })
  const selections = []
  ctx.sessionController.selectModel = async selection => {
    if (selection.reasoningEffort !== undefined && !efforts.includes(selection.reasoningEffort)) throw new Error('Unsupported effort')
    selections.push(selection)
  }
  const create = options => rt.createConversation({ botId: bot.id, ...options })
  const source = await create({ title: 'Original' })
  const supportedBranch = await create({ fromSessionId: source.sessionId })
  assert.deepEqual(selections.slice(), [source, supportedBranch].map(({ sessionId }) => ({ sessionId, provider, model, reasoningEffort: 'max' })))

  efforts = ['high']
  rt.dropCatalog()
  const chat = await create({ title: 'New chat after refresh' })
  const branch = await create({ fromSessionId: source.sessionId })
  assert.deepEqual(selections.slice(2), [chat, branch].map(({ sessionId }) => ({ sessionId, provider, model })))
  assert.equal(bot.effort, 'max')
})

test('reloading a team keeps conversation identity, old parts and archived status intact', async t => {
  const { rt, home } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Saved project' })
  const entry = rt.botOf('chief').conversations[0]
  pushThreadPart(rt.botOf('chief'), chat.sessionId, 'after-restart', { sessionId: chat.sessionId, endedAt: 9, note: 'Exact earlier evidence' })
  await rt.updateConversation({ botId: 'chief', conversationId: entry.id, archived: true, manualUnread: true })
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const restarted = await start(t, saved)
  assert.equal(restarted.rt.chatOf('chief'), 'main-now')
  assert.equal(restarted.rt.chatOf('chief', chat.id), 'after-restart')
  assert.deepEqual(restarted.rt.partsOfThread('chief', chat.id).map(part => part.sessionId), [chat.sessionId, 'after-restart'])
  const restored = restarted.rt.conversationView(restarted.rt.botOf('chief')).find(row => row.id === chat.id)
  assert.equal(restored.archived, true)
  assert.equal(restored.manualUnread, true)
  assert.equal(restarted.rt.chatOwners.has('after-restart'), false)
  assert.equal(restarted.rt.pastOwners.get(chat.sessionId).conversationId, chat.id)
})

test('archiving refuses active work and host-specific blocking reasons without hiding the chat', async t => {
  const { rt } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Working' })
  rt.live.set(chat.sessionId, { turn: 7 })
  await assert.rejects(rt.updateConversation({ botId: 'chief', conversationId: chat.id, archived: true }), /Stop or finish/)
  rt.live.delete(chat.sessionId)
  rt.conversationArchiveBlocked = async () => 'This conversation has a scheduled task'
  await assert.rejects(rt.updateConversation({ botId: 'chief', conversationId: chat.id, archived: true }), /scheduled task/)
  assert.equal(rt.chatOwners.get(chat.sessionId), 'chief')
  assert.equal(rt.conversationView(rt.botOf('chief')).find(row => row.id === chat.id).archived, false)
})

for (const surface of ['browser', 'computer']) test(`archiving keeps a conversation with an unanswered ${surface} handoff available`, async t => {
  const { rt } = await start(t)
  const chat = await rt.createConversation({ botId: 'chief', title: 'Login' })
  const hold = { callId: 'login-call', sessionId: chat.sessionId, by: 'bot', reason: 'login' }
  if (surface === 'browser') rt.browserChannel = { holdOf: () => hold }
  else rt.computerHandoffOf = () => hold
  await assert.rejects(rt.updateConversation({ botId: 'chief', conversationId: chat.id, archived: true }), /handoff/i)
  assert.equal(rt.conversationView(rt.botOf('chief')).find(row => row.id === chat.id).archived, false)
})

test('a failed main conversation rename rolls back only its metadata and keeps concurrent Bot changes', async t => {
  const { rt, renamed } = await start(t)
  const bot = rt.botOf('chief')
  const save = rt.save
  rt.save = async () => { bot.instructions = 'New instructions from another operation'; throw new Error('Disk unavailable') }
  await assert.rejects(rt.updateConversation({ botId: 'chief', conversationId: 'chief', title: 'Renamed' }), /Disk unavailable/)
  rt.save = save
  assert.equal(bot.conversationTitle, undefined)
  assert.equal(bot.instructions, 'New instructions from another operation')
  assert.deepEqual(renamed, [], 'a failed save must not leave a native manual title behind')
})

test('the resolver title hook cannot pin an uncommitted manual name while its save is pending', async t => {
  const { rt, ctx, renamed } = await start(t)
  ctx.sessionTitle.get = () => undefined
  let release
  const save = rt.save
  rt.save = async () => {
    await new Promise(resolve => { release = resolve })
    throw new Error('Disk unavailable')
  }
  const rename = rt.updateConversation({ botId: 'chief', conversationId: 'chief', title: 'Uncommitted name' })
  const rejected = assert.rejects(rename, /Disk unavailable/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof release, 'function')
  const pinnedWhileSaving = [...renamed]
  release()
  await rejected
  rt.save = save
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pinnedWhileSaving, [])
  assert.deepEqual(renamed, [])
  assert.equal(rt.botOf('chief').conversationTitle, undefined)
})
