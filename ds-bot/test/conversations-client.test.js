import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as sources from '../src/client/sources.js'
import { chatOfSession, forgetKeptFiles, keepDraft, takeDraft } from '../src/client/draft-keep.js'
import { watchBotCompletions } from '../src/client/bot-completions.js'
import { teamActions } from '../src/client/team-actions.js'
const { createSource, indexRoster } = sources

function fixture() {
  const bot = { id: 'bot', name: 'Writer', sessionId: 'main-2', parts: ['bot'], conversations: [
    { id: 'bot', botId: 'bot', title: 'Main', sessionId: 'main-2', parts: ['bot'], isMain: true },
    { id: 'project', botId: 'bot', title: 'Project', sessionId: 'project-2', parts: ['project-1'], workDir: '/project' },
  ] }
  return indexRoster({ bots: [bot], rooms: [], agents: [] })
}

test('each conversation and its old parts resolve to its own current session', () => {
  const roster = fixture()
  assert.equal(roster.byId['project-1'].id, 'bot')
  assert.equal(roster.conversationsBySession['project-1'].sessionId, 'project-2')
  assert.equal(roster.conversationsById.project.title, 'Project')
  assert.deepEqual(chatOfSession(roster, 'project-1'), { id: 'project', part: 'project-2' })
  assert.deepEqual(chatOfSession(roster, 'main-2'), { id: 'bot', part: 'main-2' })
})

test('drafts stay in their own conversation while a conversation rolls to another part', () => {
  const roster = fixture()
  const data = new Map()
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
  const main = chatOfSession(roster, 'main-2')
  const project = chatOfSession(roster, 'project-1')
  keepDraft({ chatId: main.id, part: 'main-1', text: 'Main draft', files: [] }, storage)
  keepDraft({ chatId: project.id, part: 'project-1', text: 'Project draft', files: [] }, storage)
  assert.equal(takeDraft({ chatId: main.id, part: main.part, text: '', attached: 0 }, storage).text, 'Main draft')
  assert.equal(takeDraft({ chatId: project.id, part: project.part, text: '', attached: 0 }, storage).text, 'Project draft')
})

test('conversation mutations keep the Bot identity separate from the target conversation', async () => {
  const requests = []
  const actions = teamActions({
    call: async (endpoint, body) => { requests.push([endpoint, body]); return { conversation: { id: 'new', sessionId: 'new' } } },
    after: promise => promise, partFor: id => id,
    roster: createSource(fixture()), ui: createSource({}),
  })
  await actions.createConversation('bot', { title: 'Client', workDir: '/client' })
  await actions.updateConversation('bot', 'project', { archived: true })
  assert.deepEqual(requests, [
    ['bot-conversation-create', { botId: 'bot', title: 'Client', workDir: '/client' }],
    ['bot-conversation-update', { botId: 'bot', conversationId: 'project', archived: true }],
  ])
})

test('new Bot conversations skip naming and open the returned session after refreshing the roster', async () => {
  const requests = []
  const opened = []
  const ui = createSource({ menu: { kind: 'bot' }, palette: { query: 'writer' } })
  let releaseRefresh
  const refresh = new Promise(resolve => { releaseRefresh = resolve })
  const actions = teamActions({
    call: async (endpoint, body) => { requests.push([endpoint, body]); return { conversation: { id: 'new', sessionId: 'new-part' } } },
    after: async promise => { const result = await promise; await refresh; return result },
    openSession: id => opened.push(id), roster: createSource(fixture()), ui,
  })
  const pending = actions.newBotConversation('bot')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests, [['bot-conversation-status', { botId: 'bot' }], ['bot-conversation-create', { botId: 'bot' }]])
  assert.equal(ui.getSnapshot().conversationEditor, undefined)
  assert.equal(ui.getSnapshot().menu, null)
  assert.equal(ui.getSnapshot().palette, null)
  assert.deepEqual(opened, [])
  releaseRefresh()
  await pending
  assert.deepEqual(opened, ['new-part'])
})

