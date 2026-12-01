import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve() }
const pending = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('') : value && typeof value === 'object' ? textOf(value.children ?? []) : ''
function all(tree, matches, found = []) {
  if (Array.isArray(tree)) { for (const child of tree) all(child, matches, found); return found }
  if (!tree || typeof tree !== 'object') return found
  if (matches(tree)) found.push(tree)
  all(tree.children ?? [], matches, found)
  return found
}
const button = (tree, label) => all(tree, node => node.type === 'button' && (textOf(node) === label || node.props['aria-label'] === label))[0]
const field = tree => all(tree, node => node.type === 'textarea')[0]
const form = tree => all(tree, node => node.type === 'form')[0]
const submit = tree => form(tree).props.onSubmit({ preventDefault() {} })
const row = { id: 'project', botId: 'bot', sessionId: 'project-session', title: 'Project', turn: 3, unread: true }
const roster = { bots: [{ id: 'bot', name: 'Writer', conversations: [
  { id: 'project', sessionId: 'project-session', parts: ['project-old'] },
  { id: 'other', sessionId: 'other-session', parts: ['other'] },
  { id: 'second', sessionId: 'second' },
] }], rooms: [{ id: 'room', name: 'Desk' }] }

async function setup(t, initialActions = {}) {
  const previous = { window: globalThis.window, document: globalThis.document }
  const listeners = new Map()
  const dom = {
    addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener) },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener) },
  }
  let focused = true
  globalThis.window = { ...dom }
  globalThis.document = { ...dom, visibilityState: 'visible', hasFocus: () => focused }
  const code = await loadClientBundle("export { InboxDetail } from './src/client/inbox-detail.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, () => harness.React)
  const actions = { inboxContext: async () => ({ messages: [] }), send: async () => {}, ...initialActions }
  const props = { row, roster, actions, onBack() {} }
  const draw = changes => { Object.assign(props, changes); return harness.render(harness.React.createElement(module.exports.InboxDetail, props)) }
  t.after(() => { harness.unmount(); Object.assign(globalThis, previous) })
  return {
    draw, props, actions,
    focus(value) { focused = value; for (const listener of listeners.get(value ? 'focus' : 'blur') ?? []) listener() },
    visible(value) { document.visibilityState = value ? 'visible' : 'hidden'; for (const listener of listeners.get('visibilitychange') ?? []) listener() },
  }
}

test('context for a previous selection cannot appear in the current inbox detail', async t => {
  const a = pending()
  const b = pending()
  const { draw } = await setup(t, { inboxContext: item => item.id === 'project' ? a.promise : b.promise })
  draw()
  await settle()
  draw({ row: { ...row, id: 'other', sessionId: 'other-session', title: 'Other' } })
  await settle()
  b.resolve({ messages: [{ seq: 6, text: 'The current conversation', who: 'User' }] })
  await settle()
  let tree = draw()
  assert.match(textOf(tree), /The current conversation/)
  a.resolve({ messages: [{ seq: 2, text: 'Previous private context', who: 'Writer' }] })
  await settle()
  tree = draw()
  assert.match(textOf(tree), /The current conversation/)
  assert.doesNotMatch(textOf(tree), /Previous private context/)
})

test('reply keeps its draft over live refresh, targets the exact secondary conversation, and prevents double sends', async t => {
  const send = pending()
  const calls = []
  const { draw } = await setup(t, { send: (sessionId, text) => { calls.push({ sessionId, text }); return send.promise } })
  draw()
  await settle()
  let tree = draw()
  field(tree).props.onChange({ target: { value: '  Continue in this project  ' } })
  tree = draw({ row: { ...row, title: 'Updated project' } })
  assert.equal(field(tree).props.value, '  Continue in this project  ')
  submit(tree)
  submit(tree)
  tree = draw()
  submit(tree)
  assert.deepEqual(calls, [{ sessionId: 'project-session', text: 'Continue in this project' }])
  assert.equal(button(tree, 'Sending…').props.disabled, true)
  send.resolve()
  await settle()
  tree = draw()
  assert.equal(field(tree).props.value, '')
  assert.match(textOf(tree), /Reply sent/)
})

test('a failed reply retains its text for retry and group replies use the group instead of a member session', async t => {
  const calls = []
  const { draw } = await setup(t, { send: async (sessionId, text) => { calls.push({ sessionId, text }); if (calls.length === 1) throw new Error('Connection lost') } })
  draw({ row: { ...row, roomId: 'room', sessionId: 'member-work' } })
  await settle()
  let tree = draw()
  field(tree).props.onChange({ target: { value: 'Team update' } })
  tree = draw()
  submit(tree)
  await settle()
  tree = draw()
  assert.equal(field(tree).props.value, 'Team update')
  assert.match(textOf(tree), /Connection lost/)
  submit(tree)
  await settle()
  draw()
  assert.deepEqual(calls, [{ sessionId: 'room', text: 'Team update' }, { sessionId: 'room', text: 'Team update' }])
})

