import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inboxConversations, inboxTurn } from '../src/client/inbox-model.js'
import { watchBotCompletions } from '../src/client/bot-completions.js'
import { createSource } from '../src/client/sources.js'

const fixture = () => ({
  bots: [{ id: 'bot', name: 'MoMo', sessionId: 'main-2', pinned: true, conversations: [
    { id: 'bot', sessionId: 'main-2', title: 'Main', isMain: true },
    { id: 'project', sessionId: 'project-2', parts: ['project-1'], title: 'Project' },
    { id: 'archived', sessionId: 'archive-1', archived: true },
  ], tasks: [{ id: 'job', conversationId: 'project' }] }],
  rooms: [{ id: 'room', sessionId: 'room-2', name: 'Team' }],
  inbox: { items: [] },
})
const listWith = (id, outline, extra = {}) => ({ byId: { [id]: { id, ...extra } }, projectionsBySession: { [id]: { values: { turnOutline: outline } } } })

test('the inbox indexes each conversation independently and assigns secondary and group waits precisely', () => {
  const roster = fixture()
  roster.inbox.items = [
    { id: 'question:project', botId: 'bot', sessionId: 'project-1' },
    { id: 'approval:task', botId: 'bot', taskId: 'job' },
    { id: 'question:room', botId: 'bot', roomId: 'room' },
  ]
  const rows = inboxConversations({ roster, statuses: new Map([['project-2', { completionUnread: true }]]) })
  assert.deepEqual(rows.map(row => [row.id, row.sessionId, row.ownerId, row.state, row.items.map(item => item.id)]), [
    ['bot', 'main-2', 'bot', 'finished', []],
    ['project', 'project-2', 'bot', 'waiting', ['question:project', 'approval:task']],
    ['room', 'room-2', 'room', 'waiting', ['question:room']],
  ])
  assert.equal(rows[0].pinned, true)
  assert.equal(rows[1].pinned, false)
})

test('manual unread works without a session status and a read marker never settles waiting work', () => {
  const roster = fixture()
  roster.bots[0].conversations[1].manualUnread = true
  roster.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  roster.inbox.items = [{ id: 'question:q', botId: 'bot', sessionId: 'project-2' }]
  const row = inboxConversations({ roster, list: listWith('project-2', [{ turn: 4, response: 'Done' }]), completions: {} })[1]
  assert.equal(row.unread, true)
  assert.equal(row.pending, true)
  assert.equal(row.state, 'waiting')
  assert.equal(row.turn, 4)
})

test('read boundaries clear stale DSH flags, while later replies and unrelated conversations remain unread', () => {
  const roster = fixture()
  roster.inbox.reads = { 'project-2': { turn: 3, at: 100 } }
  const statuses = new Map([['project-2', { completionUnread: true }], ['room-2', { completionUnread: true }]])
  const read = inboxConversations({ roster, list: listWith('project-2', [{ turn: 3, response: 'Read' }]), statuses })
  assert.equal(read[1].unread, false)
  assert.equal(read[2].unread, true)
  const later = inboxConversations({ roster, list: listWith('project-2', [{ turn: 3, response: 'Read' }, { turn: 4, response: 'New' }]), statuses })
  assert.equal(later[1].unread, true)
  assert.equal(later[1].preview, 'New')
})

test('private exchange turns and in-flight prompts never move the completed read boundary', () => {
  const list = listWith('chat', [{ turn: 1, response: 'Public' }, { turn: 2, response: 'Private' }, { turn: 3, prompt: 'Running' }])
  assert.equal(inboxTurn({ list, sessionId: 'chat', hidden: [2], status: { running: true } }), 1)
  assert.equal(inboxTurn({ list: listWith('chat', [{ turn: 2, response: 'Private' }]), sessionId: 'chat', hidden: [2] }), -1)
  const roster = fixture()
  roster.exchangeTurns = { 'project-2': [2] }
  roster.bots[0].conversations[1].preview = 'Private fallback'
  const row = inboxConversations({ roster, list: listWith('project-2', [{ turn: 1, response: 'Public' }, { turn: 2, response: 'Private' }]), completions: {} })[1]
  assert.equal(row.preview, 'Public')
  assert.equal(row.turn, 1)
  assert.equal(row.unread, false)
})