test('repeated new-conversation clicks share one creation and reuse its empty result afterwards', async () => {
  const requests = []
  const opened = []
  let release
  const response = new Promise(resolve => { release = resolve })
  const actions = teamActions({
    call: (endpoint, body) => {
      requests.push([endpoint, body])
      return endpoint === 'bot-conversation-status' ? Promise.resolve({ conversations: [] }) : response
    },
    after: promise => promise, openSession: id => opened.push(id),
    roster: createSource(fixture()), ui: createSource({}),
  })
  const first = actions.newBotConversation('bot')
  const second = actions.newBotConversation('bot')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.filter(([endpoint]) => endpoint === 'bot-conversation-create').length, 1)
  release({ conversation: { id: 'new', sessionId: 'new-part' } })
  await Promise.all([first, second])
  assert.deepEqual(opened, ['new-part'])
  for (let click = 0; click < 3; click += 1) await actions.newBotConversation('bot')
  assert.equal(requests.filter(([endpoint]) => endpoint === 'bot-conversation-create').length, 1)
  assert.deepEqual(opened, ['new-part', 'new-part', 'new-part', 'new-part'])
})

function blankConversationFixture({ laggingRoster = false, laggingStatus = false, reuseOnHost = false } = {}) {
  const main = { id: 'bot', botId: 'bot', sessionId: 'main', parts: [], isMain: true, workDir: '/default' }
  const empty = { id: 'empty', botId: 'bot', sessionId: 'empty-part', parts: [], workDir: '/default', updatedAt: 20 }
  const bot = { id: 'bot', name: 'Writer', sessionId: 'main', workDir: '/default', conversations: [main, empty] }
  const roster = createSource(indexRoster({ bots: [bot], rooms: [], agents: [] }))
  const ui = createSource({})
  const live = createSource({})
  const requests = []
  const opened = []
  const facts = new Map()
  let status = [{ id: 'bot', sessionId: 'main', blank: false, running: false }, { id: 'empty', sessionId: 'empty-part', blank: true, running: false }]
  let sequence = 0
  const actions = teamActions({
    call: async (endpoint, body) => {
      requests.push([endpoint, body])
      if (endpoint === 'bot-conversation-status') return { conversations: status.map(row => ({ ...row })) }
      if (endpoint === 'bot-conversation-create') {
        const reusable = reuseOnHost && sources.conversationsOf(roster.getSnapshot().bots[0]).find(row =>
          !body.excludeConversationIds?.includes(row.id)
          && row.workDir === '/default' && !row.archived
          && status.some(item => item.id === row.id && item.blank && !item.running))
        if (reusable) return { conversation: reusable }
        const conversation = { id: `fresh-${++sequence}`, botId: 'bot', sessionId: `fresh-part-${sequence}`, parts: [], workDir: '/default', updatedAt: 20 + sequence }
        if (!laggingRoster) {
          const snapshot = roster.getSnapshot()
          const current = snapshot.bots[0]
          roster.set(indexRoster({ ...snapshot, bots: [{ ...current, conversations: [...current.conversations, conversation] }] }))
          if (!laggingStatus) status.push({ id: conversation.id, sessionId: conversation.sessionId, blank: true, running: false })
        }
        return { conversation }
      }
      return {}
    },
    after: promise => promise, openSession: id => opened.push(id), roster, ui, live,
    getSessionFacts: id => facts.get(id) ?? {},
  })
  return { actions, roster, ui, live, facts, opened, requests, empty,
    setStatus: rows => { status = rows },
    creates: () => requests.filter(([endpoint]) => endpoint === 'bot-conversation-create'),
  }
}

test('ordinary Bot New reuses a proven empty current conversation without relying on its title', async () => {
  const view = blankConversationFixture()
  view.facts.set('empty-part', { shown: true })
  const value = await view.actions.newBotConversation('bot')
  assert.equal(value.conversation.id, 'empty')
  assert.deepEqual(view.opened, ['empty-part'])
  assert.equal(view.creates().length, 0)
})