test('leaving a detail during a send never clears a different conversation draft', async t => {
  const send = pending()
  const { draw } = await setup(t, { send: () => send.promise })
  draw()
  await settle()
  let tree = draw()
  field(tree).props.onChange({ target: { value: 'First draft' } })
  tree = draw()
  submit(tree)
  tree = draw({ row: { ...row, id: 'second', sessionId: 'second' } })
  field(tree).props.onChange({ target: { value: 'Keep this new draft' } })
  send.resolve()
  await settle()
  tree = draw()
  assert.equal(field(tree).props.value, 'Keep this new draft')
  assert.doesNotMatch(textOf(tree), /Reply sent/)
})

test('reading waits for two uninterrupted focused and visible seconds; explicit unread cancels it', async t => {
  const reads = []
  const unreads = []
  let backs = 0
  const { draw, focus, visible } = await setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  draw({ onRead: item => reads.push(item.id), onUnread: item => unreads.push(item.id), onBack: () => { backs += 1 } })
  await settle()
  draw()
  t.mock.timers.tick(1500)
  focus(false)
  t.mock.timers.tick(2500)
  await settle()
  assert.deepEqual(reads, [])
  focus(true)
  t.mock.timers.tick(1500)
  visible(false)
  t.mock.timers.tick(2500)
  await settle()
  assert.deepEqual(reads, [])
  visible(true)
  t.mock.timers.tick(2000)
  await settle()
  assert.deepEqual(reads, ['project'])
  draw({ row: { ...row, turn: 4 } })
  await settle()
  let tree = draw()
  button(tree, 'Mark as unread').props.onClick()
  await settle()
  t.mock.timers.tick(3000)
  await settle()
  tree = draw()
  assert.deepEqual(reads, ['project'])
  assert.deepEqual(unreads, ['project'])
  assert.equal(backs, 1)
})

test('switching a detail cancels its deferred read', async t => {
  const reads = []
  const { draw } = await setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  draw({ onRead: item => reads.push(item.id) })
  await settle()
  draw()
  t.mock.timers.tick(1000)
  draw({ row: { ...row, id: 'other', sessionId: 'other' } })
  await settle()
  draw()
  t.mock.timers.tick(1000)
  await settle()
  assert.deepEqual(reads, [])
  t.mock.timers.tick(1000)
  await settle()
  assert.deepEqual(reads, ['other'])
})

test('message navigation preserves exact message IDs and history never repeats a settled action', async t => {
  const message = { messageId: 'line:12', text: 'Exact group post', who: 'Writer' }
  const opened = []
  let rendered = 0
  const { draw } = await setup(t, { inboxContext: async () => ({ messages: [message] }) })
  const history = { ...row, kind: 'approval', ref: 'request', resolvedAt: Date.now() }
  draw({ row: history, onOpen: (item, original) => opened.push({ item, original }), renderAction: () => { rendered += 1; return null } })
  await settle()
  const tree = draw()
  assert.match(textOf(tree), /This item is no longer waiting/)
  assert.equal(rendered, 0)
  button(tree, 'Open message in chat').props.onClick()
  await settle()
  assert.deepEqual(opened, [{ item: history, original: message }])
})

test('archived, deleted and read-only conversations expose context without a reply composer', async t => {
  const { draw } = await setup(t, { inboxContext: async () => ({ messages: [{ text: 'Saved context' }] }) })
  draw({ roster: { ...roster, readOnly: 'Another host owns this team' } })
  await settle()
  let tree = draw()
  assert.equal(field(tree), undefined)
  assert.match(textOf(tree), /Saved context/)
  assert.match(textOf(tree), /This team is read-only/)
  tree = draw({ row: { ...row, archived: true }, roster })
  assert.equal(field(tree), undefined)
  assert.match(textOf(tree), /This conversation is archived/)
  draw({ row, roster: { bots: [], rooms: [] } })
  await settle()
  tree = draw()
  assert.equal(field(tree), undefined)
  assert.equal(button(tree, 'Open in chat').props.disabled, true)
  assert.match(textOf(tree), /This conversation is no longer available/)
})

test('context load errors have a working retry without exposing the previous conversation', async t => {
  let calls = 0
  const { draw } = await setup(t, { inboxContext: async () => { calls += 1; if (calls === 1) throw new Error('Temporary failure'); return { messages: [{ text: 'Recovered context' }] } } })
  draw()
  await settle()
  let tree = draw()
  assert.match(textOf(tree), /Temporary failure/)
  button(tree, 'Retry').props.onClick()
  draw()
  await settle()
  tree = draw()
  assert.match(textOf(tree), /Recovered context/)
  assert.doesNotMatch(textOf(tree), /Temporary failure/)
})

