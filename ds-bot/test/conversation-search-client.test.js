import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const pending = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
function find(tree, match) {
  if (Array.isArray(tree)) { for (const child of tree) { const found = find(child, match); if (found) return found } return undefined }
  if (!tree || typeof tree !== 'object') return undefined
  return match(tree) ? tree : find(tree.children ?? [], match)
}
const content = tree => typeof tree === 'string' ? tree : Array.isArray(tree) ? tree.map(content).join(' ') : tree && typeof tree === 'object' ? content(tree.children ?? []) : ''

async function setup(t) {
  const oldWindow = globalThis.window
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  const code = await loadClientBundle(`
    export { ConversationSearch } from './src/client/conversation-search.js'
    export { ConversationMemoryPanel } from './src/client/conversation-memory-panel.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, id => id === 'react-dom' ? { createPortal: element => element } : harness.React)
  t.after(() => { harness.unmount(); globalThis.window = oldWindow })
  return { harness, ...module.exports }
}

test('a slower search response never replaces the results of a newer query', async t => {
  const { harness, ConversationSearch } = await setup(t)
  const first = pending()
  const second = pending()
  const calls = []
  const actions = { searchConversations: body => { calls.push(body); return calls.length === 1 ? first.promise : second.promise } }
  const draw = () => harness.render(harness.React.createElement(ConversationSearch, { actions, roster: { bots: [], rooms: [] }, onClose() {}, initialFilters: { query: 'old' } }))
  let tree = draw()
  await wait(240)
  find(tree, node => node.type === 'input' && node.props['aria-label'] === 'Search all conversations').props.onChange({ target: { value: 'new' } })
  draw()
  await wait(240)
  second.resolve({ hits: [{ sessionId: 'new', seq: 1, time: 1, title: 'Newest', snippet: 'New result' }], cursor: null })
  await wait(0)
  tree = draw()
  assert.match(content(tree), /New result/)
  first.resolve({ hits: [{ sessionId: 'old', seq: 1, time: 1, title: 'Oldest', snippet: 'Stale result' }], cursor: null })
  await wait(0)
  tree = draw()
  assert.match(content(tree), /New result/)
  assert.doesNotMatch(content(tree), /Stale result/)
})

test('notes loaded for the previous conversation cannot appear after switching conversations', async t => {
  const { harness, ConversationMemoryPanel } = await setup(t)
  const a = pending()
  const b = pending()
  const actions = { conversationMemoryView: body => body.conversationId === 'a' ? a.promise : b.promise }
  const draw = conversationId => harness.render(harness.React.createElement(ConversationMemoryPanel, { actions, botId: 'bot', conversationId, title: conversationId, onClose() {} }))
  draw('a')
  draw('b')
  b.resolve({ revision: 2, entries: [{ id: 'b-note', text: 'B only' }] })
  await wait(0)
  let tree = draw('b')
  assert.match(content(tree), /B only/)
  a.resolve({ revision: 1, entries: [{ id: 'a-note', text: 'A private note' }] })
  await wait(0)
  tree = draw('b')
  assert.match(content(tree), /B only/)
  assert.doesNotMatch(content(tree), /A private note/)
})

test('read-only conversation notes remain readable without edit, delete, or add controls', async t => {
  const { harness, ConversationMemoryPanel } = await setup(t)
  const actions = { conversationMemoryView: async () => ({ revision: 1, entries: [{ id: 'saved', text: 'Saved project fact' }] }) }
  const draw = () => harness.render(harness.React.createElement(ConversationMemoryPanel, { actions, botId: 'bot', conversationId: 'project', title: 'Project', readOnly: 'Another host owns this team', onClose() {} }))
  draw()
  await wait(0)
  const tree = draw()
  assert.match(content(tree), /Saved project fact/)
  assert.equal(find(tree, node => node.type === 'form'), undefined)
  assert.equal(find(tree, node => node.props?.['aria-label'] === 'Edit'), undefined)
  assert.equal(find(tree, node => node.props?.['aria-label'] === 'Delete'), undefined)
})

test('search keeps the exact message viewer until Open conversation successfully navigates and closes', async t => {
  const { harness, ConversationSearch } = await setup(t)
  const navigation = pending()
  const hit = { botId: 'bot', conversationId: 'project', sessionId: 'project-old', seq: 7, time: 1, title: 'Project', snippet: 'Exact old message' }
  const opened = []
  let closed = 0
  const actions = {
    searchConversations: async () => ({ hits: [hit], cursor: null }),
    readConversation: async () => ({ exact: true, messages: [{ ...hit, who: 'User', text: 'Exact old message with neighboring context' }] }),
  }
  const draw = () => harness.render(harness.React.createElement(ConversationSearch, {
    actions, roster: { bots: [], rooms: [] }, initialFilters: { query: 'old message' },
    onClose: () => { closed += 1 }, onOpenHit: picked => { opened.push(picked); return navigation.promise },
  }))
  draw()
  await wait(240)
  let tree = draw()
  find(tree, node => node.props?.className === 'bt-gs-row').props.onClick()
  await wait(0)
  tree = draw()
  assert.match(content(tree), /Exact old message with neighboring context/)
  assert.equal(closed, 0)
  find(tree, node => node.type === 'button' && content(node) === 'Open conversation').props.onClick()
  assert.deepEqual(opened, [hit])
  assert.equal(closed, 0)
  navigation.resolve(true)
  await wait(180)
  assert.equal(closed, 1)
})
