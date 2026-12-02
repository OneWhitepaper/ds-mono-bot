import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

let instance = null
const slot = () => instance.slots[instance.cursor++] ??= {}
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial) {
    const own = instance
    const entry = slot()
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? initial() : initial
    return [entry.value, (next) => {
      const value = typeof next === 'function' ? next(entry.value) : next
      if (Object.is(value, entry.value)) return
      entry.value = value
      own.update()
    }]
  },
  useRef(initial) {
    const entry = slot()
    entry.ref ??= { current: initial }
    return entry.ref
  },
  useEffect(run, deps) {
    const entry = slot()
    if (entry.deps && deps && deps.every((dep, index) => Object.is(dep, entry.deps[index]))) return
    entry.deps = deps
    instance.effects.push(() => { entry.cleanup?.(); entry.cleanup = run() })
  },
  useMemo: make => make(),
  useCallback: fn => fn,
}
react.useLayoutEffect = react.useEffect

function mount(Component, props) {
  const self = {
    props, slots: [], cursor: 0, effects: [], tree: null, busy: false, again: false,
    update() {
      if (self.busy) { self.again = true; return }
      self.busy = true
      do {
        self.again = false
        instance = self
        self.cursor = 0
        self.effects = []
        try { self.tree = Component(self.props) } finally { instance = null }
        assert.equal(self.cursor, self.hookCount ??= self.cursor, 'hook count changed between renders')
        for (const effect of self.effects) effect()
      } while (self.again)
      self.busy = false
    },
  }
  self.update()
  return {
    get tree() { return self.tree },
    rerender(next) { self.props = next; self.update() },
    unmount() { for (const entry of self.slots) entry.cleanup?.() },
  }
}

const listeners = []
const bundle = await build({
  stdin: {
    contents: "export * from './src/client/model-menu.js'\nexport { AgentBadge } from './src/client/agent-badge.js'\nexport { ProviderLogo } from './src/client/provider-logos.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  window: {
    innerWidth: 1024, innerHeight: 768,
    addEventListener: (name, fn, capture) => listeners.push({ name, fn, capture }),
    removeEventListener: (name, fn) => {
      const at = listeners.findIndex(entry => entry.name === name && entry.fn === fn)
      if (at >= 0) listeners.splice(at, 1)
    },
    matchMedia: () => ({ matches: false }),
  },
  document: { body: {}, activeElement: null },
  setTimeout, clearTimeout,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})
