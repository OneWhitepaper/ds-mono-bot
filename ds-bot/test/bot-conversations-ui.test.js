import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { indexRoster } from '../src/client/sources.js'

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/client/bot-conversations.js'; export { SchedulesPage } from './src/client/schedules.js'; export { installLocale, loadAllLocales } from './src/client/i18n.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let current
const slot = make => current.slots[current.index++] ??= make()
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  createContext: value => ({ value }), useContext: context => context.value,
  useState: initial => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: value => slot(() => ({ current: value })),
  useEffect: (run, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || !deps || deps.some((value, index) => value !== cell.deps[index])) {
      current.effects.push(() => { cell.stop?.(); cell.stop = run(); cell.deps = deps })
    }
  },
  useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn, useId: () => 'test',
  useSyncExternalStore: (subscribe, get) => get(),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {},
  window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: true }) },
  document: { addEventListener() {}, removeEventListener() {}, querySelector: () => null, documentElement: { setAttribute() {}, removeAttribute() {} } },
  setTimeout: () => 0, clearTimeout() {},
})
const { BotConversations, ConversationMenu, ConversationEditor, SchedulesPage, installLocale } = module.exports
await module.exports.loadAllLocales()
const mount = (Component, props) => {
  const instance = { slots: [], effects: [], props, render() {
    instance.index = 0
    current = instance
    const tree = Component(instance.props)
    current = undefined
    for (const run of instance.effects.splice(0)) run()
    return tree
  } }
  return instance
}
const all = (node, check) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.props?.children, check)]
}
const text = node => Array.isArray(node) ? node.map(text).join('') : node && typeof node === 'object' ? text(node.props?.children) : String(node ?? '')
const plain = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))
const roster = indexRoster({ bots: [{ id: 'bot', name: 'Writer', sessionId: 'main-2', conversations: [
  { id: 'bot', botId: 'bot', title: 'Main', sessionId: 'main-2', isMain: true },
  { id: 'project', botId: 'bot', title: 'Project', sessionId: 'project-2', parts: ['project-1'], workDir: '/project' },
  { id: 'old', botId: 'bot', title: 'Old work', sessionId: 'old-1', archived: true },
] }], rooms: [] })

test('a conversation trajectory remains readable in read-only mode and uses its current part', () => {
  const opened = []
  const tree = ConversationMenu({ menu: { id: 'project', botId: 'bot' }, roster: { ...roster, readOnly: true }, actions: { closeMenu() {}, openSessionTrace: id => opened.push(id) } })
  const trajectory = all(tree, node => node.type === 'button' && text(node) === 'Trajectory')[0]
  assert.ok(trajectory)
  assert.equal(trajectory.props.disabled, false)
  trajectory.props.onClick()
  assert.deepEqual(opened, ['project-2'])
})

test('each Bot lists independent conversations, selects their current parts and can reveal archives', () => {
  const opened = []
  const actions = { openConversation: (...args) => opened.push(args), newBotConversation: id => opened.push(['new', id]) }
  const view = mount(BotConversations, { bot: roster.bots[0], actions, useSessionRetainInfo: (id, pick) => pick({ retainedBy: { mainView: id === 'project-2' ? 1 : 0 } }), useSessionStatus: pick => pick(new Map([['project-2', { running: true }]])) })
  let tree = view.render()
  let rows = all(tree, node => node.type?.name === 'ConversationRow')
  assert.deepEqual(rows.map(row => row.props.conversation.id), ['bot', 'project'])
  const project = rows[1].type(rows[1].props)
  assert.equal(project.props['data-active'], true)
  all(project, node => node.type === 'button')[0].props.onClick()
  all(tree, node => node.props?.['aria-label'] === 'New conversation with Writer')[0].props.onClick()
  assert.deepEqual(opened, [['bot', 'project'], ['new', 'bot']])
  all(tree, node => node.type === 'button' && text(node).startsWith('Archived conversations'))[0].props.onClick()
  tree = view.render()
  rows = all(tree, node => node.type?.name === 'ConversationRow')
  assert.deepEqual(rows.map(row => row.props.conversation.id), ['old'])
})

