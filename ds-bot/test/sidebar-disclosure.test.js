import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { indexRoster } from '../src/client/sources.js'

let rendering
const slot = make => rendering.slots[rendering.index++] ??= make()
const effect = (make, deps) => {
  if (!rendering) return
  const entry = slot(() => ({}))
  if (!deps || !entry.deps || deps.length !== entry.deps.length || deps.some((value, index) => !Object.is(value, entry.deps[index]))) {
    rendering.effects.push(() => { entry.cleanup?.(); entry.cleanup = make() })
    entry.deps = deps
  }
}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  createContext: value => ({ value }), useContext: context => context.value,
  memo: (component, compare) => { component.compare = compare; return component },
  useState: initial => {
    const make = () => ({ value: typeof initial === 'function' ? initial() : initial })
    const instance = rendering
    const entry = rendering ? slot(make) : make()
    return [entry.value, next => {
      const value = typeof next === 'function' ? next(entry.value) : next
      if (!Object.is(value, entry.value)) { entry.value = value; if (instance) instance.dirty = true }
    }]
  },
  useRef: current => rendering ? slot(() => ({ current })) : { current },
  useEffect: effect, useLayoutEffect: effect, useMemo: make => make(), useCallback: fn => fn,
  useId: () => 'sidebar-disclosure', useSyncExternalStore: (subscribe, get) => get(),
}
const { outputFiles } = await build({
  stdin: {
    contents: "export { TeamSidebar } from './src/client/sidebar.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {},
  window: { innerWidth: 1280, matchMedia: () => ({ matches: false }) },
})
const { TeamSidebar } = module.exports
const all = (tree, check) => {
  if (Array.isArray(tree)) return tree.flatMap(node => all(node, check))
  if (!tree || typeof tree !== 'object') return []
  return [...(check(tree) ? [tree] : []), ...all(tree.props?.children, check)]
}
const classed = (tree, name) => all(tree, node => node.props?.className?.split(' ').includes(name))[0]
const labeled = (tree, label) => all(tree, node => node.type === 'button' && node.props['aria-label'] === label)[0]
const conversationsIn = tree => all(tree, node => node.type?.name === 'BotConversations')[0]
const avatarIn = tree => all(tree, node => node.type?.name === 'BotAvatar')[0]

function fixture({ readOnly = false, wide = true, conversations = true, main = false, selected = '' } = {}) {
  let roster = indexRoster({
    mainBotId: main ? 'writer' : undefined, mainBotIds: main ? ['writer'] : [], readOnly, exchangeTurns: {},
    bots: [{ id: 'writer', name: 'Writer', role: 'Writing lead', sessionId: 'main', conversations: [
      { id: 'writer', botId: 'writer', isMain: true, title: 'Main', sessionId: 'main' },
      { id: 'project', botId: 'writer', title: 'Project', sessionId: 'project' },
    ] }], rooms: [],
  })
  const state = { selected, completions: {}, status: new Map(), work: { waiting: {}, rooms: {}, approvals: [] } }
  const sessions = () => {
    const ids = Object.keys(roster.byId)
    return { ids, byId: Object.fromEntries(ids.map(id => [id, { id, retainedBy: { mainView: id === state.selected ? 1 : 0 } }])) }
  }
  const calls = []
  const actions = Object.fromEntries(['openSession', 'newBotConversation', 'openMenu', 'clearUnread'].map(name => [name, (...args) => calls.push([name, ...args])]))
  if (conversations) actions.openConversation = (...args) => calls.push(['openConversation', ...args])
  const sidebar = TeamSidebar({
    actions,
    useSidebarPref: pick => pick(wide ? 'open' : 'rail'),
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick(sessions()), useUpdate: () => ({}),
    useSessionStatus: pick => pick(state.status),
    useSessionRetainInfo: (id, pick) => pick({ retainedBy: { mainView: id === state.selected ? 1 : 0 } }),
    useBotCompletions: pick => pick(state.completions), useActivity: pick => pick({}),
    useWork: pick => pick(state.work),
  })
  const element = all(sidebar, node => node.type?.name === 'BotRow')[0]
  assert.ok(element, 'the sidebar renders the Bot')
  const instance = {
    slots: [], props: element.props, calls, element, state,
    render() {
      for (let attempt = 0; attempt < 10; attempt++) {
        rendering = instance
        instance.index = 0
        instance.effects = []
        instance.dirty = false
        let tree
        try { tree = element.type(instance.props) } finally { rendering = undefined }
        for (const run of instance.effects) run()
        if (!instance.dirty) return tree
      }
      assert.fail('the Bot row settles after its effects')
    },
    setProps: props => { instance.props = props },
    updateRoster: patch => {
      roster = indexRoster({ ...roster, ...patch })
      instance.props = { ...instance.props, roster, bot: roster.byId.writer }
    },
  }
  return instance
}

test('a Bot row keeps its disclosure and create controls after the navigation button, with no nested buttons', () => {
  const view = fixture()
  const tree = view.render()
  const line = classed(tree, 'bt-bot-row-line')
  const row = classed(line, 'bt-row')
  const toggle = labeled(line, 'Writer conversations')
  const create = labeled(line, 'New conversation with Writer')
  assert.ok(toggle)
  assert.ok(create)
  assert.deepEqual(all(line, node => node.type === 'button'), [row, toggle, create])
  for (const button of all(line, node => node.type === 'button')) {
    assert.equal(all(button.props.children, node => node.type === 'button').length, 0)
  }
  assert.equal(toggle.props.type, 'button')
  assert.equal(toggle.props['aria-expanded'], true)
  const list = all(tree, node => node.type?.name === 'BotConversations')[0]
  assert.equal(list.props.showHeading, false)
  assert.equal(list.props.expanded, true)
})

test('disclosing conversations changes only the list, while navigation and create retain their own actions', () => {
  const view = fixture()
  let tree = view.render()
  const toggle = labeled(tree, 'Writer conversations')
  const event = { preventDefault() {}, stopPropagation() {} }
  toggle.props.onClick(event)
  tree = view.render()
  assert.equal(labeled(tree, 'Writer conversations').props['aria-expanded'], false)
  assert.equal(all(tree, node => node.type?.name === 'BotConversations')[0].props.expanded, false)
  assert.deepEqual(view.calls, [])
  labeled(tree, 'Writer conversations').props.onClick(event)
  tree = view.render()
  assert.equal(labeled(tree, 'Writer conversations').props['aria-expanded'], true)
  classed(tree, 'bt-row').props.onClick(event)
  labeled(tree, 'New conversation with Writer').props.onClick(event)
  assert.deepEqual(view.calls, [['openSession', 'writer'], ['newBotConversation', 'writer']])
})

test('read-only changes update the Bot row and keep conversation disclosure without creation', () => {
  const view = fixture()
  const next = { ...view.element.props, roster: { ...view.element.props.roster, readOnly: true } }
  assert.equal(view.element.type.compare(view.element.props, next), false)
  view.setProps(next)
  const tree = view.render()
  assert.ok(labeled(tree, 'Writer conversations'))
  assert.equal(labeled(tree, 'New conversation with Writer'), undefined)
  assert.equal(all(tree, node => node.type?.name === 'BotConversations')[0].props.readOnly, true)
})

test('the avatar rail and a host without conversation navigation keep their ordinary Bot button', () => {
  for (const options of [{ wide: false }, { conversations: false }]) {
    const view = fixture(options)
    const tree = view.render()
    assert.equal(tree.type, 'button')
    assert.equal(classed(tree, 'bt-row'), tree)
    assert.equal(labeled(tree, 'Writer conversations'), undefined)
    assert.equal(labeled(tree, 'New conversation with Writer'), undefined)
    tree.props.onClick()
    assert.deepEqual(view.calls, [['openSession', 'writer']])
  }
})

test('the primary Main Bot uses a compact featured row with its conversations initially collapsed', () => {
  const view = fixture({ main: true })
  const tree = view.render()
  const line = classed(tree, 'bt-bot-row-line')
  const row = classed(line, 'bt-row')
  const toggle = labeled(line, 'Writer conversations')
  const create = labeled(line, 'New conversation with Writer')
  assert.ok(line)
  assert.ok(row)
  assert.equal(tree.props['data-featured'], true)
  assert.equal(avatarIn(row).props.size, 48)
  assert.equal(avatarIn(row).props.main, true)
  assert.match(row.props['aria-label'], /Main Bot/)
  assert.ok(all(row, node => node.props?.children?.includes('Writing lead')).length)
  assert.deepEqual(all(line, node => node.type === 'button'), [row, toggle, create])
  assert.equal(toggle.props['aria-expanded'], false)
  assert.equal(conversationsIn(tree).props.expanded, false)
  assert.equal(conversationsIn(tree).props.showHeading, false)
  assert.equal(classed(tree, 'bt-tile'), undefined)
  row.props.onClick()
  create.props.onClick()
  assert.deepEqual(view.calls, [['openSession', 'writer'], ['newBotConversation', 'writer']])
})

test('selecting a child conversation reveals the primary Main Bot list without preventing manual collapse', () => {
  const view = fixture({ main: true })
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  view.state.selected = 'project'
  let tree = view.render()
  assert.equal(conversationsIn(tree).props.expanded, true)
  labeled(tree, 'Writer conversations').props.onClick()
  tree = view.render()
  assert.equal(conversationsIn(tree).props.expanded, false)
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  view.state.selected = 'main'
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  view.state.selected = 'project'
  assert.equal(conversationsIn(view.render()).props.expanded, true)
})

test('an initially selected child and a newly created selected conversation reveal the primary Main Bot list', () => {
  const view = fixture({ main: true, selected: 'project' })
  let tree = view.render()
  assert.equal(conversationsIn(tree).props.expanded, true)
  labeled(tree, 'Writer conversations').props.onClick()
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  const bot = view.props.bot
  view.updateRoster({ bots: [{ ...bot, conversations: [...bot.conversations, { id: 'draft', botId: 'writer', title: 'Draft', sessionId: 'draft' }] }] })
  view.state.selected = 'draft'
  tree = view.render()
  assert.equal(conversationsIn(tree).props.expanded, true)
  assert.equal(view.calls.length, 0)
})

test('a rollover of the selected child preserves manual collapse until another conversation is selected', () => {
  const view = fixture({ main: true, selected: 'project' })
  let tree = view.render()
  labeled(tree, 'Writer conversations').props.onClick()
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  const bot = view.props.bot
  view.updateRoster({ bots: [{ ...bot, conversations: bot.conversations.map(conversation => conversation.id === 'project'
    ? { ...conversation, sessionId: 'project-next', parts: ['project'] }
    : conversation) }] })
  view.state.selected = 'project-next'
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  view.state.selected = 'main'
  assert.equal(conversationsIn(view.render()).props.expanded, false)
  view.state.selected = 'project-next'
  tree = view.render()
  assert.equal(conversationsIn(tree).props.expanded, true)
})

test('the primary Main Bot surfaces unread, running, and pending work in its collapsed child conversations', () => {
  const completed = fixture({ main: true })
  completed.state.completions.project = true
  let tree = completed.render()
  assert.equal(conversationsIn(tree).props.expanded, false)
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.ok(classed(tree, 'bt-unread'))

  const working = fixture({ main: true })
  working.state.status.set('project', { running: true })
  tree = working.render()
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Working/)
  assert.equal(avatarIn(tree).props.state, 'working')

  const approval = fixture({ main: true })
  approval.state.work.approvals.push({ sessionId: 'project', botId: 'writer', answerable: true })
  tree = approval.render()
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Waiting for your approval/)
  assert.equal(avatarIn(tree).props.state, 'alert')
  assert.ok(classed(tree, 'bt-unread-wait'))

  const question = fixture({ main: true })
  question.updateRoster({ questions: { project: { question: 'Which draft?' } } })
  tree = question.render()
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Waiting for your answer/)
  assert.equal(avatarIn(tree).props.state, 'alert')
})

