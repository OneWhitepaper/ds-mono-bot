import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { createSource } from '../src/client/sources.js'
import { watchInboxReads } from '../src/client/inbox-read-watch.js'

function fixture(extra = {}) {
  const roster = createSource({
    bots: [{ id: 'bot', sessionId: 'bot-2', conversations: [{ id: 'project', sessionId: 'project-2' }] }],
    rooms: [{ id: 'room', sessionId: 'room-2' }],
    inbox: { items: [], reads: { 'bot-2': { turn: 0, at: 1 }, 'project-2': { turn: -1, at: 2, unread: true }, 'room-2': { turn: -1, at: 2, unread: true } } },
  })
  const sessions = createSource({ byId: Object.fromEntries(['bot-2', 'project-2', 'room-2'].map(id => [id, {
    id, retainedBy: { mainView: id === 'project-2' ? 1 : 0 }, projectionValues: { turnOutline: [{ turn: 0, response: 'Reply' }] },
  }])) })
  const statuses = createSource(new Map())
  const ui = createSource({})
  const calls = []
  const errors = []
  const actions = { inboxMarkRead: async rows => { calls.push(rows) }, reportError: error => { errors.push(error) } }
  const context = { roster, sessions, statuses, ui, actions, delay: 2, ...extra }
  const view = (id) => sessions.set(list => ({ ...list, byId: Object.fromEntries(Object.entries(list.byId).map(([key, row]) => [key, { ...row, retainedBy: { mainView: key === id ? 1 : 0 } }])) }))
  return { ...context, calls, errors, view }
}

test('viewing a secondary conversation or group acknowledges only its own persisted unread marker', async (t) => {
  const ctx = fixture()
  t.after(watchInboxReads(ctx))
  await wait(20)
  assert.deepEqual(ctx.calls.map(rows => rows.map(row => [row.id, row.sessionId, row.turn])), [[['project', 'project-2', 0]]])
  ctx.statuses.set(new Map([['project-2', { running: false }]]))
  ctx.roster.set(team => ({ ...team }))
  await wait(20)
  assert.equal(ctx.calls.length, 1, 'unchanged markers do not write on every status or roster update')
  ctx.view('room-2')
  await wait(20)
  assert.equal(ctx.calls[1][0].roomId, 'room')
})

test('covered conversations stay unread, while a docked inbox still allows reading the visible chat', async (t) => {
  const ctx = fixture()
  ctx.ui.set({ inbox: true, inboxDocked: true, inboxOverlay: true })
  t.after(watchInboxReads(ctx))
  await wait(15)
  assert.equal(ctx.calls.length, 0)
  ctx.ui.set(state => ({ ...state, inboxOverlay: false }))
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  ctx.view('room-2')
  ctx.ui.set({ settings: 'appearance' })
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  ctx.ui.set({ inbox: true })
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  ctx.ui.set({})
  await wait(15)
  assert.equal(ctx.calls.length, 2)
})

test('navigation and disposal cancel debounced reads before the source is actually shown', async () => {
  const ctx = fixture({ delay: 10 })
  ctx.ui.set({ inboxTarget: 'room-2' })
  const stop = watchInboxReads(ctx)
  await wait(15)
  assert.equal(ctx.calls.length, 0, 'the previously retained chat is not read while navigation catches up')
  ctx.view('room-2')
  ctx.view('bot-2')
  await wait(15)
  assert.equal(ctx.calls.length, 0, 'the Bot marker already covers its visible turn')
  ctx.view('room-2')
  stop()
  await wait(15)
  assert.equal(ctx.calls.length, 0)
})

test('existing read boundaries advance for new visible completions without persisting every ordinary chat', async (t) => {
  const ctx = fixture()
  ctx.view('bot-2')
  t.after(watchInboxReads(ctx))
  await wait(15)
  assert.equal(ctx.calls.length, 0)
  ctx.sessions.set(list => ({ ...list, byId: { ...list.byId, 'bot-2': { ...list.byId['bot-2'], projectionValues: { turnOutline: [{ turn: 0, response: 'Old' }, { turn: 1, response: 'New' }] } } } }))
  await wait(15)
  assert.equal(ctx.calls[0][0].turn, 1)
  ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: {} } }))
  ctx.sessions.set(list => ({ ...list, byId: { ...list.byId, 'bot-2': { ...list.byId['bot-2'], projectionValues: { turnOutline: [{ turn: 2, response: 'Normal reply' }] } } } }))
  await wait(15)
  assert.equal(ctx.calls.length, 1)
})