test('restoring the last archived conversation keeps a way back to the active list', () => {
  const view = mount(BotConversations, { bot: roster.bots[0], actions: { openConversation() {} } })
  all(view.render(), node => node.type === 'button' && text(node).startsWith('Archived conversations'))[0].props.onClick()
  assert.equal(all(view.render(), node => node.type?.name === 'ConversationRow')[0].props.conversation.id, 'old')
  view.props = { ...view.props, bot: { ...view.props.bot, conversations: view.props.bot.conversations.map(conversation => ({ ...conversation, archived: false })) } }
  const back = all(view.render(), node => node.type === 'button' && text(node) === 'Back to conversations')[0]
  assert.ok(back)
  back.props.onClick()
  assert.deepEqual(all(view.render(), node => node.type?.name === 'ConversationRow').map(node => node.props.conversation.id), ['bot', 'project', 'old'])
})

test('the archive shortcut waits for the selected conversation to save without opening the clicked row', async () => {
  const calls = []
  let finish
  const view = mount(BotConversations, { bot: roster.bots[0], actions: {
    openConversation: (...args) => calls.push(['open-conversation', ...args]),
    updateConversation: (...args) => { calls.push(['update', ...args]); return new Promise(resolve => { finish = resolve }) },
    openSession: id => calls.push(['open-main', id]),
    reportError: error => { throw error },
  } })
  const row = all(view.render(), node => node.type?.name === 'ConversationRow').find(node => node.props.conversation.id === 'project')
  const shortcut = all(row.type(row.props), node => node.props?.['aria-label'] === 'Archive conversation')[0]
  shortcut.props.onClick({ preventDefault: () => calls.push(['prevent']), stopPropagation: () => calls.push(['stop']) })
  assert.deepEqual(plain(calls), [['prevent'], ['stop'], ['update', 'bot', 'project', { archived: true }]])
  finish()
  await tick()
  assert.deepEqual(plain(calls.at(-1)), ['open-main', 'bot'])
})