test('the collapsed primary Main Bot includes manual unread and session pending status from child conversations', () => {
  const manual = fixture({ main: true })
  const bot = manual.props.bot
  manual.updateRoster({ bots: [{ ...bot, conversations: bot.conversations.map(conversation => conversation.id === 'project'
    ? { ...conversation, manualUnread: true }
    : conversation) }] })
  let tree = manual.render()
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.ok(classed(tree, 'bt-unread'))

  const pending = fixture({ main: true })
  pending.state.status.set('project', { pendingInteraction: { type: 'question' } })
  tree = pending.render()
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.ok(classed(tree, 'bt-unread'))

  const completed = fixture({ main: true })
  completed.state.status.set('project', { completionUnread: true })
  tree = completed.render()
  assert.doesNotMatch(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.equal(classed(tree, 'bt-unread'), undefined)
})

test('an active main conversation suppresses its completion while retaining unread activity from another conversation', () => {
  const own = fixture({ main: true, selected: 'main' })
  own.state.completions.main = true
  let tree = own.render()
  assert.doesNotMatch(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.equal(classed(tree, 'bt-unread'), undefined)

  const child = fixture({ main: true, selected: 'main' })
  child.state.completions.project = true
  tree = child.render()
  assert.equal(conversationsIn(tree).props.expanded, false)
  assert.match(classed(tree, 'bt-row').props['aria-label'], /Unread activity/)
  assert.ok(classed(tree, 'bt-unread'))
})

test('the primary Main Bot respects read-only, rail, and hosts without conversation navigation', () => {
  const readOnly = fixture({ main: true, readOnly: true })
  let tree = readOnly.render()
  assert.ok(labeled(tree, 'Writer conversations'))
  assert.equal(labeled(tree, 'New conversation with Writer'), undefined)
  assert.equal(conversationsIn(tree).props.readOnly, true)
  for (const options of [{ wide: false }, { conversations: false }]) {
    const view = fixture({ main: true, ...options })
    tree = view.render()
    assert.equal(tree.type, 'button')
    assert.equal(labeled(tree, 'Writer conversations'), undefined)
    assert.equal(conversationsIn(tree), undefined)
    tree.props.onClick()
    assert.deepEqual(view.calls, [['openSession', 'writer']])
  }
})