test('ordinary Bot New uses the current empty conversation before a newer empty conversation', async () => {
  const view = blankConversationFixture()
  view.setStatus([{ id: 'bot', sessionId: 'main', blank: true, running: false }, { id: 'empty', sessionId: 'empty-part', blank: true, running: false }])
  view.facts.set('main', { shown: true })
  await view.actions.newBotConversation('bot')
  assert.deepEqual(view.opened, ['main'])
  assert.equal(view.creates().length, 0)
})

test('ordinary Bot New reuses its successful create while both roster and status omit that result', async () => {
  const view = blankConversationFixture({ laggingRoster: true })
  view.setStatus([{ id: 'bot', sessionId: 'main', blank: false }, { id: 'empty', sessionId: 'empty-part', blank: false }])
  await view.actions.newBotConversation('bot')
  for (let click = 0; click < 3; click += 1) await view.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 1)
  assert.deepEqual(view.opened, ['fresh-part-1', 'fresh-part-1', 'fresh-part-1', 'fresh-part-1'])
})

test('ordinary Bot New keeps its create result when the roster catches up before status does', async () => {
  const view = blankConversationFixture({ laggingStatus: true })
  view.setStatus([])
  await view.actions.newBotConversation('bot')
  await view.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 1)
  assert.deepEqual(view.opened, ['fresh-part-1', 'fresh-part-1'])
})

for (const reason of ['text draft', 'attachment draft', 'native draft', 'quote', 'paste card', 'live work', 'pending send', 'local content', 'local running', 'host running', 'host content']) {
  test(`ordinary Bot New preserves a conversation with ${reason}`, async t => {
    const view = blankConversationFixture({ reuseOnHost: true })
    const storage = new Map()
    const previous = globalThis.localStorage
    globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
    t.after(() => { globalThis.localStorage = previous; forgetKeptFiles() })
    const file = { name: 'draft.txt', size: 3 }
    if (reason === 'text draft' || reason === 'attachment draft') keepDraft({
      chatId: 'empty', part: 'empty-part', text: reason === 'text draft' ? 'Keep my draft' : '',
      files: reason === 'attachment draft' ? [{ kind: 'file', file }] : [],
    })
    if (reason === 'paste card') view.ui.set({ paste: { 'empty-part': [{ id: 'paste-1', text: 'Keep my paste' }] } })
    if (reason === 'quote') view.ui.set({ quote: { sessionId: 'empty-part', text: 'Keep my quote', token: 1 } })
    if (reason === 'live work') view.live.set({ 'empty-part': { tool: { label: 'Working' } } })
    if (reason === 'pending send') view.facts.set('empty-part', { pending: true })
    if (reason === 'native draft') view.facts.set('empty-part', { draft: true })
    if (reason === 'local content') view.facts.set('empty-part', { hasContent: true })
    if (reason === 'local running') view.facts.set('empty-part', { running: true })
    if (reason === 'host running' || reason === 'host content') view.setStatus([
      { id: 'bot', sessionId: 'main', blank: false },
      { id: 'empty', sessionId: 'empty-part', blank: reason !== 'host content', running: reason === 'host running' },
    ])
    await view.actions.newBotConversation('bot')
    assert.deepEqual(view.opened, ['fresh-part-1'])
    assert.equal(view.creates().length, 1)
    if (reason === 'text draft') assert.equal(takeDraft({ chatId: 'empty', part: 'probe', text: '', attached: 0 }).text, 'Keep my draft')
    if (reason === 'attachment draft') assert.equal(takeDraft({ chatId: 'empty', part: 'empty-part', text: '', attached: 0 }).files[0].file, file)
    if (reason === 'paste card') assert.equal(view.ui.getSnapshot().paste['empty-part'][0].text, 'Keep my paste')
    if (reason === 'quote') assert.equal(view.ui.getSnapshot().quote.text, 'Keep my quote')
    if (!reason.startsWith('host ')) assert.ok(view.creates()[0][1].excludeConversationIds.includes('empty'), 'the Host must not reuse a locally protected conversation')
  })
}