test('the archive shortcut preserves the view on failure and reports why archiving was refused', async () => {
  const failure = new Error('Conversation still has unfinished work')
  const calls = []
  const view = mount(BotConversations, { bot: roster.bots[0], actions: {
    openConversation() {}, updateConversation: async () => { throw failure },
    openSession: () => calls.push('opened'), reportError: (...args) => calls.push(args),
  } })
  const row = all(view.render(), node => node.type?.name === 'ConversationRow').find(node => node.props.conversation.id === 'project')
  all(row.type(row.props), node => node.props?.['aria-label'] === 'Archive conversation')[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  await tick()
  assert.deepEqual(calls, [[failure, 'conversation']])
})

test('main, archived and read-only conversations do not expose a direct archive action', () => {
  for (const options of [{}, { readOnly: true }, { roster: { ...roster, readOnly: true } }]) {
    const view = mount(BotConversations, { bot: roster.bots[0], actions: { openConversation() {} }, ...options })
    const rows = all(view.render(), node => node.type?.name === 'ConversationRow')
    const shortcuts = rows.map(row => all(row.type(row.props), node => node.props?.['aria-label'] === 'Archive conversation').length)
    assert.deepEqual(shortcuts, options.readOnly || options.roster?.readOnly ? [0, 0] : [0, 1])
    all(view.render(), node => node.type === 'button' && text(node).startsWith('Archived conversations'))[0].props.onClick()
    const archived = all(view.render(), node => node.type?.name === 'ConversationRow')[0]
    assert.equal(all(archived.type(archived.props), node => node.props?.['aria-label'] === 'Archive conversation').length, 0)
  }
})

test('conversation unread dots follow their own completion and pending state and stay hidden when active', () => {
  const renderRows = (extra = {}) => {
    const view = mount(BotConversations, { bot: roster.bots[0], roster,
      actions: { openConversation() {} }, useBotCompletions: pick => pick({ 'project-2': true }),
      useWork: pick => pick({ approvals: [{ sessionId: 'main-2', answerable: true }] }), ...extra })
    return all(view.render(), node => node.type?.name === 'ConversationRow').map(row => row.type(row.props))
  }
  const dots = rows => rows.map(row => all(row, node => node.props?.['aria-label'] === 'Unread activity').length)
  assert.deepEqual(dots(renderRows()), [1, 1])
  assert.deepEqual(dots(renderRows({ useWork: pick => pick({ approvals: [] }) })), [0, 1])
  assert.deepEqual(dots(renderRows({ useWork: pick => pick({ approvals: [] }), useSessionRetainInfo: (id, pick) => pick({ retainedBy: { mainView: id === 'project-2' ? 1 : 0 } }) })), [0, 0])
  assert.deepEqual(dots(renderRows({ useBotCompletions: pick => pick({}), useWork: pick => pick({ approvals: [] }), roster: { ...roster, questions: { 'project-2': {} } } })), [0, 1])
})

test('conversation dots honor inbox read markers instead of stale raw unread flags', () => {
  const render = inbox => {
    const view = mount(BotConversations, { bot: roster.bots[0], roster: { ...roster, inbox },
      actions: { openConversation() {} }, useBotCompletions: pick => pick({}),
      useSessionStatus: pick => pick(new Map([['project-2', { completionUnread: true }]])) })
    return all(view.render(), node => node.type?.name === 'ConversationRow').map(row => all(row.type(row.props), node => node.props?.['aria-label'] === 'Unread activity').length)
  }
  assert.deepEqual(render({ reads: { 'project-2': { turn: 5, at: 100 } } }), [0, 0])
  assert.deepEqual(render({ reads: { 'project-2': { turn: -1, at: 110, unread: true } } }), [0, 1])
  assert.deepEqual(render({}), [0, 0], 'the visible completion watcher also filters private replies')
})

test('canonical main and new conversation labels are translated while explicit titles stay as entered', () => {
  const dictionary = {}
  const stop = installLocale({
    register: (namespace, locale, copy) => { dictionary[locale] = copy },
    bind: () => (key, values) => (dictionary.zh?.[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => values?.[name] ?? match),
    getLocale: () => ({ active: 'zh', locales: [] }),
  })
  try {
    const rowTitle = (bot, conversationId = bot.id) => {
      const view = mount(BotConversations, { bot, actions: { openConversation() {} } })
      const row = all(view.render(), node => node.type?.name === 'ConversationRow').find(node => node.props.conversation.id === conversationId)
      return text(all(row.type(row.props), node => node.props?.className === 'bt-bot-conversation-title')[0])
    }
    assert.equal(rowTitle(roster.bots[0]), '主会话')
    assert.equal(rowTitle({ ...roster.bots[0], conversationTitle: 'Main' }), 'Main')
    assert.equal(rowTitle({ ...roster.bots[0], conversationTitle: 'New conversation', conversations: [{ ...roster.bots[0].conversations[0], title: 'New conversation' }] }), 'New conversation')
    const secondary = roster.bots[0].conversations[1]
    assert.equal(rowTitle({ ...roster.bots[0], conversations: [{ ...secondary, title: 'New conversation' }] }, secondary.id), '新建会话')
    assert.equal(rowTitle({ ...roster.bots[0], conversations: [{ ...secondary, title: 'My project' }] }, secondary.id), 'My project')
  } finally { stop() }
})

test('conversation actions name, pin and archive only the selected conversation, and archives can be restored', async () => {
  const changes = []
  const actions = { closeMenu() {}, updateConversation: async (...args) => changes.push(args), openSession: id => changes.push(['open', id]), editBotConversation: (...args) => changes.push(['rename', ...args]), reportError: error => { throw error } }
  const menu = id => ConversationMenu({ menu: { id, botId: 'bot' }, roster, actions })
  assert.equal(all(menu('bot'), node => node.type === 'button' && text(node) === 'Pin').length, 0)
  let tree = menu('project')
  all(tree, node => node.type === 'button' && text(node) === 'Rename conversation')[0].props.onClick()
  all(tree, node => node.type === 'button' && text(node) === 'Pin')[0].props.onClick()
  all(tree, node => node.type === 'button' && text(node) === 'Archive conversation')[0].props.onClick()
  await tick()
  tree = menu('old')
  all(tree, node => node.type === 'button' && text(node) === 'Restore conversation')[0].props.onClick()
  await tick()
  assert.deepEqual(plain(changes), [['rename', 'bot', 'project'], ['bot', 'project', { pinned: true }], ['bot', 'project', { archived: true }], ['open', 'bot'], ['bot', 'old', { archived: false }]])
})

test('a new conversation carries its own folder and opens only after creation', async () => {
  const calls = []
  const actions = { closeConversationEditor: () => calls.push(['close']), createConversation: async (...args) => { calls.push(['create', ...args]); return { conversation: { id: 'new' } } }, openConversation: (...args) => calls.push(['open', ...args]) }
  const view = mount(ConversationEditor, { editor: { botId: 'bot', withFolder: true }, roster, actions })
  let tree = view.render()
  all(tree, node => node.type === 'input' && node.props.placeholder === 'What are you working on?')[0].props.onChange({ target: { value: ' Client ' } })
  all(tree, node => node.type === 'input' && node.props['aria-label'] === 'Working folder')[0].props.onChange({ target: { value: '/client' } })
  tree = view.render()
  await all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(calls), [['create', 'bot', { title: 'Client', workDir: '/client' }], ['close'], ['open', 'bot', 'new']])
})

test('a conversation branch keeps the source folder and cannot choose a different one', async () => {
  let created
  const view = mount(ConversationEditor, { editor: { botId: 'bot', fromSessionId: 'project-2' }, roster, actions: {
    closeConversationEditor() {}, openConversation() {}, createConversation: async (botId, options) => { created = [botId, options]; return { conversation: { id: 'branch' } } },
  } })
  let tree = view.render()
  assert.equal(all(tree, node => node.props?.['aria-label'] === 'Working folder').length, 0)
  all(tree, node => node.type === 'input')[0].props.onChange({ target: { value: 'Branch' } })
  tree = view.render()
  await all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.deepEqual(plain(created), ['bot', { title: 'Branch', fromSessionId: 'project-2' }])
})

test('a scheduled task targets the selected conversation and never offers archived conversations', async () => {
  const calls = []
  const actions = { schedules: async () => ({ available: true, tasks: [] }), scheduleCreate: async body => { calls.push(body); return { available: true, tasks: [] } } }
  const page = mount(SchedulesPage, { roster, actions, start: 'project' })
  page.render()
  await tick()
  const form = all(page.render(), node => node.type?.name === 'TaskForm')[0]
  assert.ok(form)
  const view = mount(form.type, form.props)
  let tree = view.render()
  const select = all(tree, node => node.props?.['aria-label'] === 'Send to')[0]
  assert.deepEqual(plain(select.props.options[0].options).map(row => row.value), ['bot', 'project'])
  all(tree, node => node.type === 'input' && node.props.maxLength === 120)[0].props.onChange({ target: { value: 'Briefing' } })
  all(tree, node => node.type === 'textarea')[0].props.onChange({ target: { value: 'Summarize client changes' } })
  tree = view.render()
  all(tree, node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await tick()
  assert.equal(calls[0].target, 'bot')
  assert.equal(calls[0].conversationId, 'project')
})
