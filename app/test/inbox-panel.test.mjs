import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../ui/src/inbox-panel.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react'],
  plugins: [{
    name: 'inbox-panel-content',
    setup(bundler) {
      bundler.onResolve({ filter: /client\/(inbox|i18n)\.js$/ }, args => ({ path: args.path.includes('/inbox.js') ? 'inbox' : 'i18n', namespace: 'stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({ contents: path === 'inbox'
        ? 'export const InboxPane = props => ({ type: "inbox-content", props })'
        : 'export const t = value => value', loader: 'js' }))
    },
  }],
})

const styles = initial => {
  const values = new Map(Object.entries(initial ?? {}).map(([name, entry]) => [name, typeof entry === 'string' ? { value: entry, priority: '' } : entry]))
  return {
    getPropertyValue: name => values.get(name)?.value ?? '',
    getPropertyPriority: name => values.get(name)?.priority ?? '',
    setProperty: (name, value, priority = '') => { values.set(name, { value, priority }) },
    removeProperty: name => { values.delete(name) },
  }
}

function harness(center = { style: styles() }) {
  const effects = []
  const states = []
  let index = 0
  let pending = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: initial => {
      const slot = index++
      if (!(slot in states)) states[slot] = initial
      return [states[slot], value => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
    },
    useLayoutEffect: (run, deps) => {
      const slot = index++
      const prev = effects[slot]
      if (!prev || deps.some((value, i) => !Object.is(value, prev.deps[i]))) {
        pending.push(() => { prev?.stop?.(); effects[slot] = { deps, stop: run() } })
      }
    },
    useEffect: () => {},
    useRef: () => ({ current: null }),
  }
  const sandbox = {
    module: { exports: {} }, exports: {},
    require: name => { assert.equal(name, 'react'); return react },
    document: { querySelector: selector => { assert.equal(selector, '[data-bt-center]'); return center } },
  }
  sandbox.exports = sandbox.module.exports
  runInNewContext(outputFiles[0].text, sandbox)
  const exports = sandbox.module.exports
  return {
    ...exports,
    center,
    render(props) {
      index = 0
      pending = []
      const tree = exports.InboxPanel(props)
      for (const run of pending) run()
      return tree
    },
    unmount() { for (const effect of effects) effect?.stop?.() },
  }
}

const plain = value => JSON.parse(JSON.stringify(value))

test('inbox docks only when both the chat and panel keep their minimum widths', () => {
  const { inboxPanelLayout } = harness()
  assert.deepEqual(plain(inboxPanelLayout({ viewport: 1059, paneLeft: 280 })), { available: 779, overlay: true, width: 779 })
  assert.deepEqual(plain(inboxPanelLayout({ viewport: 1060, paneLeft: 280 })), { available: 780, overlay: false, width: 360 })
  assert.deepEqual(plain(inboxPanelLayout({ viewport: 1320, paneLeft: 280 })), { available: 1040, overlay: false, width: 400 })
  assert.equal(inboxPanelLayout({ viewport: 1320, paneLeft: 280, expanded: true }).width, 620)
  assert.equal(inboxPanelLayout({ viewport: { width: 1600 }, paneLeft: 280, expanded: true }).width, 640)
})

test('inbox geometry clamps offscreen and unavailable measurements without negative widths', () => {
  const { inboxPanelLayout } = harness()
  assert.deepEqual(plain(inboxPanelLayout({ viewport: 508, paneLeft: 0 })), { available: 508, overlay: true, width: 508 })
  for (const viewport of [undefined, NaN, Infinity, -10]) {
    assert.deepEqual(plain(inboxPanelLayout({ viewport, paneLeft: 280 })), { available: 0, overlay: true, width: 0 })
  }
  assert.equal(inboxPanelLayout({ viewport: 508, paneLeft: 900 }).width, 0)
  assert.equal(inboxPanelLayout({ viewport: 900, paneLeft: -100 }).width, 400)
})

test('dock reservation temporarily overrides stylesheet layout and restores original inline values and priorities', () => {
  const { reserveInboxSpace } = harness()
  const style = styles({ 'margin-right': { value: '12px', priority: '' }, width: { value: '80%', priority: 'important' } })
  const restore = reserveInboxSpace({ style }, 400)
  assert.equal(style.getPropertyValue('margin-right'), '400px')
  assert.equal(style.getPropertyPriority('margin-right'), 'important')
  assert.equal(style.getPropertyValue('width'), 'auto')
  assert.equal(style.getPropertyPriority('width'), 'important')
  restore()
  assert.equal(style.getPropertyValue('margin-right'), '12px')
  assert.equal(style.getPropertyPriority('margin-right'), '')
  assert.equal(style.getPropertyValue('width'), '80%')
  assert.equal(style.getPropertyPriority('width'), 'important')
  const empty = styles()
  reserveInboxSpace({ style: empty }, 360)()
  assert.equal(empty.getPropertyValue('margin-right'), '')
  assert.equal(empty.getPropertyValue('width'), '')
  assert.doesNotThrow(() => reserveInboxSpace(null, 400)())
})

test('dock keeps shared inbox actions, expands within chat bounds, and releases room on leaving', () => {
  const view = harness()
  const coverage = []
  const actions = { setInboxOverlay: value => coverage.push(value) }
  const props = { viewport: 1320, paneLeft: 280, actions, roster: { inbox: { count: 1 } } }
  let tree = view.render(props)
  assert.equal(tree.type, 'aside')
  assert.equal(tree.props['aria-label'], 'Inbox')
  assert.equal(tree.props['data-overlay'], undefined)
  assert.equal(view.center.style.getPropertyValue('margin-right'), '400px')
  const pane = tree.props.children[0]
  assert.equal(pane.props.embedded, true)
  assert.equal(pane.props.actions, actions)
  assert.equal(pane.props.roster, props.roster)
  pane.props.onToggleExpanded()
  tree = view.render(props)
  assert.equal(tree.props['data-expanded'], '')
  assert.equal(tree.props.style['--momo-inbox-width'], '620px')
  assert.equal(view.center.style.getPropertyValue('margin-right'), '620px')
  tree = view.render({ ...props, leaving: true })
  assert.equal(tree.props['data-leaving'], '')
  assert.equal(view.center.style.getPropertyValue('margin-right'), '')
  assert.equal(coverage.at(-1), false)
  view.unmount()
})

test('resizing into overlay restores chat geometry and coverage clears on unmount', () => {
  const view = harness()
  const coverage = []
  const actions = { setInboxOverlay: value => coverage.push(value) }
  const props = { viewport: 1600, paneLeft: 280, actions }
  view.render(props)
  const tree = view.render({ ...props, viewport: 700, paneLeft: 0 })
  assert.equal(tree.props['data-overlay'], '')
  assert.equal(tree.props.style['--momo-inbox-width'], '700px')
  assert.equal(view.center.style.getPropertyValue('margin-right'), '')
  assert.equal(coverage.at(-1), true)
  view.unmount()
  assert.equal(coverage.at(-1), false)
})