test('a pending create with a new local draft is excluded even before the roster catches up', async t => {
  const view = blankConversationFixture({ laggingRoster: true })
  const storage = new Map()
  const previous = globalThis.localStorage
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  t.after(() => { globalThis.localStorage = previous; forgetKeptFiles() })
  view.setStatus([])
  await view.actions.newBotConversation('bot')
  keepDraft({ chatId: 'fresh-1', part: 'fresh-part-1', text: 'Keep this new draft', files: [] })
  await view.actions.newBotConversation('bot')
  assert.deepEqual(view.creates()[1][1].excludeConversationIds, ['fresh-1'])
  assert.deepEqual(view.opened, ['fresh-part-1', 'fresh-part-2'])
  assert.equal(takeDraft({ chatId: 'fresh-1', part: 'probe', text: '', attached: 0 }).text, 'Keep this new draft')
})

for (const reason of ['text draft', 'attachment draft', 'quote', 'paste card']) {
  test(`folder-based Bot creation preserves a conversation with ${reason}`, async t => {
    const view = blankConversationFixture({ reuseOnHost: true })
    const storage = new Map()
    const previous = globalThis.localStorage
    globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
    t.after(() => { globalThis.localStorage = previous; forgetKeptFiles() })
    const file = { name: 'draft.txt', size: 3 }
    if (reason.endsWith('draft')) keepDraft({
      chatId: 'empty', part: 'empty-part', text: reason === 'text draft' ? 'Keep my draft' : '',
      files: reason === 'attachment draft' ? [{ kind: 'file', file }] : [],
    })
    if (reason === 'quote') view.ui.set({ quote: { sessionId: 'empty-part', text: 'Keep my quote', token: 1 } })
    if (reason === 'paste card') view.ui.set({ paste: { 'empty-part': [{ id: 'paste-1', text: 'Keep my paste' }] } })
    const result = await view.actions.createConversation('bot', { title: '', workDir: '/default' })
    assert.equal(result.conversation.id, 'fresh-1', 'selecting the same folder must not reopen the locally protected blank conversation')
    assert.deepEqual(view.creates()[0][1], { botId: 'bot', title: '', workDir: '/default', excludeConversationIds: ['empty'] })
    if (reason === 'text draft') assert.equal(takeDraft({ chatId: 'empty', part: 'probe', text: '', attached: 0 }).text, 'Keep my draft')
    if (reason === 'attachment draft') assert.equal(takeDraft({ chatId: 'empty', part: 'empty-part', text: '', attached: 0 }).files[0].file, file)
    if (reason === 'quote') assert.equal(view.ui.getSnapshot().quote.text, 'Keep my quote')
    if (reason === 'paste card') assert.equal(view.ui.getSnapshot().paste['empty-part'][0].text, 'Keep my paste')
  })
}

for (const unavailable of ['archived', 'different folder', 'unknown status']) {
  test(`ordinary Bot New does not reuse a conversation with ${unavailable}`, async () => {
    const view = blankConversationFixture()
    const snapshot = view.roster.getSnapshot()
    if (unavailable !== 'unknown status') view.roster.set(indexRoster({ ...snapshot, bots: [{ ...snapshot.bots[0], conversations: snapshot.bots[0].conversations.map(row => row.id === 'empty' ? { ...row, ...(unavailable === 'archived' ? { archived: true } : { workDir: '/other' }) } : row) }] }))
    else view.setStatus([{ id: 'bot', sessionId: 'main', blank: false }])
    await view.actions.newBotConversation('bot')
    assert.deepEqual(view.opened, ['fresh-part-1'])
    assert.equal(view.creates().length, 1)
  })
}

test('a pending Bot create is discarded once local content appears even if status still lags', async () => {
  const view = blankConversationFixture({ laggingRoster: true })
  view.setStatus([])
  await view.actions.newBotConversation('bot')
  view.facts.set('fresh-part-1', { hasContent: true })
  await view.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 2)
  assert.deepEqual(view.opened, ['fresh-part-1', 'fresh-part-2'])
})

