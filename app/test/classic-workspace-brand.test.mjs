import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { DICTIONARY, loadAllLocales } from '../../ds-bot/src/client/i18n.js'

const { outputFiles } = await build({
  stdin: {
    contents: "export { ClassicSidebar } from './ui/src/classic-sidebar.js'; export { installLocale, loadAllLocales } from '../ds-bot/src/client/i18n.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  createContext: value => ({ value }), useContext: context => context.value,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }),
  useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn,
  useSyncExternalStore: (subscribe, snapshot) => snapshot(),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => name === 'react' ? react : {},
})
const { ClassicSidebar, installLocale, loadAllLocales: loadBundledLocales } = module.exports
await loadAllLocales()
await loadBundledLocales()
const all = (tree, pick) => Array.isArray(tree) ? tree.flatMap(node => all(node, pick))
  : tree && typeof tree === 'object' ? [...(pick(tree) ? [tree] : []), ...all(tree.props?.children, pick)] : []
const text = tree => Array.isArray(tree) ? tree.map(text).join('') : tree && typeof tree === 'object' ? text(tree.props?.children) : String(tree ?? '')

function fixture({ name = 'DS Bot', workspaceId = 'team', teamId = 'team', registered = true } = {}) {
  const roster = { workspaceId: teamId, agents: [{ id: 'agent', sessions: ['chat'] }] }
  const sessions = {
    ids: ['chat'],
    byId: { chat: { id: 'chat', title: 'Review notes', workspaceId, workspaceName: name, updatedAt: 1 } },
    workspaces: registered ? [{ id: workspaceId, name }] : [],
  }
  const snapshot = JSON.stringify({ roster, sessions })
  const calls = []
  const tree = ClassicSidebar({
    useRoster: pick => pick(roster), useSessions: pick => pick(sessions),
    useSessionStatus: pick => pick(new Map()), useUi: pick => pick({}), wide: true,
    actions: {
      setAgentWorkspaceCollapsed() {},
      newAgentSession: (...args) => { calls.push(args); return Promise.resolve() },
    },
  })
  const group = all(tree, node => node.props?.className === 'dsb-classic-workspace-title')[0]
  return { tree, group, calls, roster, sessions, snapshot }
}

test('default team workspace names display the MoMo default workspace label without renaming saved metadata', () => {
  for (const name of ['DS Bot', 'DeepSeek Bot', 'MoMo bot']) { // Include legacy saved workspace names.
    for (const registered of [true, false]) {
      const view = fixture({ name, registered })
      assert.equal(text(view.group), 'MoMo default workspace')
      const list = all(view.tree, node => node.props?.role === 'list')[0]
      assert.equal(list.props['aria-label'], 'MoMo default workspace')
      const create = all(view.tree, node => node.props?.className?.includes('dsb-classic-workspace-plus'))[0]
      assert.equal(create.props['aria-label'], 'New session in MoMo default workspace')
      create.props.onClick()
      assert.deepEqual(JSON.parse(JSON.stringify(view.calls)), [['agent', { workspaceId: 'team' }]])
      assert.equal(JSON.stringify({ roster: view.roster, sessions: view.sessions }), view.snapshot)
    }
  }
})

test('custom and unrelated workspace names remain unchanged even when they match an old product name', () => {
  for (const options of [
    { name: 'Design lab' },
    { name: 'DS Bot', workspaceId: 'other' },
    { name: 'DeepSeek Bot', workspaceId: 'other' }, // A legacy brand in a custom name remains user data.
    { name: 'MoMo bot', workspaceId: 'other' },
    { name: 'DS Bot research' },
    { name: 'DS Bot', teamId: null },
  ]) {
    const view = fixture(options)
    assert.equal(text(view.group), options.name)
  }
})

test('the MoMo default workspace label is translated for each supported locale', () => {
  assert.equal(DICTIONARY.zh['MoMo default workspace'], 'MoMo默认工作区')
  assert.equal(DICTIONARY['zh-TW']['MoMo default workspace'], 'MoMo預設工作區')
  for (const [locale, dictionary] of Object.entries(DICTIONARY)) {
    assert.ok(dictionary['MoMo default workspace'], locale)
  }
  const stop = installLocale({
    register() {},
    bind: () => (key, params) => (DICTIONARY.zh[key] ?? key).replace(/\{(\w+)\}/g, (match, field) => params?.[field] ?? match),
    getLocale: () => ({ active: 'zh', locales: [] }),
  })
  try { assert.equal(text(fixture().group), 'MoMo默认工作区') } finally { stop() }
})