test('an acknowledgement can update its own sources synchronously and serializes a completion arriving in flight', async (t) => {
  const ctx = fixture()
  let release
  ctx.actions.inboxMarkRead = async rows => {
    ctx.calls.push(rows)
    if (ctx.calls.length === 1) await new Promise(resolve => { release = resolve })
    ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { ...team.inbox.reads, [rows[0].sessionId]: { turn: rows[0].turn, at: 100 } } } }))
  }
  t.after(watchInboxReads(ctx))
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  ctx.sessions.set(list => ({ ...list, byId: { ...list.byId, 'project-2': { ...list.byId['project-2'], projectionValues: { turnOutline: [{ turn: 0, response: 'Old' }, { turn: 1, response: 'New' }] } } } }))
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  release()
  await wait(20)
  assert.equal(ctx.calls.length, 2)
  assert.equal(ctx.calls[1][0].turn, 1)
  assert.deepEqual(ctx.errors, [])
})

test('failed acknowledgements are reported once and read-only teams never write', async (t) => {
  const ctx = fixture()
  ctx.actions.inboxMarkRead = async () => { ctx.calls.push('failed'); throw new Error('Offline') }
  t.after(watchInboxReads(ctx))
  await wait(15)
  ctx.statuses.set(new Map([['project-2', { running: true }]]))
  await wait(15)
  assert.equal(ctx.calls.length, 1)
  assert.equal(ctx.errors[0].message, 'Offline')
  ctx.roster.set(team => ({ ...team, readOnly: true }))
  ctx.view('room-2')
  await wait(15)
  assert.equal(ctx.calls.length, 1)
})

test('marking a visible conversation unread persists until leaving and revisiting it', async (t) => {
  const ctx = fixture()
  ctx.ui.set({ inbox: true, inboxDocked: true })
  ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { ...team.inbox.reads, 'project-2': { turn: 0, at: 10 } } } }))
  t.after(watchInboxReads(ctx))
  await wait(15)
  assert.equal(ctx.calls.length, 0)
  ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { ...team.inbox.reads, 'project-2': { turn: -1, at: 11, unread: true } } } }))
  ctx.statuses.set(new Map([['project-2', { completionUnread: true }]]))
  await wait(20)
  assert.equal(ctx.calls.length, 0, 'a user unread choice is not cleared by the already visible chat')
  ctx.view('bot-2')
  await wait(10)
  ctx.view('project-2')
  await wait(20)
  assert.equal(ctx.calls.length, 1)
  assert.equal(ctx.calls[0][0].sessionId, 'project-2')
})

test('a group explicitly marked unread during the visit is read after coverage hides and reveals it', async (t) => {
  const ctx = fixture()
  ctx.view('room-2')
  ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { ...team.inbox.reads, 'room-2': { turn: 0, at: 10 } } } }))
  t.after(watchInboxReads(ctx))
  ctx.roster.set(team => ({ ...team, inbox: { ...team.inbox, reads: { ...team.inbox.reads, 'room-2': { turn: -1, at: 11, unread: true } } } }))
  await wait(15)
  assert.equal(ctx.calls.length, 0)
  ctx.ui.set({ inbox: true, inboxDocked: true, inboxOverlay: true })
  await wait(10)
  ctx.ui.set({ inbox: true, inboxDocked: true, inboxOverlay: false })
  await wait(15)
  assert.equal(ctx.calls[0][0].roomId, 'room')
})

test('unfocused or hidden windows do not read, focus and visibility listeners resume and clean up', async () => {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const events = new Map()
  const target = scope => ({
    addEventListener: (type, listener) => { events.set(`${scope}:${type}`, listener) },
    removeEventListener: (type, listener) => { if (events.get(`${scope}:${type}`) === listener) events.delete(`${scope}:${type}`) },
  })
  let focused = false
  const doc = { ...target('document'), hidden: false, visibilityState: 'visible', hasFocus: () => focused }
  globalThis.document = doc
  globalThis.window = target('window')
  const ctx = fixture()
  const stop = watchInboxReads(ctx)
  try {
    await wait(15)
    assert.equal(ctx.calls.length, 0)
    focused = true
    events.get('window:focus')()
    await wait(15)
    assert.equal(ctx.calls.length, 1)
    focused = false
    events.get('window:blur')()
    ctx.view('room-2')
    await wait(15)
    assert.equal(ctx.calls.length, 1)
    focused = true
    doc.visibilityState = 'hidden'
    events.get('document:visibilitychange')()
    events.get('window:focus')()
    await wait(15)
    assert.equal(ctx.calls.length, 1)
    doc.visibilityState = 'visible'
    events.get('document:visibilitychange')()
    await wait(15)
    assert.equal(ctx.calls.length, 2)
  } finally {
    stop()
    globalThis.document = previousDocument
    globalThis.window = previousWindow
  }
  assert.equal(events.size, 0)
})