test('a removed secondary conversation cannot read or reply through its surviving Bot', async t => {
  const calls = []
  const { draw } = await setup(t, { inboxContext: async item => { calls.push(item.sessionId); return { messages: [{ text: 'Old context' }] } } })
  draw({ row: { ...row, conversation: { id: 'project', sessionId: 'project-session' } } })
  await settle()
  let tree = draw()
  assert.ok(field(tree))
  draw({ roster: { ...roster, bots: [{ ...roster.bots[0], conversations: roster.bots[0].conversations.filter(item => item.id !== 'project') }] } })
  await settle()
  tree = draw()
  assert.equal(field(tree), undefined)
  assert.equal(button(tree, 'Open in chat').props.disabled, true)
  assert.match(textOf(tree), /This conversation is no longer available/)
  assert.doesNotMatch(textOf(tree), /Old context/)
  assert.deepEqual(calls, ['project-session'])
})

test('rotating a conversation part preserves its reply draft and refreshes source context', async t => {
  const calls = []
  const { draw } = await setup(t, { inboxContext: async item => { calls.push(item.sessionId); return { messages: [{ text: item.sessionId }] } } })
  draw()
  await settle()
  let tree = draw()
  field(tree).props.onChange({ target: { value: 'Keep this across the new part' } })
  const next = { ...row, sessionId: 'project-next' }
  draw({ row: next, roster: { ...roster, bots: [{ ...roster.bots[0], conversations: roster.bots[0].conversations.map(item => item.id === 'project' ? { ...item, sessionId: 'project-next', parts: [...item.parts, 'project-session'] } : item) }] } })
  await settle()
  tree = draw()
  assert.equal(field(tree).props.value, 'Keep this across the new part')
  assert.match(textOf(tree), /project-next/)
  assert.deepEqual(calls, ['project-session', 'project-next'])
})

test('a pending background task keeps its source navigation without allowing direct chat replies', async t => {
  const opened = []
  const { draw } = await setup(t)
  const task = { id: 'approval:task', kind: 'approval', botId: 'bot', taskId: 'background', sessionId: 'task-session' }
  draw({ row: task, onOpen: item => opened.push(item) })
  await settle()
  const tree = draw()
  assert.equal(field(tree), undefined)
  assert.equal(button(tree, 'Open in chat').props.disabled, false)
  assert.match(textOf(tree), /Open in chat to continue/)
  assert.doesNotMatch(textOf(tree), /This conversation is no longer available/)
  button(tree, 'Open in chat').props.onClick()
  await settle()
  assert.deepEqual(opened, [task])
})

test('a failed automatic read can be retried explicitly without sending or losing the reply draft', async t => {
  const retry = pending()
  let reads = 0
  let sends = 0
  const { draw, focus } = await setup(t, { inboxContext: async () => ({ messages: [{ text: 'Keep this context', who: 'Writer' }] }), send: async () => { sends += 1 } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  draw({ onRead: async () => { reads += 1; if (reads === 1) throw new Error('Read marker was not saved'); return retry.promise } })
  await settle()
  let tree = draw()
  field(tree).props.onChange({ target: { value: 'Keep my unsent reply' } })
  draw()
  t.mock.timers.tick(2000)
  await settle()
  tree = draw()
  assert.match(textOf(tree), /Read marker was not saved/)
  assert.equal(field(tree).props.value, 'Keep my unsent reply')
  focus(false)
  focus(true)
  t.mock.timers.tick(4000)
  await settle()
  assert.equal(reads, 1, 'a failed automatic save does not loop')
  button(tree, 'Mark as read').props.onClick()
  button(tree, 'Mark as read').props.onClick()
  await settle()
  tree = draw()
  assert.equal(reads, 2)
  assert.equal(button(tree, 'Mark as read').props.disabled, true)
  assert.match(textOf(tree), /Keep this context/)
  assert.equal(field(tree).props.value, 'Keep my unsent reply')
  retry.resolve()
  await settle()
  tree = draw()
  assert.doesNotMatch(textOf(tree), /Read marker was not saved/)
  focus(false)
  focus(true)
  t.mock.timers.tick(4000)
  await settle()
  assert.equal(reads, 2, 'a successful boundary is not automatically saved again')
  assert.equal(sends, 0)
  assert.equal(field(tree).props.value, 'Keep my unsent reply')
  assert.equal(row.unread, true, 'only the persisted source update changes unread state')
})

test('marking unread while a read save is in flight persists unread last', async t => {
  const read = pending()
  const order = []
  const { draw } = await setup(t)
  draw({ onRead: async () => { await read.promise; order.push('read') }, onUnread: async () => { order.push('unread') }, onBack: () => order.push('back') })
  await settle()
  const tree = draw()
  button(tree, 'Mark as read').props.onClick()
  button(tree, 'Mark as unread').props.onClick()
  await settle()
  assert.deepEqual(order, [])
  read.resolve()
  await settle()
  assert.deepEqual(order, ['read', 'unread', 'back'])
})