test('a persisted read marker clears the completion watcher across windows and restarts without hiding the next reply', (t) => {
  const roster = createSource(fixture())
  const sessions = createSource(listWith('project-2', [{ turn: 1, response: 'First' }]))
  const statuses = createSource(new Map([['project-2', { completionUnread: true }]]))
  const unread = createSource({})
  const stop = watchBotCompletions({ roster, sessions, statuses, unread })
  t.after(stop)
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
  roster.set({ ...roster.getSnapshot(), inbox: { items: [], reads: { 'project-2': { turn: 1, at: 100 } } } })
  assert.deepEqual(unread.getSnapshot(), {})
  stop()
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  assert.deepEqual(unread.getSnapshot(), {})
  sessions.set(listWith('project-2', [{ turn: 1, response: 'First' }, { turn: 2, response: 'Second' }]))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
})

test('read acknowledgements without an outline clear fallback unread and later session updates can notify', (t) => {
  const team = fixture()
  team.inbox.reads = { 'project-2': { turn: -1, at: 100 } }
  const roster = createSource(team)
  const sessions = createSource({ byId: { 'project-2': { updatedAt: 90 } } })
  const statuses = createSource(new Map([['project-2', { completionUnread: true }]]))
  const unread = createSource({ 'project-2': true })
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  assert.deepEqual(unread.getSnapshot(), {})
  sessions.set({ byId: { 'project-2': { updatedAt: 120 } } })
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
})

test('a late outline for an acknowledged old snapshot stays read, then a new completion is unread', (t) => {
  const team = fixture()
  team.inbox.reads = { 'project-2': { turn: -1, at: 100 } }
  const roster = createSource(team)
  const sessions = createSource({ byId: { 'project-2': { updatedAt: 90 } } })
  const statuses = createSource(new Map([['project-2', { completionUnread: true }]]))
  const unread = createSource({})
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  sessions.set(listWith('project-2', [{ turn: 4, response: 'Old' }], { updatedAt: 90 }))
  assert.deepEqual(unread.getSnapshot(), {})
  assert.equal(inboxConversations({ roster: team, list: sessions.getSnapshot(), statuses: statuses.getSnapshot() })[1].unread, false)
  sessions.set(listWith('project-2', [{ turn: 4, response: 'Old' }, { turn: 5, response: 'New' }], { updatedAt: 120 }))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
})

test('a shared explicit unread marker includes groups and survives a prior read boundary', () => {
  const roster = fixture()
  roster.inbox.reads = { 'room-2': { turn: -1, at: 100, unread: true } }
  const row = inboxConversations({ roster })[2]
  assert.equal(row.manualUnread, true)
  assert.equal(row.unread, true)
  assert.equal(row.state, 'unread')
})

test('a cold secondary conversation keeps its finished preview and timestamp after reloading the window', () => {
  const roster = fixture()
  roster.inbox.conversations = { 'project-2': { lastAt: 200, preview: 'Saved result', lastBotAt: 190, latestTurn: 4, running: false } }
  const row = inboxConversations({ roster, completions: {} })[1]
  assert.equal(row.preview, 'Saved result')
  assert.equal(row.at, 200)
  assert.equal(row.turn, 4)
  assert.equal(row.state, 'finished')
  assert.equal(row.unread, false, 'initial metadata does not replay historical replies without a read boundary')
})

test('Host visible completion metadata restores cold unread after a marker and clears with the new read boundary', () => {
  const roster = fixture()
  roster.inbox.conversations = { 'project-2': { lastAt: 200, preview: 'New result', lastBotAt: 200, latestTurn: 5, running: false } }
  roster.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, true)
  roster.inbox.reads['project-2'] = { turn: 5, at: 210 }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, false)
  roster.inbox.conversations['project-2'] = { lastAt: 250, preview: 'Next result', lastBotAt: 250, latestTurn: 6, running: false }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, true)
})

test('cold metadata uses either a known newer turn or newer completion time without resurrecting an unknown read boundary', () => {
  const roster = fixture()
  roster.inbox.conversations = { 'project-2': { lastAt: 90, preview: 'Result', lastBotAt: 90, latestTurn: 5, running: false } }
  roster.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, true)
  roster.inbox.reads['project-2'] = { turn: -1, at: 100 }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, false)
  roster.inbox.conversations['project-2'] = { lastAt: 150, lastBotAt: 150, preview: 'New result', running: false }
  assert.equal(inboxConversations({ roster, completions: {} })[1].unread, true)
})

test('a private latest turn and running half-response never become a cold completed boundary', () => {
  const roster = fixture()
  roster.exchangeTurns = { 'project-2': [5] }
  roster.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  roster.inbox.conversations = { 'project-2': { lastAt: 150, lastBotAt: 150, latestTurn: 5, preview: 'Private exchange', running: false } }
  const privateRow = inboxConversations({ roster, completions: {} })[1]
  assert.equal(privateRow.unread, false)
  assert.equal(privateRow.turn, undefined)
  assert.equal(privateRow.preview, '')
  roster.inbox.conversations['project-2'] = { lastAt: 160, preview: 'Visible partial response', latestTurn: 6, running: true }
  const runningRow = inboxConversations({ roster, completions: {} })[1]
  assert.equal(runningRow.state, 'working')
  assert.equal(runningRow.unread, false)
  assert.equal(runningRow.turn, undefined)
  assert.equal(runningRow.preview, 'Visible partial response')
})

