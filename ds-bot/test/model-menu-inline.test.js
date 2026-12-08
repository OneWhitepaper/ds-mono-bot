import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as dshPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { build } from 'esbuild'
import { install as installModels } from '../src/host/models.js'
import { accountModels, MOMO_PROVIDERS } from '../src/host/momo-account.js'
import { reasoningLevelsOf } from '../src/host/provider-schema.js'

// A small hook runtime: a component renders again whenever its state changes, so a test
// can press a key, resolve a save, or hand it new props, and read the tree that results.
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

function mount(Component, firstProps) {
  const self = {
    props: firstProps, slots: [], cursor: 0, effects: [], tree: null, renders: [], busy: false, again: false,
    update() {
      if (self.busy) { self.again = true; return }
      self.busy = true
      do {
        self.again = false
        instance = self
        self.cursor = 0
        self.effects = []
        try { self.tree = Component(self.props); self.renders.push(self.tree) } finally { instance = null }
        assert.equal(self.cursor, self.hookCount ??= self.cursor, 'hook count changed between renders')
        for (const effect of self.effects) effect()
      } while (self.again)
      self.busy = false
    },
  }
  self.update()
  return {
    get tree() { return self.tree },
    get renders() { return self.renders },
    rerender(props) { self.props = props; self.update() },
    unmount() { for (const entry of self.slots) entry?.cleanup?.() },
  }
}