test('an archived or removed Bot conversation does not survive in the create-result cache', async () => {
  const view = blankConversationFixture()
  view.setStatus([])
  await view.actions.newBotConversation('bot')
  const snapshot = view.roster.getSnapshot()
  view.roster.set(indexRoster({ ...snapshot, bots: [{ ...snapshot.bots[0], conversations: snapshot.bots[0].conversations.filter(row => row.id !== 'fresh-1') }] }))
  view.setStatus([])
  await view.actions.newBotConversation('bot')
  assert.equal(view.creates().length, 2)
  assert.deepEqual(view.opened, ['fresh-part-1', 'fresh-part-2'])
})

test('failed one-click creation reports an error, keeps the current conversation and can be retried', async () => {
  const opened = []
  const ui = createSource({})
  let attempts = 0
  const actions = teamActions({
    call: async (endpoint) => {
      if (endpoint === 'bot-conversation-status') return { conversations: [] }
      if (++attempts === 1) throw new Error('Conversation could not be created')
      return { conversation: { id: 'retry', sessionId: 'retry' } }
    },
    after: promise => promise, openSession: id => opened.push(id),
    roster: createSource(fixture()), ui,
  })
  await actions.newBotConversation('bot')
  assert.deepEqual(opened, [])
  assert.equal(ui.getSnapshot().toast?.text, 'Conversation could not be created')
  assert.equal(ui.getSnapshot().conversationEditor, undefined)
  await actions.newBotConversation('bot')
  assert.deepEqual(opened, ['retry'])
})

test('folder and branch creation keep their options in the editor without creating a session yet', async () => {
  const requests = []
  const ui = createSource({})
  const actions = teamActions({
    call: async (...args) => { requests.push(args) }, after: promise => promise,
    roster: createSource(fixture()), ui,
  })
  await actions.newBotConversation('bot', { withFolder: true })
  assert.deepEqual(ui.getSnapshot().conversationEditor, { botId: 'bot', withFolder: true })
  await actions.newBotConversation('bot', { fromSessionId: 'project-2' })
  assert.deepEqual(ui.getSnapshot().conversationEditor, { botId: 'bot', fromSessionId: 'project-2' })
  assert.deepEqual(requests, [])
})

test('read-only teams cannot create conversations through either entry point', async () => {
  const requests = []
  const ui = createSource({})
  const actions = teamActions({
    call: async (...args) => { requests.push(args) }, after: promise => promise,
    roster: createSource({ ...fixture(), readOnly: 'Read only' }), ui,
  })
  await actions.newBotConversation('bot')
  await actions.newBotConversation('bot', { withFolder: true })
  assert.deepEqual(requests, [])
  assert.equal(ui.getSnapshot().conversationEditor, undefined)
})

test('background task lists stay with the conversation that started them', () => {
  const bot = { id: 'bot', tasks: [
    { id: 'legacy', status: 'running' },
    { id: 'project-job', conversationId: 'project', status: 'running' },
    { id: 'other-job', conversationId: 'other', status: 'running' },
  ] }
  assert.deepEqual(sources.conversationTasks(bot, 'project').map(task => task.id), ['project-job'])
  assert.deepEqual(sources.conversationTasks(bot, 'bot').map(task => task.id), ['legacy'])
})


test('a secondary conversation completion becomes unread independently and clears only when viewed', (t) => {
  const roster = createSource(fixture())
  const sessions = createSource({ byId: {}, projectionsBySession: { 'project-2': { values: { turnOutline: [] } } } })
  const statuses = createSource(new Map([['project-2', { running: true }]]))
  const unread = createSource({})
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  sessions.set({ byId: {}, projectionsBySession: { 'project-2': { values: { turnOutline: [{ turn: 1, response: 'Task finished' }] } } } })
  statuses.set(new Map([['project-2', { running: false, completionUnread: true }]]))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
  sessions.set({ ...sessions.getSnapshot(), byId: { 'project-2': { retainedBy: { mainView: 1 } } } })
  assert.deepEqual(unread.getSnapshot(), {})
})