test('metadata does not restore a completion dot on an actually viewed conversation before its read observer saves', () => {
  const roster = fixture()
  roster.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  roster.inbox.conversations = { 'project-2': { lastAt: 150, lastBotAt: 150, latestTurn: 5, preview: 'Read in chat', running: false } }
  const list = { byId: { 'project-2': { retainedBy: { mainView: 1 } } } }
  assert.equal(inboxConversations({ roster, list, completions: {} })[1].unread, false)
  roster.inbox.reads['project-2'] = { turn: -1, at: 160, unread: true }
  assert.equal(inboxConversations({ roster, list, completions: {} })[1].unread, true, 'an explicit unread choice still wins')
})

test('the sidebar watcher restores a cold secondary reply, clears its saved read marker, and detects the next reply', (t) => {
  const team = fixture()
  team.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  team.inbox.conversations = { 'project-2': { lastAt: 150, lastBotAt: 150, latestTurn: 5, preview: 'New result', running: false } }
  const roster = createSource(team)
  const sessions = createSource({ byId: {} })
  const statuses = createSource(new Map())
  const unread = createSource({})
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
  roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { 'project-2': { turn: 5, at: 160 } } } }))
  assert.deepEqual(unread.getSnapshot(), {})
  roster.set(team => ({ ...team, inbox: { ...team.inbox, conversations: { 'project-2': { lastAt: 170, lastBotAt: 170, latestTurn: 6, preview: 'Next result', running: false } } } }))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
  sessions.set({ byId: { 'project-2': { retainedBy: { mainView: 1 } } } })
  assert.deepEqual(unread.getSnapshot(), {})
  sessions.set({ byId: {} })
  assert.deepEqual(unread.getSnapshot(), {}, 'a local viewing boundary prevents the same metadata reply from resurfacing')
})

test('the cold watcher ignores private and running turns while preserving explicit inactive unread choices', (t) => {
  const team = fixture()
  team.exchangeTurns = { 'project-2': [5] }
  team.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  team.inbox.conversations = { 'project-2': { lastAt: 150, lastBotAt: 150, latestTurn: 5, running: false } }
  const roster = createSource(team)
  const sessions = createSource({ byId: {} })
  const statuses = createSource(new Map())
  const unread = createSource({})
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  assert.deepEqual(unread.getSnapshot(), {})
  roster.set(team => ({ ...team, inbox: { ...team.inbox, conversations: { 'project-2': { lastAt: 160, latestTurn: 6, running: true } } } }))
  assert.deepEqual(unread.getSnapshot(), {})
  roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { 'project-2': { turn: -1, at: 170, unread: true } } } }))
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true })
  sessions.set({ byId: { 'project-2': { retainedBy: { mainView: 1 } } } })
  assert.deepEqual(unread.getSnapshot(), {})
})

test('a newer completed Host tail restores sidebar unread even when a stale local outline and idle status exist', (t) => {
  const team = fixture()
  team.inbox.reads = { 'project-2': { turn: 4, at: 100 } }
  team.inbox.conversations = { 'project-2': { latestTurn: 4, lastBotAt: 90, lastAt: 90, preview: 'Read result', running: false } }
  const roster = createSource(team)
  const sessions = createSource(listWith('project-2', [{ turn: 0, response: 'Read result', _synthetic: true }], { updatedAt: 90 }))
  const statuses = createSource(new Map([['project-2', {}]]))
  const unread = createSource({})
  t.after(watchBotCompletions({ roster, sessions, statuses, unread }))
  assert.deepEqual(unread.getSnapshot(), {})
  roster.set(team => ({ ...team, inbox: { ...team.inbox, conversations: { 'project-2': { latestTurn: 5, lastBotAt: 150, lastAt: 150, preview: 'New result', running: false } } } }))
  assert.equal(inboxConversations({ roster: roster.getSnapshot(), list: sessions.getSnapshot(), statuses: statuses.getSnapshot(), completions: unread.getSnapshot() })[1].unread, true)
  assert.deepEqual(unread.getSnapshot(), { 'project-2': true }, 'sidebar agrees with Inbox while its local projection catches up')
  roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { 'project-2': { turn: 5, at: 160 } } } }))
  assert.deepEqual(unread.getSnapshot(), {}, 'the persistent read still wins over the stale tail')
})