const listeners = []
const resizeObservers = []
class Element {
  constructor(parent) { this.parent = parent }
  contains(node) { return node === this || Boolean(node?.parent && this.contains(node.parent)) }
}
const sandbox = {
  Element,
  ResizeObserver: class {
    constructor(update) { this.update = update; resizeObservers.push(this) }
    observe(element) { this.element = element }
    disconnect() { this.disconnected = true }
  },
  window: {
    innerWidth: 1024, innerHeight: 768,
    addEventListener: (name, fn, capture) => listeners.push({ name, fn, capture }),
    removeEventListener: (name, fn) => { const at = listeners.findIndex(entry => entry.name === name && entry.fn === fn); if (at >= 0) listeners.splice(at, 1) },
    matchMedia: () => ({ matches: false }),
  },
  document: { activeElement: null },
  setTimeout, clearTimeout,
}
const bundle = await build({
  stdin: {
    contents: `
      export * from './src/client/model-menu.js'
      export { Slider } from './src/client/ui/slider.js'
      export { ProviderLogo } from './src/client/provider-logos.js'
      export { ModelReasoningSetup } from './src/client/model-reasoning.js'
      export { ClassicModelControl } from '../app/ui/src/classic-controls.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  ...sandbox,
  module, exports: module.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
})
const { Slider, ModelGroupList, ClassicModelControl, ModelMenu, EffortBar, ModelReasoningSetup, FlatModelRows, ModelChoiceDock, MODEL_CSS, effortCache, ProviderLogo } = module.exports

const emptyChief = { ready: true, byId: { chief: { id: 'chief', name: 'Chief' } }, models: [] }
const dockButtons = (view, text) => nodes(view.tree, node => node.type === 'button' && node.children?.includes(text))
const dockText = view => nodes(view.tree, node => node.props.className === 'bt-bubble').flatMap(node => node.children).join(' ')

test('first model setup shows sign-in only for a confirmed signed-out or expired desktop account', () => {
  const calls = []
  const standalone = { canSignIn: () => true, signIn: () => calls.push('deepseek') }
  for (const state of ['signed-out', 'expired', 'unconfigured', 'authorizing', 'unavailable', 'connected']) {
    const actions = { ...standalone, openMoMoAccount: () => calls.push('momo') }
    let roster = emptyChief
    const props = { sessionId: 'chief', useRoster: select => select(roster), actions }
    const dock = mount(ModelChoiceDock, props)
    assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0, `while checking ${state}`)
    roster = { ...roster, momoAccountConnection: { state, catalog: 'checking' } }
    dock.rerender(props)
    assert.equal(dockButtons(dock, 'Sign in to DeepSeek').length, 0)
    assert.equal(dockButtons(dock, 'Sign in to MoMo').length, ['signed-out', 'expired'].includes(state) ? 1 : 0, state)
    if (state === 'unconfigured') assert.equal(dockButtons(dock, 'Set up MoMo account').length, 1)
    if (state === 'signed-out') dockButtons(dock, 'Sign in to MoMo')[0].props.onClick()
    dock.unmount()
  }
  const dock = mount(ModelChoiceDock, { sessionId: 'chief', useRoster: select => select(emptyChief), actions: standalone })
  assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0)
  dockButtons(dock, 'Sign in to DeepSeek')[0].props.onClick()
  dock.unmount()
  assert.deepEqual(calls, ['momo', 'deepseek'])
})

test('Chief distinguishes an empty authorized catalog from a sync failure and can recover without signing in again', async () => {
  const calls = []
  const connected = catalog => ({ state: 'connected', catalog })
  let roster = { ...emptyChief, momoAccountConnection: connected('syncing') }
  const model = { ref: 'momo-cloud/flash', provider: 'momo-cloud', providerName: 'MoMo cloud', name: 'Flash' }
  const actions = {
    openMoMoAccount() {},
    openSettings() {},
    refreshMoMoModelSetup: async () => {
      calls.push('sync')
      roster = roster.momoAccountConnection.catalog === 'empty'
        ? { ...roster, momoAccountConnection: connected('failed') }
        : { ...roster, momoAccountConnection: connected('ready'), models: [model] }
    },
    updateBot: (id, change) => { calls.push([id, change.model]) },
  }
  const props = { sessionId: 'chief', useRoster: select => select(roster), actions }
  const dock = mount(ModelChoiceDock, props)
  assert.match(dockText(dock), /Syncing MoMo cloud models/)
  assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0)
  roster = { ...roster, momoAccountConnection: connected('empty') }
  dock.rerender(props)
  assert.match(dockText(dock), /No cloud models are currently available on the desktop/)
  assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0)
  dockButtons(dock, 'Refresh cloud models')[0].props.onClick()
  await settle()
  assert.match(dockText(dock), /Could not load cloud models/)
  assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0)
  dockButtons(dock, 'Refresh cloud models')[0].props.onClick()
  await settle()
  assert.equal(calls.length, 2, 'the user still gets to pick the first Chief model')
  const [choice] = nodes(dock.tree, node => node.props['aria-label'] === 'Flash · MoMo cloud')
  choice.props.onClick()
  await settle()
  dock.unmount()
  assert.deepEqual(calls, ['sync', 'sync', ['chief', model.ref]])
})

const nodes = (tree, match) => {
  if (!tree || typeof tree !== 'object') return []
  return [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))]
}
function mountEffortBar(props) {
  const bar = mount(EffortBar, props)
  const sliderNode = () => bar.tree.children.find(node => node?.type === Slider)
  const slider = mount(Slider, sliderNode().props)
  let last = null
  return {
    get tree() {
      const current = sliderNode()
      if (last !== current) { slider.rerender(current.props); last = current }
      return { ...bar.tree, children: bar.tree.children.map(child => child === current ? slider.tree : child) }
    },
    rerender: bar.rerender,
    unmount() { slider.unmount(); bar.unmount() },
  }
}
const settle = () => new Promise(done => setImmediate(done))
const keydown = key => ({ key, preventDefault() {}, stopPropagation() {} })
const listener = name => listeners.findLast(entry => entry.name === name)?.fn

const efforts = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]
const thinking = { efforts, defaultEffort: 'high' }

test('the Settings default picker labels the inherited usable model without changing other empty pickers', () => {
  const model = { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'Flash' }
  const render = (models, extra = {}) => {
    const element = ModelMenu({ bot: { id: 'new-bots', name: 'New Bots' }, roster: { models, defaultModel: model.ref }, actions: {}, run: () => {}, wide: true, withEfforts: false, fallbackModel: model.ref, ...extra })
    return mount(element.type, element.props).tree
  }
  const text = (tree, className) => nodes(tree, node => node.props.className === className).map(node => node.children.join(''))
  const tree = render([model])
  assert.deepEqual(text(tree, 'bt-model-name'), ['Flash'])
  assert.deepEqual(text(tree, 'bt-model-provider'), ['DeepSeek'])
  assert.deepEqual(text(tree, 'bt-model-default'), ['Default'])
  for (const entries of [[], [{ ...model, needsKey: true }]]) {
    const empty = render(entries)
    assert.deepEqual(text(empty, 'bt-model-name'), ['Choose a model'])
    assert.deepEqual(text(empty, 'bt-model-default'), [])
  }
  assert.deepEqual(text(render([model], { fallbackModel: undefined }), 'bt-model-name'), ['Choose a model'])
  const explicit = render([model], { bot: { id: 'new-bots', model: 'gone/model' } })
  assert.deepEqual(text(explicit, 'bt-model-name'), ['model'])
  assert.deepEqual(text(explicit, 'bt-model-default'), [])
})

test('an API model picker keeps the unset choice separate and marks keys that need setup', () => {
  const api = { ref: 'api/review', provider: 'api', name: 'Review', needsKey: true }
  const local = { ref: 'local-codex-cli/default', provider: 'local-codex-cli', name: 'CLI default' }
  const picks = []
  const element = ModelMenu({
    bot: { id: 'review-model', name: 'Automatic memory review model', model: api.ref },
    roster: { models: [api, local] }, actions: {}, withEfforts: false, unsetLabel: 'Use Bot model', onPick: ref => picks.push(ref),
  })
  const view = mount(element.type, element.props)
  const [trigger] = nodes(view.tree, n => n.props.className === 'bt-model-trigger')
  trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 280, right: 420, width: 140, top: 300, bottom: 332 }) }
  trigger.props.onClick()

  const [fallback] = nodes(view.tree, n => n.props.role === 'menuitemradio')
  assert.equal(fallback.children[0].children[0], 'Use Bot model')
  assert.equal(fallback.props['aria-checked'], false)
  const [rows] = nodes(view.tree, n => n.type.name === 'ModelRows')
  assert.deepEqual(Array.from(rows.props.roster.models, model => model.ref), [api.ref])
  const groups = ModelGroupList({
    groups: [['API', [api]]], current: api.ref, currentId: 'api', onPick: rows.props.onPick, manual: {},
  })
  const [hint] = nodes(groups[0], n => n.props.className === 'bt-menu-hint')
  assert.equal(hint.children[0], 'Needs an API key')
  nodes(groups[0], n => n.props.role === 'menuitemradio')[0].props.onClick()
  fallback.props.onClick()
  assert.deepEqual(picks, [api.ref, null])

  view.rerender({ ...element.props, bot: { ...element.props.bot, model: undefined }, roster: { models: [] } })
  nodes(view.tree, n => n.props.className === 'bt-model-trigger')[0].props.onClick()
  assert.equal(nodes(view.tree, n => n.props.role === 'menuitemradio')[0].props['aria-checked'], true)
  view.unmount()
})

test('a wide picker hides a squeezed provider rather than showing a stub', () => {
  const model = { ref: 'official/flash', name: 'Flash', provider: 'official', reasoning: thinking }
  const props = { bot: { id: 'new-bots', model: 'official/flash', effort: 'low' }, roster: { models: [model] }, actions: {}, run: () => {}, wide: true, withEfforts: true }
  const element = ModelMenu(props)
  const view = mount(element.type, element.props)
  const provider = { clientWidth: 60, scrollWidth: 70, toggleAttribute(name, hidden) { this.hidden = hidden } }
  nodes(view.tree, node => node.props.className === 'bt-model-trigger')[0].props.ref.current = { querySelector: () => provider }
  view.rerender({ ...props, wide: false })
  view.rerender(props)
  const observer = resizeObservers.at(-1)
  assert.equal(observer.element, provider)
  assert.equal(provider.hidden, false)
  provider.clientWidth = 30
  observer.update()
  assert.equal(provider.hidden, true)
  provider.clientWidth = 20
  provider.scrollWidth = 20
  observer.update()
  assert.equal(provider.hidden, false)
  // Changing effortLabel or served state re-runs squeeze detection even when provider stays identical.
  provider.clientWidth = 30
  provider.scrollWidth = 90
  view.rerender({ ...props, bot: { ...props.bot, effort: 'high' } })
  assert.equal(provider.hidden, true)
  view.rerender({ ...props, roster: { models: [{ ref: 'other/chat', name: 'Other', provider: 'other' }] } })
  assert.equal(provider.hidden, true)
  view.rerender({ ...props, wide: false })
  assert.equal(resizeObservers.at(-1).disconnected, true)

  // Missing ResizeObserver must not throw.
  const prevRO = sandbox.ResizeObserver
  try {
    const noRoMod = { exports: {} }
    runInNewContext(bundle.outputFiles[0].text, {
      ...sandbox,
      ResizeObserver: undefined,
      module: noRoMod, exports: noRoMod.exports,
      require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    })
    const noRoEl = noRoMod.exports.ModelMenu(props)
    assert.doesNotThrow(() => mount(noRoEl.type, noRoEl.props))
  } finally {
    sandbox.ResizeObserver = prevRO
  }
})

test('a save still under way keeps the slider on the newest pick', async () => {
  const saves = []
  const picked = []
  const onPick = (effort) => { picked.push(effort); return new Promise(resolve => saves.push(resolve)) }
  const bar = mountEffortBar({ reasoning: thinking, current: 'high', onPick })
  const slider = () => nodes(bar.tree, node => node.props.role === 'slider')[0]
  const shown = () => slider().props['aria-valuetext']

  slider().props.onKeyDown(keydown('ArrowLeft'))
  assert.equal(shown(), 'Low')
  // The Bot still holds High. Low is already on its way, so High has to follow it —
  // once Low settles, not beside it — or the older write would land last and win.
  slider().props.onKeyDown(keydown('ArrowRight'))
  assert.equal(shown(), 'High')
  assert.deepEqual(picked, ['low'])

  // The Bot reports the first save while High is still the pick: the knob stays.
  bar.rerender({ reasoning: thinking, current: 'low', onPick })
  assert.equal(shown(), 'High')
  saves[0](true)
  await settle()
  assert.deepEqual(picked, ['low', 'high'])
  assert.equal(shown(), 'High')
  bar.rerender({ reasoning: thinking, current: 'high', onPick })
  saves[1](true)
  await settle()
  assert.equal(shown(), 'High')
})

test('the slider returns to the Bot\'s level when its save fails, and a pick that changes nothing sends nothing', async () => {
  const saves = []
  const picked = []
  const onPick = (effort) => { picked.push(effort); return new Promise(resolve => saves.push(resolve)) }
  const bar = mountEffortBar({ reasoning: thinking, current: 'high', onPick })
  const slider = () => nodes(bar.tree, node => node.props.role === 'slider')[0]

  slider().props.onKeyDown(keydown('ArrowRight'))
  assert.deepEqual(picked, [])
  slider().props.onKeyDown(keydown('ArrowLeft'))
  assert.equal(slider().props['aria-valuetext'], 'Low')
  saves[0](false)
  await settle()
  assert.equal(slider().props['aria-valuetext'], 'High')
})

test('dragging previews levels without saving, and release commits its final pointer position once', async () => {
  const reasoning = {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
    defaultEffort: 'low',
  }
  const picked = []
  let finishSave
  const bar = mountEffortBar({
    reasoning, current: 'low',
    onPick: effort => { picked.push(effort); return new Promise(resolve => { finishSave = resolve }) },
  })
  const slider = () => nodes(bar.tree, node => node.props.role === 'slider')[0]
  let focused = 0
  const track = {
    getBoundingClientRect: () => ({ left: 100, width: 240 }),
    focus: () => { focused += 1 },
    setPointerCapture() {}, releasePointerCapture() {},
  }
  slider().props.ref.current = track
  const pointer = (clientX, extra = {}) => ({ pointerId: 7, button: 0, clientX, currentTarget: track, preventDefault() {}, ...extra })
  try {
    slider().props.onPointerDown(pointer(100))
    slider().props.onPointerMove(pointer(220))
    assert.equal(slider().props['aria-valuetext'], 'Medium')
    assert.deepEqual(picked, [], 'a drag previews its intermediate levels without writing each one')
    slider().props.onPointerMove(pointer(340, { pointerId: 8 }))
    assert.equal(slider().props['aria-valuetext'], 'Medium', 'another pointer cannot take over this drag')
    slider().props.onPointerUp(pointer(340))
    assert.equal(slider().props['aria-valuetext'], 'High', 'release position determines the level even without a final move event')
    assert.deepEqual(picked, ['high'])
    assert.equal(focused, 1, 'pointer interaction leaves the slider ready for keyboard adjustment')
    slider().props.onLostPointerCapture(pointer(340))
    assert.deepEqual(picked, ['high'], 'the capture-loss event following release must not save twice')
    finishSave(false)
    await settle()
    assert.equal(slider().props['aria-valuetext'], 'Low', 'a rejected drag save returns to the confirmed level')
  } finally { bar.unmount() }
})

test('cancelling a drag or losing its pointer capture restores the confirmed level without saving', () => {
  for (const cancel of ['onPointerCancel', 'onLostPointerCapture']) {
    const picked = []
    const bar = mountEffortBar({ reasoning: thinking, current: 'low', onPick: effort => picked.push(effort) })
    const slider = () => nodes(bar.tree, node => node.props.role === 'slider')[0]
    const track = { getBoundingClientRect: () => ({ left: 100, width: 240 }), focus() {}, setPointerCapture() {}, releasePointerCapture() {} }
    slider().props.ref.current = track
    const pointer = clientX => ({ pointerId: 7, button: 0, clientX, currentTarget: track, preventDefault() {} })
    try {
      slider().props.onPointerDown(pointer(100))
      slider().props.onPointerMove(pointer(340))
      assert.equal(slider().props['aria-valuetext'], 'High')
      slider().props[cancel](pointer(340))
      assert.deepEqual(picked, [], `${cancel} must discard a preview rather than save it`)
      assert.equal(slider().props['aria-valuetext'], 'Low')
      assert.equal(slider().props['data-dragging'], undefined)
    } finally { bar.unmount() }
  }
})

test('rapid effort picks collapse onto the latest level and save in order', async () => {
  const reasoning = {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
    defaultEffort: 'low',
  }
  const saves = []
  const picked = []
  let active = 0
  let maxActive = 0
  const onPick = (effort) => {
    picked.push(effort)
    active += 1
    maxActive = Math.max(maxActive, active)
    return new Promise((resolve) => { saves.push((ok) => { active -= 1; resolve(ok) }) })
  }
  const bar = mountEffortBar({ reasoning, current: 'low', onPick })
  const slider = () => nodes(bar.tree, node => node.props.role === 'slider')[0]
  const shown = () => slider().props['aria-valuetext']

  // Low -> Medium -> High -> Medium -> High before the first save returns.
  // Medium is the write in flight; the rest collapse into one pending High.
  slider().props.onKeyDown(keydown('ArrowRight'))
  slider().props.onKeyDown(keydown('ArrowRight'))
  slider().props.onKeyDown(keydown('ArrowLeft'))
  slider().props.onKeyDown(keydown('ArrowRight'))
  assert.equal(shown(), 'High')
  assert.deepEqual(picked, ['medium'])
  assert.equal(active, 1)

  // The in-flight save's own roster update is not the level the user landed on.
  bar.rerender({ reasoning, current: 'medium', onPick })
  assert.equal(shown(), 'High')
  saves[0](true)
  await settle()
  assert.deepEqual(picked, ['medium', 'high'])
  assert.equal(maxActive, 1)
  assert.equal(shown(), 'High')

  // An older roster value, arriving while the coalesced save is out, stays off the knob.
  bar.rerender({ reasoning, current: 'low', onPick })
  assert.equal(shown(), 'High')
  saves[1](true)
  await settle()
  assert.equal(shown(), 'High')
  assert.equal(active, 0)

  // Once the queue is idle, a late intermediate update still loses to the last pick.
  bar.rerender({ reasoning, current: 'medium', onPick })
  assert.equal(shown(), 'High')
  bar.rerender({ reasoning, current: 'high', onPick })
  assert.equal(shown(), 'High')
})

// The details panel's form: refs get stand-ins, since no DOM backs them.
function inline({ model = 'official/flash', effort, actions = {}, withEfforts } = {}) {
  listeners.length = 0
  const calls = { updates: [], refreshed: 0, focused: 0 }
  const roster = {
    ready: true,
    defaultModel: 'official/flash',
    models: [
      { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Flash', reasoning: thinking },
      { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'DeepSeek Pro', reasoning: thinking },
      { ref: 'plain/chat', provider: 'plain', providerName: 'Plain', name: 'Chat', reasoning: { efforts: [] } },
    ],
  }
  const bot = { id: 'writer', name: 'Writer', model, effort }
  const element = ModelMenu({
    bot, roster, wide: true, inline: true, withEfforts,
    run: promise => Promise.resolve(promise).then(() => true),
    actions: {
      updateBot: (id, patch) => { calls.updates.push([id, patch]); return Promise.resolve() },
      refreshModels: () => { calls.refreshed += 1 },
      openSettings: () => {},
      ...actions,
    },
  })
  const menu = mount(element.type, element.props)
  const attach = () => {
    for (const node of nodes(menu.tree, entry => entry.props.ref)) {
      if (node.props.className === 'bt-model-inline') node.props.ref.current = { contains: target => target === 'inside' }
      if (node.props.className === 'bt-model-trigger') node.props.ref.current = { focus: () => { calls.focused += 1 } }
    }
  }
  attach()
  const view = () => {
    const [trigger, list, slider] = menu.tree.children
    return { trigger, list, slider, root: menu.tree }
  }
  return { menu, calls, view, attach }
}

test('the slider sits under the model trigger and under the list once it opens', () => {
  const { menu, view, calls, attach } = inline()
  try {
    let { root, trigger, list, slider } = view()
    assert.equal(root.props.className, 'bt-model-inline')
    assert.equal(trigger.props.className, 'bt-model-trigger')
    assert.equal(trigger.props['aria-expanded'], false)
    assert.equal(list.props.open, false)
    assert.equal(slider.props.open, true)
    assert.equal(nodes(slider, node => node.type === EffortBar).length, 1)
    // Trigger first, list next, slider last: the order they stack in.
    assert.deepEqual(root.children.map(child => child.type === 'button' ? 'trigger' : child === list ? 'list' : 'slider'), ['trigger', 'list', 'slider'])

    trigger.props.onClick()
    attach()
    ;({ root, trigger, list, slider } = view())
    assert.equal(trigger.props['aria-expanded'], true)
    assert.equal(list.props.open, true)
    assert.equal(nodes(list, node => node.props.role === 'menu').length, 1)
    assert.equal(slider.props.open, true)
    assert.equal(nodes(slider, node => node.type === EffortBar).length, 1)
    assert.deepEqual(root.children.map(child => child.type === 'button' ? 'trigger' : child === list ? 'list' : 'slider'), ['trigger', 'list', 'slider'])
    assert.equal(calls.refreshed, 1)
  } finally {
    menu.unmount()
  }
})

test('a model without thinking levels shows no slider, and neither does a pick that takes none', () => {
  const plain = inline({ model: 'plain/chat' }).view()
  assert.equal(plain.slider.props.open, false)
  assert.equal(nodes(plain.slider, node => node.type === EffortBar).length, 0)
  const without = inline({ withEfforts: false }).view()
  assert.equal(without.slider.props.open, false)
  assert.equal(nodes(without.slider, node => node.type === EffortBar).length, 0)
})

test('the model picker saves its thinking-level selection, and Default clears it', async () => {
  const { view, calls } = inline({ effort: 'low' })
  const bar = () => nodes(view().slider, node => node.type === EffortBar)[0]
  assert.equal(bar().props.current, 'low')
  const saved = bar().props.onPick('high')
  assert.equal(await saved, true)
  await bar().props.onPick(undefined)
  assert.equal(JSON.stringify(calls.updates), JSON.stringify([['writer', { effort: 'high' }], ['writer', { effort: null }]]))
})

test('picking a model closes the list, saves it, and returns focus to the trigger', () => {
  const { view, calls, attach } = inline()
  view().trigger.props.onClick()
  attach()
  const rows = nodes(view().list, node => node.props.onPick)[0]
  rows.props.onPick('official/pro')
  attach()
  assert.equal(view().list.props.open, false)
  assert.equal(view().trigger.props['aria-expanded'], false)
  assert.equal(calls.focused, 1)
  assert.equal(JSON.stringify(calls.updates), JSON.stringify([['writer', { model: 'official/pro' }]]))
  // The slider stays where it was.
  assert.equal(view().slider.props.open, true)
})

test('Escape and a click outside close the list; a click inside leaves it open', () => {
  const { view, calls, attach } = inline()
  view().trigger.props.onClick()
  attach()
  listener('mousedown')({ target: 'inside' })
  assert.equal(view().list.props.open, true)
  listener('mousedown')({ target: 'outside' })
  assert.equal(view().list.props.open, false)
  assert.equal(listener('keydown'), undefined)

  view().trigger.props.onClick()
  attach()
  let stopped = false
  listener('keydown')({ key: 'Escape', stopPropagation: () => { stopped = true }, preventDefault() {} })
  assert.equal(view().list.props.open, false)
  assert.equal(stopped, true)
  assert.equal(calls.focused, 1)
  // Closing took its listeners with it.
  assert.equal(listener('mousedown'), undefined)
})

test('a menu that is not inline stays a popup with no slider under its trigger', () => {
  const element = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: 'official/flash' },
    roster: { models: [{ ref: 'official/flash', provider: 'official', name: 'DeepSeek Flash', reasoning: thinking }] },
    actions: {}, run: () => {},
  })
  const popup = mount(element.type, element.props)
  assert.equal(nodes(popup.tree, node => node.props.className === 'bt-model-inline').length, 0)
  assert.equal(nodes(popup.tree, node => node.type === EffortBar).length, 0)
  assert.equal(nodes(popup.tree, node => node.props.className === 'bt-model-trigger').length, 1)
})

function compactPicker(extra = {}) {
  listeners.length = 0
  const updates = []
  const props = {
    bot: { id: 'writer', name: 'Writer', model: 'official/flash', effort: 'low' },
    roster: { defaultModel: 'official/flash', models: [
      { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'Flash', reasoning: thinking },
      { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro', reasoning: thinking },
      { ref: 'other/chat', provider: 'other', providerName: 'Other', name: 'Chat', reasoning: thinking },
    ] },
    compact: true,
    actions: { updateBot: async (id, patch) => { updates.push([id, patch]) }, refreshModels() {} },
    run: promise => promise,
    ...extra,
  }
  const element = ModelMenu(props)
  const popup = mount(element.type, element.props)
  const trigger = () => nodes(popup.tree, node => node.props.className === 'bt-model-trigger')[0]
  trigger().props.ref.current = {
    getBoundingClientRect: () => ({ top: 600, bottom: 632, right: 900, width: 160 }),
    contains: () => false, focus() {},
  }
  const layer = () => nodes(popup.tree, node => node.props['data-view'] !== undefined)[0]
  const bar = () => nodes(popup.tree, node => node.type === EffortBar)[0]
  const rows = () => nodes(popup.tree, node => node.type === FlatModelRows)[0]
  return { popup, props, updates, trigger, layer, bar, rows }
}

test('compact chat pickers open the strength card, then switch models without closing the popup', async () => {
  const picker = compactPicker()
  let strength
  try {
    picker.trigger().props.onClick()
    assert.equal(picker.layer().props['data-view'], 'strength')
    assert.equal(picker.rows(), undefined, 'the initial card keeps the model list out of the strength controls')
    assert.equal(picker.bar().props.card, true)
    assert.equal(picker.bar().props.modelName, 'Flash')
    strength = mountEffortBar(picker.bar().props)
    const header = nodes(strength.tree, node => node.type === 'button' && node.props['aria-label'] === 'Choose a model')[0]
    assert.ok(header, 'the centered strength and model region is a direct model-picker entry')
    header.props.onClick()
    assert.equal(picker.layer().props['data-view'], 'models')
    assert.ok(picker.rows(), 'configured models appear immediately without opening a provider group')
    await picker.rows().props.onPick('official/pro')
    assert.equal(picker.trigger().props['aria-expanded'], true, 'choosing a model keeps the same popup open')
    assert.equal(picker.layer().props['data-view'], 'strength')
    assert.equal(picker.bar().props.card, true)
    assert.equal(JSON.stringify(picker.updates), JSON.stringify([['writer', { model: 'official/pro' }]]))
  } finally {
    strength?.unmount()
    picker.popup.unmount()
  }
})

test('returning from the configured-model list preserves selection and reopening starts on strength', () => {
  const picker = compactPicker()
  try {
    picker.trigger().props.onClick()
    picker.bar().props.onOpenModels()
    const back = nodes(picker.layer(), node => node.type === 'button' && node.props['aria-label'] === 'Back')[0]
    assert.ok(back)
    back.props.onClick()
    assert.equal(picker.layer().props['data-view'], 'strength')
    assert.deepEqual(picker.updates, [])
    picker.bar().props.onOpenModels()
    assert.equal(picker.layer().props['data-view'], 'models')
    picker.trigger().props.onClick()
    assert.equal(picker.trigger().props['aria-expanded'], false)
    picker.trigger().props.onClick()
    assert.equal(picker.layer().props['data-view'], 'strength')
    assert.equal(picker.trigger().props['aria-expanded'], true)
    assert.deepEqual(picker.updates, [], 'navigation must not silently replace the model or its strength')
  } finally { picker.popup.unmount() }
})

test('a session model save keeps the compact strength card open while its controls are busy', () => {
  const picker = compactPicker()
  try {
    picker.trigger().props.onClick()
    picker.popup.rerender({ ...picker.props, busy: true })
    assert.equal(picker.trigger().props['aria-expanded'], true)
    assert.equal(picker.layer().props['data-view'], 'strength')
    assert.equal(picker.bar().props.disabled, true)
    picker.popup.rerender(picker.props)
    assert.equal(picker.trigger().props['aria-expanded'], true)
    assert.equal(picker.bar().props.disabled, false)
    assert.deepEqual(picker.updates, [])
  } finally { picker.popup.unmount() }
})

test('compact pickers without a chosen model or with thinking disabled open configured models directly', () => {
  const cases = [
    { bot: { id: 'writer', name: 'Writer' } },
    { bot: { id: 'writer', name: 'Writer', model: 'removed/model' } },
    { withEfforts: false },
  ]
  for (const extra of cases) {
    const picker = compactPicker(extra)
    try {
      picker.trigger().props.onClick()
      assert.equal(picker.layer().props['data-view'], 'models')
      assert.ok(picker.rows())
      assert.equal(picker.bar(), undefined)
    } finally { picker.popup.unmount() }
  }
})

test('the compact model list shows configured choices across providers immediately and searches the full list', () => {
  const models = [
    { ref: 'first/same', provider: 'first', providerName: 'First', name: 'Same' },
    { ref: 'other/chat', provider: 'other', providerName: 'Other', name: 'Chat' },
    { ref: 'blocked/hidden', provider: 'blocked', providerName: 'Unconfigured', name: 'Hidden', needsKey: true },
  ]
  const picked = []
  const render = (extra = {}) => FlatModelRows({ models, current: 'first/same', onPick: ref => picked.push(ref), ...extra })
  const rows = tree => (Array.isArray(tree) ? tree : [tree]).flatMap(entry => nodes(entry, node => node.props.role === 'menuitemradio'))
  const choices = rows(render())
  assert.equal(choices.length, 3, 'another provider does not require a separate expansion step')
  assert.equal(choices[0].props['aria-checked'], true)
  for (const choice of choices) choice.props.onClick()
  assert.deepEqual(picked, ['first/same', 'other/chat', 'blocked/hidden'], 'registered models remain discoverable when their key needs repair')
  picked.length = 0
  const searched = rows(render({ query: 'Other Chat' }))
  assert.equal(searched.length, 1)
  searched[0].props.onClick()
  assert.deepEqual(picked, ['other/chat'])
  const missingKeyCurrent = rows(render({ current: 'blocked/hidden' }))
  assert.equal(missingKeyCurrent.length, 3, 'a current model with a missing key remains visible for repair')
  assert.equal(missingKeyCurrent.at(-1).props['aria-checked'], true)
})

const cloudModel = (provider, id, name, extra = {}) => ({ ref: `${provider}/${id}`, provider, id, name, providerName: 'MoMo cloud', source: 'momo-cloud', ...extra })

test('the compact cloud model trigger uses the model family rather than the gateway protocol', async t => {
  const cases = [
    [cloudModel('momo-cloud-anthropic', 'gpt-6.2-sol', 'Claude-compatible GPT 6.2 Sol'), 'openai'],
    [cloudModel('momo-cloud', 'claude-opus-5', 'Claude Opus 5'), 'anthropic'],
    [cloudModel('momo-cloud-responses', 'private-alias-v4', 'DeepSeek V4'), 'deepseek'],
    [cloudModel('momo-cloud-anthropic', 'new-model-v4', 'New Model'), null],
  ]
  for (const [model, family] of cases) await t.test(model.ref, () => {
    const picker = compactPicker({ bot: { id: 'agent', model: model.ref }, roster: { models: [model] } })
    try {
      const trigger = picker.trigger()
      assert.equal(trigger.props['aria-label'], `Model: ${model.name} · MoMo Cloud`)
      const [mark] = nodes(trigger, node => node.props.className === 'bt-model-mark')
      const [icon] = mark.children
      if (family) {
        assert.equal(icon.type, ProviderLogo)
        const rendered = ProviderLogo(icon.props)
        const expected = ProviderLogo({ logoId: family, size: 16 })
        assert.equal(rendered.props.viewBox, expected.props.viewBox)
        assert.equal(rendered.children[0].props.fill, expected.children[0].props.fill)
      } else {
        assert.equal(icon.props.className, 'bt-model-monogram')
        assert.equal(icon.children.join(''), 'M')
      }
    } finally { picker.popup.unmount() }
  })
})

test('the compact picker merges protocol routes, labels both sources and applies only the cloud shortlist', () => {
  const claude = cloudModel('momo-cloud-anthropic', 'claude-opus', 'Claude Opus')
  const claudeChat = cloudModel('momo-cloud-openai', claude.id, claude.name)
  const gpt = cloudModel('momo-cloud-openai', 'gpt-5.2', 'GPT 5.2')
  const hidden = cloudModel('momo-cloud-openai', 'gpt-hidden', 'Hidden GPT', { pickerHidden: true })
  const custom = { ref: 'personal/gpt-5.2', provider: 'personal', id: gpt.id, name: gpt.name, providerName: 'Personal', source: 'custom-api' }
  const picked = []
  const render = (extra = {}) => {
    const result = FlatModelRows({ models: [claude, claudeChat, gpt, hidden, custom], current: claudeChat.ref, onPick: ref => picked.push(ref), ...extra })
    return Array.from(Array.isArray(result) ? result : [result]).flatMap(entry => nodes(entry, node => node.props.role === 'menuitemradio'))
  }
  const rows = render()
  assert.deepEqual(rows.map(row => row.props['aria-description']), [claudeChat.ref, gpt.ref, custom.ref])
  assert.equal(rows[0].props['aria-checked'], true)
  const labels = rows.map(row => nodes(row, node => node.props.className === 'bt-model-flat-provider')[0].children.join(''))
  assert.deepEqual(labels, ['MoMo Cloud', 'MoMo Cloud', 'Custom API · Personal'])
  render({ query: 'momo cloud gpt' }).forEach(row => row.props.onClick())
  render({ query: 'custom api gpt' }).forEach(row => row.props.onClick())
  assert.deepEqual(picked, [gpt.ref, custom.ref])
  const inherited = render({ current: undefined, defaultModel: claudeChat.ref })
  assert.equal(inherited[0].props['aria-description'], claudeChat.ref)
  assert.equal(nodes(inherited[0], node => node.children?.includes('Default')).length, 1)
})

test('the shared cloud picker keeps the current protocol and offers a confirmed strength route', async () => {
  effortCache.clear()
  const id = 'future-generic-model-v11'
  const chat = cloudModel('momo-cloud', id, 'Future Model')
  const responses = cloudModel('momo-cloud-responses', id, 'Future Model', { reasoningKey: 'authorized-strengths' })
  const messages = cloudModel('momo-cloud-anthropic', id, 'Future Model', { reasoningKey: 'other-authorized-strengths' })
  const own = { ref: `custom/${id}`, provider: 'custom', providerName: 'Personal', source: 'custom-api', id, name: chat.name }
  const roster = { models: [chat, responses, messages, own], defaultModel: chat.ref }
  const updates = []
  const picker = compactPicker({
    bot: { id: 'writer', name: 'Writer', model: chat.ref }, roster,
    actions: {
      efforts: async ref => ref === responses.ref ? thinking : undefined,
      updateBot: async (id, patch) => { updates.push([id, { ...patch }]); return true },
    },
  })
  const rows = props => Array.from(FlatModelRows(props))
  const refs = list => list.map(row => row.props['aria-description'])
  const detail = row => nodes(row, node => node.props.className === 'bt-model-flat-provider')[0].children.join('')
  const chooseModel = () => nodes(picker.popup.tree, node => node.props.className === 'bt-strength-model')[0].props.onClick()
  try {
    assert.deepEqual(refs(rows({ models: roster.models, defaultModel: roster.defaultModel })), [responses.ref, own.ref], 'a new choice defaults to a route with confirmed thinking levels')
    picker.trigger().props.onClick()
    await settle()
    assert.equal(picker.bar(), undefined, 'opening an existing no-effort protocol does not change it')
    assert.deepEqual(updates, [])
    const shortcut = () => nodes(picker.popup.tree, node => node.props.className === 'bt-strength-alternative')[0]
    assert.match(shortcut().children.join(''), /OpenAI Responses.*Adjustable thinking/)
    chooseModel()
    const visible = rows(picker.rows().props)
    assert.deepEqual(refs(visible), [chat.ref, responses.ref, own.ref])
    assert.match(detail(visible[0]), /OpenAI Chat/)
    assert.match(detail(visible[1]), /OpenAI Responses.*Adjustable thinking/)
    assert.equal(visible[0].props['aria-checked'], true)
    assert.deepEqual(refs(rows({ ...picker.rows().props, query: 'Anthropic Messages' })), [messages.ref])
    assert.deepEqual(updates, [])
    nodes(picker.popup.tree, node => node.props.className === 'bt-model-back')[0].props.onClick()
    await shortcut().props.onClick()
    assert.deepEqual(updates, [['writer', { model: responses.ref }]])

    picker.popup.rerender({ ...picker.props, bot: { ...picker.props.bot, model: responses.ref, effort: 'high' } })
    await settle()
    assert.equal(picker.bar()?.props.current, 'high')
    picker.bar().props.onOpenModels()
    const selected = rows(picker.rows().props)
    assert.deepEqual(refs(selected), [responses.ref, own.ref], 'leave a working selection and its effort in place')
    assert.equal(selected[0].props['aria-checked'], true)
    assert.deepEqual(refs(rows({ ...picker.rows().props, query: 'OpenAI Chat' })), [chat.ref], 'the prior protocol remains an explicit choice in protocol search')
    await selected[0].props.onClick()
    assert.equal(picker.bar()?.props.current, 'high')
    assert.equal(updates.length, 1)
  } finally {
    picker.popup.unmount()
    effortCache.clear()
  }
})

test('a hidden current cloud model stays served and opens the cloud selection settings', () => {
  const hidden = cloudModel('momo-cloud-openai', 'gpt-5.2', 'GPT 5.2', { pickerHidden: true })
  const calls = []
  const picker = compactPicker({
    roster: { models: [hidden] },
    bot: { id: 'writer', name: 'Writer', model: hidden.ref },
    withEfforts: false,
    actions: { openMoMoAccount: target => calls.push(target), openModels: () => calls.push('providers') },
  })
  try {
    assert.equal(picker.trigger().props['data-missing'], undefined)
    assert.match(picker.trigger().props['aria-label'], /GPT 5\.2.*MoMo Cloud/)
    picker.trigger().props.onClick()
    const footer = label => nodes(picker.popup.tree, node => node.type === 'button' && nodes(node, child => child.children?.includes(label)).length > 0)[0]
    assert.ok(footer('Models and providers…'))
    footer('Choose cloud models').props.onClick()
    assert.deepEqual(calls, ['momo-cloud-models'])
  } finally { picker.popup.unmount() }
  const roster = { ...emptyChief, models: [hidden], momoAccountConnection: { state: 'connected', catalog: 'ready' } }
  const dock = mount(ModelChoiceDock, { sessionId: 'chief', useRoster: select => select(roster), actions: { openMoMoAccount: target => calls.push(target) } })
  assert.match(dockText(dock), /No cloud models are selected/)
  assert.equal(dockButtons(dock, 'Sign in to MoMo').length, 0)
  assert.equal(dockButtons(dock, 'Refresh cloud models').length, 0)
  dockButtons(dock, 'Choose cloud models')[0].props.onClick()
  assert.deepEqual(calls, ['momo-cloud-models', 'momo-cloud-models'])
  dock.unmount()
})

test('queued, background and menu scrolls preserve search; new ancestor and page scrolls close it', (t) => {
  const model = { ref: 'official/flash', provider: 'official', name: 'DeepSeek Flash' }
  const { type, props } = ModelMenu({ bot: { id: 'new-bot', name: 'New Bot' }, roster: { models: [model] }, actions: {} })
  const popup = mount(type, props)
  const form = new Element()
  const trigger = () => popup.tree.children[0]
  const menu = () => nodes(popup.tree, node => node.props.role === 'menu')[0]
  const search = () => nodes(menu(), node => node.props.type === 'search')[0]
  const open = () => {
    trigger().props.onClick()
    assert.equal(trigger().props['aria-expanded'], true)
  }
  const scroll = target => listeners.findLast(entry => entry.name === 'scroll' && entry.capture === true).fn({ target })
  sandbox.document.scrollingElement = new Element()
  t.after(() => {
    popup.unmount()
    sandbox.document.activeElement = null
    delete sandbox.document.scrollingElement
  })

  trigger().props.ref.current = Object.assign(new Element(form), {
    parentElement: form,
    getBoundingClientRect: () => ({ top: 60, bottom: 92, right: 300, width: 160 }),
  })
  open()
  const portal = new Element()
  menu().props.ref.current = portal
  const field = new Element(portal)
  sandbox.document.activeElement = field
  search().props.onChange({ target: { value: 'flash' } })
  for (const target of [form, sandbox.document, sandbox.document.scrollingElement, new Element(), new Element(portal), sandbox.window]) {
    scroll(target)
    assert.equal(trigger().props['aria-expanded'], true)
    assert.equal(search().props.value, 'flash')
    assert.equal(sandbox.document.activeElement, field)
  }

  for (const target of [form, sandbox.document, sandbox.document.scrollingElement]) {
    const scroller = target === sandbox.document ? sandbox.document.scrollingElement : target
    scroller.scrollTop = (scroller.scrollTop ?? 0) + 12
    scroll(target)
    assert.equal(trigger().props['aria-expanded'], false)
    if (target !== sandbox.document.scrollingElement) open()
  }
})

test('the popup can open before models load, then focus a model row from search', () => {
  listeners.length = 0
  let refreshed = 0
  const { type, props } = ModelMenu({
    bot: { id: 'new-bots', name: 'New Bots' }, roster: { models: [] }, withEfforts: false,
    actions: { refreshModels: () => { refreshed += 1 } },
  })
  const popup = mount(type, props)
  const trigger = popup.tree.children[0]
  trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 60, bottom: 92, right: 300, width: 160 }) }
  trigger.props.onClick()
  assert.equal(refreshed, 1)
  const menu = () => nodes(popup.tree, node => node.props.role === 'menu')[0]
  const search = () => nodes(menu(), node => node.props.type === 'search')[0]
  assert.ok(menu())
  assert.equal(search(), undefined)

  popup.rerender({ ...props, roster: { models: [{ ref: 'official/flash', provider: 'official', name: 'DeepSeek Flash' }] } })
  assert.equal(search().props.autoFocus, true)
  const field = {}
  const row = { focus: () => { sandbox.document.activeElement = row } }
  menu().props.ref.current = { querySelectorAll: () => [row] }
  sandbox.document.activeElement = field
  search().props.onKeyDown({ ...keydown('ArrowDown'), currentTarget: field })
  assert.equal(sandbox.document.activeElement, row)
  sandbox.document.activeElement = null
})

test('wide select triggers fill stacked drawer and form fields while keeping settings controls capped', () => {
  assert.match(MODEL_CSS, /\.bt-model-trigger\[data-wide\]\{[^}]*max-width:min\(340px,100%\)/)
  assert.match(MODEL_CSS, /:is\(\.bt-drawer-model,\.bt-field\)\s+\.bt-model-trigger\[data-wide\]\{width:100%;max-width:100%\}/)
  assert.match(MODEL_CSS, /\.bt-model-effort\{padding:2px 0 3px\}/)
  assert.match(MODEL_CSS, /\.bt-model-effort \.bt-effort-bar\{padding:4px 12px 5px\}/)
  assert.match(MODEL_CSS, /\.bt-effort-track:focus-visible\{outline:2px solid var\(--bt-accent\);outline-offset:2px\}/)
})

test('reopening the model picker clears stale effortCache entries (empty and non-empty) and requeries efforts', async () => {
  effortCache.clear()
  let served = { efforts: [] }
  let queries = 0
  const model = { ref: 'openai-chatgpt/gpt-5.5', provider: 'openai-chatgpt', providerName: 'ChatGPT (plan)', name: 'GPT-5.5' }
  const { type, props } = ModelMenu({
    bot: { id: 'b1', name: 'B1', model: model.ref },
    roster: { models: [model] },
    actions: {
      efforts: async () => { queries += 1; return served },
      refreshModels: () => {},
    },
    run: () => {},
  })
  const popup = mount(type, props)
  await settle()
  assert.equal(queries, 1)
  assert.equal(nodes(popup.tree, node => node.type === EffortBar).length, 0)

  // Server refreshes to expose efforts; reopening the picker clears cache and re-fetches.
  served = { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
  const clickTrigger = () => {
    const trigger = popup.tree.children[0]
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 60, bottom: 92, right: 300, width: 160 }) }
    trigger.props.onClick()
  }
  clickTrigger()
  await settle()
  assert.equal(queries, 2)
  assert.deepEqual(Array.from(nodes(popup.tree, node => node.type === EffortBar)[0].props.reasoning.efforts, e => e.id), ['low', 'high'])

  // Close and update server again (non-empty -> empty); reopening must also evict stale positive cache.
  clickTrigger()
  served = { efforts: [] }
  clickTrigger()
  await settle()
  assert.equal(queries, 3)
  assert.equal(nodes(popup.tree, node => node.type === EffortBar).length, 0)
  popup.unmount()
})

test('an open cloud picker follows reasoning changes for its route without saving a selection', async () => {
  effortCache.clear()
  const model = { ref: 'momo-cloud-responses/test-chat', name: 'Test Chat', source: 'momo-cloud', reasoningWritable: false }
  const levels = { efforts: [{ id: 'medium', name: 'Medium' }, { id: 'xhigh', name: 'Extra high' }], defaultEffort: 'medium' }
  let reasoning = { efforts: [] }
  const reads = []
  const writes = []
  const picker = compactPicker({
    bot: { id: 'agent-session', model: model.ref }, roster: { models: [model] },
    actions: {
      efforts: async ref => { reads.push(ref); return reasoning },
      refreshModels() {},
      updateBot: async (id, patch) => { writes.push(['bot', id, patch]) },
    },
    onPick: ref => { writes.push(['agent-model', ref]) },
    onPickEffort: async effort => { writes.push(['agent-effort', effort]); return true },
  })
  const update = entry => picker.popup.rerender({ ...picker.props, roster: { models: [entry] } })
  try {
    picker.trigger().props.onClick()
    await settle()
    assert.equal(picker.bar(), undefined)
    const openedReads = reads.length
    reasoning = levels
    update({ ...model, reasoning })
    await settle()
    assert.ok(picker.bar(), 'the newly announced levels reveal the slider while it is open')
    assert.deepEqual(Array.from(picker.bar().props.reasoning.efforts, effort => effort.id), ['medium', 'xhigh'])
    assert.deepEqual(reads.slice(openedReads), [model.ref], 'only the current protocol route is refreshed')
    update({ ...model, reasoning: structuredClone(levels) })
    await settle()
    assert.equal(reads.length, openedReads + 1, 'an equivalent catalog entry does not requery')
    assert.deepEqual(writes, [])
    await picker.bar().props.onPick('xhigh')
    assert.deepEqual(writes, [['agent-effort', 'xhigh']])

    reasoning = { efforts: [] }
    update(model)
    await settle()
    assert.equal(picker.bar(), undefined, 'revoked levels no longer render a slider')
    assert.deepEqual(nodes(picker.popup.tree, node => node.props.className === 'bt-strength-value').map(node => node.children.join('')), ['Default'])
    assert.deepEqual(reads.slice(openedReads), [model.ref, model.ref])
    assert.deepEqual(writes, [['agent-effort', 'xhigh']], 'a capability refresh never writes back a default')
  } finally {
    picker.popup.unmount()
    effortCache.clear()
  }
})

test('the Agent picker uses live cloud capabilities over stale session controls without resetting its saved top slot', async () => {
  effortCache.clear()
  const model = { ref: 'momo-cloud-responses/agent-only', name: 'Agent Only', source: 'momo-cloud', reasoningWritable: false }
  const max = { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] }
  const ultra = { efforts: [max.efforts[0], { id: 'max', name: 'Ultra' }] }
  const writes = []
  let reasoning = max
  const props = {
    sessionId: 'agent-session',
    controls: { model: { ref: model.ref, effort: 'max', reasoning: max } },
    roster: { models: [{ ...model, reasoningKey: 'with-max' }] },
    actions: {
      efforts: async ref => { assert.equal(ref, model.ref); return reasoning },
      selectSessionModel: async (...args) => { writes.push(args) },
    },
  }
  const agent = mount(ClassicModelControl, props)
  const pickerProps = () => nodes(agent.tree, node => node.type === ModelMenu)[0].props
  const picker = compactPicker(pickerProps())
  const update = entry => {
    agent.rerender({ ...props, roster: { models: [entry] } })
    picker.popup.rerender(pickerProps())
  }
  try {
    picker.trigger().props.onClick()
    await settle()
    assert.equal(picker.bar().props.reasoning.efforts.at(-1).name, 'Max')
    assert.equal(picker.bar().props.current, 'max')

    reasoning = ultra
    update({ ...model, reasoningKey: 'with-ultra' })
    await settle()
    assert.equal(picker.bar().props.reasoning.efforts.at(-1).name, 'Ultra')
    assert.equal(picker.bar().props.current, 'max', 'Max and its Ultra wire mapping use the same saved slot')
    assert.deepEqual(writes, [])

    reasoning = { efforts: [] }
    update(model)
    assert.equal(picker.bar(), undefined, 'stale Agent session controls must not revive revoked cloud levels')
    await settle()
    assert.equal(picker.layer().props['data-view'], 'strength', 'the Agent popup stays open')
    assert.equal(picker.bar(), undefined)
    assert.deepEqual(nodes(picker.popup.tree, node => node.props.className === 'bt-strength-value').map(node => node.children.join('')), ['Default'])
    assert.deepEqual(writes, [])

    reasoning = ultra
    update({ ...model, reasoningKey: 'with-ultra' })
    await settle()
    await picker.bar().props.onPick('high')
    assert.deepEqual(writes, [['agent-session', model.ref, 'high']])
  } finally {
    picker.popup.unmount()
    agent.unmount()
    effortCache.clear()
  }
})

test('a cloud model strength lookup distinguishes loading, failure and no declared levels', async () => {
  const model = cloudModel('momo-cloud-responses', 'future-model', 'Future Model')
  const reads = []
  const picker = compactPicker({
    bot: { id: 'writer', model: model.ref }, roster: { models: [model] },
    actions: { efforts: () => new Promise((resolve, reject) => reads.push({ resolve, reject })) },
  })
  const note = () => nodes(picker.popup.tree, node => node.props.className === 'bt-strength-note')[0]?.children.join('')
  try {
    picker.trigger().props.onClick()
    assert.match(note(), /Reading thinking levels/)
    reads.at(-1).reject(new Error('disconnected'))
    await settle()
    assert.match(note(), /Could not read thinking levels/)
    assert.equal(picker.bar(), undefined)
    picker.trigger().props.onClick()
    picker.trigger().props.onClick()
    assert.match(note(), /Reading thinking levels/)
    reads.at(-1).resolve({ efforts: [] })
    await settle()
    assert.match(note(), /No adjustable thinking levels/)
    assert.equal(picker.bar(), undefined)
  } finally {
    picker.popup.unmount()
  }
})

test('a late cloud effort response cannot restore revoked levels in the picker or cache', async () => {
  effortCache.clear()
  const model = { ref: 'momo-cloud-anthropic/test-chat', name: 'Test Chat', source: 'momo-cloud', reasoningWritable: false }
  const original = { ...model, reasoning: thinking }
  const reads = []
  const picker = compactPicker({
    bot: { id: 'writer', model: model.ref }, roster: { models: [original] },
    actions: { efforts: ref => new Promise(resolve => reads.push({ ref, resolve })) },
  })
  try {
    picker.trigger().props.onClick()
    assert.ok(picker.bar())
    assert.deepEqual(reads.map(read => read.ref), [model.ref])
    picker.popup.rerender({ ...picker.props, roster: { models: [model] } })
    assert.deepEqual(reads.map(read => read.ref), [model.ref, model.ref])
    reads[1].resolve({ efforts: [] })
    await settle()
    assert.equal(picker.bar(), undefined)
    reads[0].resolve(thinking)
    await settle()
    assert.equal(picker.bar(), undefined)
    assert.equal(effortCache.get(model.ref)?.efforts?.length ?? 0, 0, 'a stale reply must not populate the cache')
  } finally {
    picker.popup.unmount()
    effortCache.clear()
  }
})

test('opening a model with empty catalog reasoning refreshes its newly configured thinking levels', async () => {
  effortCache.clear()
  const model = { ref: 'custom-gpt/gpt-6.1-sol', provider: 'custom-gpt', name: 'GPT-6.1 Sol', reasoning: { efforts: [] } }
  let queries = 0
  const { type, props } = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: model.ref },
    roster: { models: [model] },
    actions: { efforts: async () => { queries += 1; return thinking }, refreshModels: () => {} },
    run: promise => promise,
  })
  const popup = mount(type, props)
  try {
    const trigger = popup.tree.children[0]
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 60, bottom: 92, right: 300, width: 160 }) }
    trigger.props.onClick()
    await settle()
    assert.ok(queries > 0, 'an empty catalog entry must not suppress the authoritative capability read')
    const bar = nodes(popup.tree, node => node.type === EffortBar)[0]
    assert.ok(bar, 'the newly configured thinking levels should be selectable in the open menu')
    assert.deepEqual(Array.from(bar.props.reasoning.efforts, effort => effort.id), ['low', 'high'])
  } finally {
    popup.unmount()
    effortCache.clear()
  }
})

test('switching models never renders the previous model thinking levels while the next capability read is pending', async () => {
  effortCache.clear()
  const models = [
    { ref: 'custom-gpt/reasoning', provider: 'custom-gpt', name: 'Reasoning' },
    { ref: 'custom-gpt/plain', provider: 'custom-gpt', name: 'Plain' },
  ]
  let resolveNext
  const nextRead = new Promise(resolve => { resolveNext = resolve })
  const { type, props } = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: models[0].ref },
    roster: { models }, inline: true,
    actions: { efforts: async ref => ref === models[0].ref ? thinking : nextRead },
    run: promise => promise,
  })
  const menu = mount(type, props)
  try {
    await settle()
    assert.equal(nodes(menu.tree, node => node.type === EffortBar).length, 1)
    const firstNewRender = menu.renders.length
    menu.rerender({ ...props, bot: { ...props.bot, model: models[1].ref } })
    const bars = menu.renders.slice(firstNewRender).flatMap(tree => nodes(tree, node => node.type === EffortBar))
    assert.equal(bars.length, 0, 'old thinking levels must never flash on or be selectable for the new model')
    resolveNext({ efforts: [] })
    await settle()
    assert.equal(nodes(menu.tree, node => node.type === EffortBar).length, 0)
  } finally {
    resolveNext({ efforts: [] })
    menu.unmount()
    effortCache.clear()
  }
})

test('saving thinking setup refreshes the current model and immediately replaces setup with its effort selector', async () => {
  effortCache.clear()
  let served = { efforts: [] }
  let refreshes = 0
  const model = { ref: 'custom-gpt/gpt-6.1-sol', provider: 'custom-gpt', name: 'GPT-6.1 Sol', reasoning: { efforts: [] } }
  const { type, props } = ModelMenu({
    bot: { id: 'writer', name: 'Writer', model: model.ref }, roster: { models: [model] },
    actions: {
      efforts: async () => served,
      refreshModels: async () => { refreshes += 1 },
      providerDetail: async () => {}, saveProvider: async () => {},
    },
    run: promise => promise,
  })
  const popup = mount(type, props)
  try {
    const trigger = popup.tree.children[0]
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top: 60, bottom: 92, right: 300, width: 160 }) }
    trigger.props.onClick()
    await settle()
    const setup = nodes(popup.tree, node => node.type === ModelReasoningSetup)[0]
    assert.ok(setup)
    assert.equal(setup.props.modelRef, model.ref)
    assert.equal(nodes(popup.tree, node => node.type === EffortBar).length, 0)
    const before = refreshes
    served = thinking
    await setup.props.onSaved()
    await settle()
    assert.equal(refreshes, before + 1)
    assert.equal(nodes(popup.tree, node => node.type === ModelReasoningSetup).length, 0)
    assert.deepEqual(Array.from(nodes(popup.tree, node => node.type === EffortBar)[0].props.reasoning.efforts, effort => effort.id), ['low', 'high'])
  } finally {
    popup.unmount()
    effortCache.clear()
  }
})

test('Fable cloud efforts reach the slider and save on the selected route, while unknown models show Default', async t => {
  effortCache.clear()
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(LlmRuntime)
  ctx.provide('settings', { configure: () => () => {} })
  ctx.provide('credentials', { resolve: async () => undefined })
  const id = 'claude-fable-5-2'
  const catalog = accountModels([
    { id, name: 'Claude Fable 5', api: 'openai-completions' },
    { id, name: 'Claude Fable 5', api: 'anthropic-messages', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
    { id: 'unknown-cloud-model', api: 'anthropic-messages' },
  ], reasoningLevelsOf())
  const providers = {}
  for (const { api, ...model } of catalog) {
    const provider = providers[MOMO_PROVIDERS[api]] ??= { api, baseURL: 'http://127.0.0.1:1', models: [] }
    provider.models.push(model)
  }
  ctx.plugin(dshPiAi, { providers })
  await settle()
  const ref = `momo-cloud-anthropic/${id}`
  const unknownRef = 'momo-cloud-anthropic/unknown-cloud-model'
  const bot = { id: 'writer', name: 'Writer', model: ref }
  const rt = { ctx, state: { bots: { writer: bot } }, isMoMoProvider: provider => Object.hasOwn(providers, provider) }
  installModels(rt)
  const updates = []
  const picker = compactPicker({
    bot, roster: { models: await rt.catalog(), defaultModel: `momo-cloud/${id}` },
    actions: {
      efforts: rt.reasoningOf, providerDetail: async () => {}, saveProvider: async () => {},
      updateBot: async (botId, patch) => { updates.push([botId, { ...patch }]); return true },
    },
  })
  let strength
  try {
    picker.trigger().props.onClick()
    await settle()
    assert.ok(picker.bar(), 'the authorized levels produce a strength slider')
    assert.deepEqual(Array.from(picker.bar().props.reasoning.efforts, effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
    picker.bar().props.onOpenModels()
    const rows = () => FlatModelRows(picker.rows().props)
    const fableRows = rows().filter(row => row.props['aria-description']?.endsWith(`/${id}`))
    assert.equal(fableRows.length, 1)
    assert.equal(fableRows[0].props['aria-description'], ref)
    assert.equal(fableRows[0].props['aria-checked'], true)
    await fableRows[0].props.onClick()
    assert.deepEqual(updates, [], 'reselecting the current cloud model must not switch protocol')

    strength = mountEffortBar(picker.bar().props)
    const slider = () => nodes(strength.tree, node => node.props.role === 'slider')[0]
    const track = { getBoundingClientRect: () => ({ left: 0, width: 222 }) }
    slider().props.ref.current = track
    const pointer = (clientX) => ({ pointerId: 1, button: 0, clientX, currentTarget: track, preventDefault() {} })
    slider().props.onPointerDown(pointer(11))
    slider().props.onPointerMove(pointer(131))
    assert.equal(slider().props['aria-valuetext'], 'High')
    assert.deepEqual(updates, [], 'dragging only previews the level')
    slider().props.onPointerUp(pointer(211))
    await settle()
    assert.equal(slider().props['aria-valuetext'], 'Max')
    assert.deepEqual(updates, [['writer', { effort: 'max' }]])

    picker.bar().props.onOpenModels()
    await rows().find(row => row.props['aria-description'] === unknownRef).props.onClick()
    assert.deepEqual(updates.at(-1), ['writer', { model: unknownRef }])
    picker.popup.rerender({ ...picker.props, bot: { ...bot, model: unknownRef } })
    await settle()
    assert.equal(picker.bar(), undefined, 'unknown cloud capabilities are not guessed')
    assert.equal(nodes(picker.popup.tree, node => node.type === ModelReasoningSetup).length, 0, 'the account-managed provider cannot be edited here')
    assert.deepEqual(nodes(picker.popup.tree, node => node.props.className === 'bt-strength-value').map(node => node.children.join('')), ['Default'])
  } finally {
    strength?.unmount()
    picker.popup.unmount()
    effortCache.clear()
  }
})