const { ModelMenu, ModelRows, ModelGroupList, FlatModelRows, EffortBar, AgentBadge, ProviderLogo } = module.exports
const nodes = (tree, match) => (!tree || typeof tree !== 'object' ? [] : [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))])
const plain = value => JSON.parse(JSON.stringify(value))
const textIn = (tree, className) => nodes(tree, node => node.props.className === className).map(node => node.children.join(''))
const strengthTree = pick => {
  const rendered = mount(EffortBar, pick.effort().props)
  const tree = rendered.tree
  rendered.unmount()
  return tree
}
const openModelList = pick => nodes(strengthTree(pick), node => node.props.className === 'bt-strength-model')[0].props.onClick()
const thinking = { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' }
const models = [
  { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Flash', reasoning: thinking },
  { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Pro', reasoning: thinking },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', providerName: 'Codex', name: 'CLI default', id: 'default', reasoning: thinking },
  { ref: 'studio/chat', provider: 'studio', providerName: 'Studio', name: 'Studio Chat' },
]

function popup(t, extra = {}) {
  const calls = { updates: [], refreshed: 0, agentModels: [] }
  const props = {
    bot: { id: 'writer', name: 'Writer', model: 'official/flash', effort: 'low' },
    roster: { ready: true, models, defaultModel: 'official/flash' },
    compact: true,
    run: promise => Promise.resolve(promise).then(() => true),
    actions: {
      updateBot: (id, patch) => { calls.updates.push([id, patch]); return Promise.resolve() },
      refreshModels: () => { calls.refreshed += 1 },
      agentModels: route => { calls.agentModels.push(route); return Promise.resolve() },
      openSettings: () => {},
    },
    ...extra,
  }
  const element = ModelMenu(props)
  const view = mount(element.type, element.props)
  t.after(() => view.unmount())
  const trigger = () => nodes(view.tree, node => node.props.className === 'bt-model-trigger')[0]
  trigger().props.ref.current = { getBoundingClientRect: () => ({ top: 30, bottom: 66, right: 990, width: 180 }) }
  return {
    view, calls, props, trigger,
    menu: () => nodes(view.tree, node => node.props.role === 'menu')[0],
    rows: () => nodes(view.tree, node => node.type === ModelRows || node.type === FlatModelRows)[0],
    effort: () => nodes(view.tree, node => node.type === EffortBar)[0],
    rerender: patch => view.rerender({ ...props, ...patch }),
  }
}

test('the compact header trigger names the active model and shows its provider mark', (t) => {
  const pick = popup(t)
  const trigger = pick.trigger()
  assert.equal(trigger.props['data-compact'], true)
  assert.equal(trigger.props['data-wide'], undefined)
  assert.equal(trigger.props['aria-label'], 'Model: DeepSeek Flash')
  assert.equal(trigger.props['aria-haspopup'], 'menu')
  assert.equal(trigger.props['aria-expanded'], false)
  assert.deepEqual(textIn(trigger, 'bt-model-name'), ['DeepSeek Flash'])
  const mark = nodes(trigger, node => node.props.className === 'bt-model-mark')[0]
  assert.equal(mark.props['aria-hidden'], true)
  assert.equal(mark.children[0].type, ProviderLogo)
  assert.equal(mark.children[0].props.providerName, 'DeepSeek')
  assert.equal(mark.children[0].props.size, 16)
  assert.equal(pick.menu(), undefined)
  assert.equal(pick.effort(), undefined)

  trigger.props.onClick()
  assert.equal(pick.trigger().props['aria-expanded'], true)
  assert.equal(pick.menu().props['aria-label'], 'Model for Writer')
  assert.equal(pick.menu().props['data-view'], 'strength')
  assert.equal(pick.rows(), undefined)
  assert.equal(pick.effort().props.card, true)
  openModelList(pick)
  assert.equal(pick.rows().props.current, 'official/flash')
  assert.equal(pick.menu().props['data-view'], 'models')
  assert.equal(pick.calls.refreshed, 1)
})

test('the compact local-agent trigger retains the CLI identity and uses its own model catalog', (t) => {
  const pick = popup(t, { bot: { id: 'coder', name: 'Coder', model: 'local-codex-cli/default' } })
  assert.equal(pick.trigger().props['aria-label'], 'Model: CLI default')
  assert.deepEqual(textIn(pick.trigger(), 'bt-model-name'), ['CLI default'])
  const mark = nodes(pick.trigger(), node => node.props.className === 'bt-model-mark')[0]
  assert.equal(mark.children[0].type, AgentBadge)
  assert.equal(mark.children[0].props.engine, 'local-codex-cli')
  pick.trigger().props.onClick()
  assert.deepEqual(pick.calls.agentModels, ['local-codex-cli'])
  assert.equal(pick.calls.refreshed, 0)
  assert.equal(pick.menu().props['data-view'], 'strength')
  openModelList(pick)
  assert.deepEqual(plain(pick.rows().props.models.map(model => model.ref)), ['local-codex-cli/default'])
})

test('a local-agent probe result supplies selectable CLI models before the roster catches up', (t) => {
  const route = 'local-claude-code'
  const picked = []
  const pick = popup(t, {
    compact: false,
    bot: { id: 'coder', name: 'Coder', model: `${route}/default` },
    roster: { ready: true, models: [{ ref: `${route}/default`, provider: route, providerName: 'Claude Code', id: 'default', name: 'CLI default' }] },
    localModels: { route, models: ['claude-opus-5-5', 'claude-fable-5-2'].map(id => ({ provider: route, id, name: id })) },
    onPick: ref => picked.push(ref),
  })
  pick.trigger().props.onClick()
  const rows = mount(pick.rows().type, pick.rows().props)
  const modelTree = { props: {}, children: ModelGroupList(rows.tree.props) }
  assert.ok(nodes(modelTree, node => node.props?.['aria-description'] === `${route}/claude-opus-5-5`)[0])
  const model = nodes(modelTree, node => node.props?.['aria-description'] === `${route}/claude-fable-5-2`)[0]
  assert.ok(model, 'the specific model is listed while the shared roster still has only CLI default')
  model.props.onClick()
  assert.deepEqual(picked, [`${route}/claude-fable-5-2`])
  rows.unmount()
})

test('Claude pickers share the latest successful discovery without reviving stale roster models', async t => {
  const route = 'local-claude-code'
  const replies = []
  const actions = { agentModels: () => new Promise(resolve => replies.push(resolve)) }
  const old = { ref: `${route}/old`, provider: route, providerName: 'Private Claude gateway', id: 'old', name: 'Saved version' }
  const setup = { compact: false, bot: { id: 'coder', name: 'Coder', model: old.ref }, roster: { models: [old] }, localModels: { route, models: [{ id: 'older', name: 'Older supplied snapshot' }] }, actions }
  const first = popup(t, setup)
  first.trigger().props.onClick()
  replies[0]({ items: [{ id: 'fresh', name: 'Fresh version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(first.rows().props.roster.models.map(model => model.ref)), [`${route}/fresh`])
  assert.equal(first.rows().props.roster.models[0].providerName, 'Private Claude gateway')
  assert.deepEqual(textIn(first.trigger(), 'bt-model-name'), ['Saved version'])
  assert.equal(first.trigger().props['data-missing'], '')

  const second = popup(t, setup)
  second.trigger().props.onClick()
  assert.deepEqual(plain(second.rows().props.roster.models.map(model => model.ref)), [`${route}/fresh`])
  replies[1]({ items: [{ id: 'newest', name: 'Newest version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(first.rows().props.roster.models.map(model => model.ref)), [`${route}/newest`])
  assert.deepEqual(plain(second.rows().props.roster.models.map(model => model.ref)), [`${route}/newest`])
})

test('a stale Claude discovery keeps the successful list, reports failure and retries on reopen', async t => {
  const route = 'local-claude-code@work'
  const replies = []
  const actions = { agentModels: () => new Promise(resolve => replies.push(resolve)) }
  const pick = popup(t, { compact: false, bot: { id: 'coder', name: 'Coder', model: `${route}/default` }, roster: { models: [] }, actions })
  pick.trigger().props.onClick()
  replies[0]({ items: [{ id: 'known', name: 'Known version' }] })
  await new Promise(resolve => setImmediate(resolve))
  pick.trigger().props.onClick()
  pick.trigger().props.onClick()
  replies[1]({ items: [{ id: 'stale', name: 'Stale version' }], stale: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(pick.rows().props.roster.models.map(model => model.ref)), [`${route}/known`])
  assert.ok(nodes(pick.menu(), node => node.props.role === 'status' && node.children.includes('Could not refresh models. Open the model list again to retry.')).length)
  pick.trigger().props.onClick()
  pick.trigger().props.onClick()
  replies[2]({ items: [{ id: 'recovered', name: 'Recovered version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(pick.rows().props.roster.models.map(model => model.ref)), [`${route}/recovered`])
  assert.equal(nodes(pick.menu(), node => node.props.role === 'status' && node.children.includes('Could not refresh models. Open the model list again to retry.')).length, 0)
})

test('a first stale Claude answer preserves roster choices until discovery succeeds', async t => {
  const route = 'local-claude-code@work'
  const replies = []
  const actions = { agentModels: () => new Promise(resolve => replies.push(resolve)) }
  const roster = { models: [
    { ref: `${route}/default`, provider: route, id: 'default', name: 'CLI default' },
    { ref: `${route}/saved`, provider: route, id: 'saved', name: 'Saved version' },
  ] }
  const pick = popup(t, { compact: false, bot: { id: 'coder', model: `${route}/saved` }, roster, actions })
  pick.trigger().props.onClick()
  replies[0]({ items: [{ id: 'default', name: 'CLI default' }], stale: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(pick.rows().props.roster.models.map(model => model.ref)), [`${route}/default`, `${route}/saved`])
  assert.equal(pick.trigger().props['data-missing'], undefined)
  assert.ok(nodes(pick.menu(), node => node.props.role === 'status' && node.children.includes('Could not refresh models. Open the model list again to retry.')).length)
  pick.trigger().props.onClick()
  pick.trigger().props.onClick()
  replies[1]({ items: [{ id: 'fresh', name: 'Fresh version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(pick.rows().props.roster.models.map(model => model.ref)), [`${route}/fresh`])
  assert.equal(pick.trigger().props['data-missing'], '')
})

test('Claude discovery coalesces concurrent pickers but isolates profiles and host connections', async t => {
  const route = 'local-claude-code'
  const pending = []
  const actions = { agentModels: route => new Promise(resolve => pending.push({ route, resolve })) }
  const setup = { compact: false, bot: { id: 'coder', model: `${route}/default` }, roster: { models: [] }, actions }
  const first = popup(t, setup)
  const second = popup(t, setup)
  first.trigger().props.onClick()
  second.trigger().props.onClick()
  assert.equal(pending.length, 1)
  pending[0].resolve({ items: [{ id: 'base', name: 'Base version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(second.rows().props.roster.models.map(model => model.ref)), [`${route}/base`])

  const profile = `${route}@work`
  const isolated = popup(t, { ...setup, bot: { id: 'work', model: `${profile}/default` } })
  isolated.trigger().props.onClick()
  assert.equal(pending[1].route, profile)
  pending[1].resolve({ items: [{ id: 'work', name: 'Work version' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(isolated.rows().props.roster.models.map(model => model.ref)), [`${profile}/work`])
  assert.deepEqual(plain(first.rows().props.roster.models.map(model => model.ref)), [`${route}/base`])

  const other = popup(t, { ...setup, actions: { agentModels: () => Promise.resolve({ items: [{ id: 'other', name: 'Other host version' }] }) } })
  other.trigger().props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(other.rows().props.roster.models.map(model => model.ref)), [`${route}/other`])
  assert.deepEqual(plain(first.rows().props.roster.models.map(model => model.ref)), [`${route}/base`])
})

test('an unknown provider has a readable monogram and ordinary pickers keep their existing trigger', (t) => {
  const pick = popup(t, { bot: { id: 'writer', name: 'Writer', model: 'studio/chat' } })
  assert.deepEqual(textIn(pick.trigger(), 'bt-model-monogram'), ['S'])
  assert.equal(pick.trigger().props['aria-label'], 'Model: Studio Chat')
  pick.rerender({ compact: false })
  assert.equal(pick.trigger().props['data-compact'], undefined)
  assert.equal(nodes(pick.trigger(), node => node.props.className === 'bt-model-mark').length, 0)
  assert.deepEqual(textIn(pick.trigger(), 'bt-model-name'), ['Studio Chat'])
})

test('a disabled header trigger cannot open or refresh either kind of model catalog', (t) => {
  for (const model of ['official/flash', 'local-codex-cli/default']) {
    const pick = popup(t, { disabled: true, bot: { id: 'writer', name: 'Writer', model } })
    assert.equal(pick.trigger().props.disabled, true)
    pick.trigger().props.onClick()
    assert.equal(pick.trigger().props['aria-expanded'], false)
    assert.equal(pick.menu(), undefined)
    assert.equal(pick.calls.refreshed, 0)
    assert.deepEqual(pick.calls.agentModels, [])
    assert.deepEqual(pick.calls.updates, [])
  }
})

test('becoming disabled closes an open header menu and blocks saves during its exit', (t) => {
  const pick = popup(t)
  pick.trigger().props.onClick()
  assert.equal(pick.trigger().props['aria-expanded'], true)
  openModelList(pick)
  pick.rerender({ disabled: true })
  assert.equal(pick.trigger().props.disabled, true)
  assert.equal(pick.trigger().props['aria-expanded'], false)
  assert.equal(pick.menu().props['data-leaving'], true)
  assert.equal(listeners.filter(entry => ['mousedown', 'keydown', 'scroll'].includes(entry.name)).length, 0)
  assert.deepEqual(pick.calls.updates, [])
  pick.trigger().props.onClick()
  assert.equal(pick.trigger().props['aria-expanded'], false)
  assert.equal(pick.calls.refreshed, 1)
})

test('compact strength card still wires custom model and effort callbacks', (t) => {
  const picked = []
  const efforts = []
  const pick = popup(t, { onPick: ref => picked.push(ref), onPickEffort: effort => efforts.push(effort) })
  pick.trigger().props.onClick()
  openModelList(pick)
  pick.rows().props.onPick('official/pro')
  assert.equal(pick.menu().props['data-view'], 'strength')
  pick.effort().props.onPick('high')
  assert.deepEqual(picked, ['official/pro'])
  assert.deepEqual(efforts, ['high'])
  assert.deepEqual(pick.calls.updates, [])
})
