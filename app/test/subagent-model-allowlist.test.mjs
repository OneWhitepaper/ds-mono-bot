import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const namespace = 'subagent-model-selection-settings'
const { outputFiles: [bundle] } = await build({
  stdin: {
    contents: "export { PluginsSettingsPage } from './ui/src/engine-settings.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false,
  external: ['react', 'react-dom'],
  plugins: [{ name: 'allowlist-test', setup(bundler) {
    bundler.onResolve({ filter: /\/src\/client\/api\.js$/ }, () => ({ path: 'host', namespace: 'test' }))
    bundler.onResolve({ filter: /\/src\/client\/cells\.js$/ }, () => ({ path: 'cells', namespace: 'test' }))
    bundler.onResolve({ filter: /^\.\/primitives\.js$/ }, () => ({ path: 'primitives', namespace: 'test' }))
    bundler.onLoad({ filter: /.*/, namespace: 'test' }, ({ path }) => ({ contents: {
      host: 'export const call = (...args) => globalThis.host(...args)',
      cells: 'export const workPhrase = () => ""',
      primitives: 'export const writeClipboard = async () => true',
    }[path], loader: 'js' }))
  } }],
})

function mount(call) {
  let frame
  const slots = new Map()
  const cell = (make) => {
    const index = frame.index++
    return frame.slots[index] ??= make()
  }
  const effect = (run, deps) => {
    const state = cell(() => ({}))
    if (deps?.some((value, i) => !Object.is(value, state.deps?.[i])) || state.deps === undefined || deps === undefined) {
      frame.effects.push(() => { state.stop?.(); state.stop = run(); state.deps = deps })
    }
  }
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useEffect: effect,
    useLayoutEffect: effect,
    useId: () => ':test:',
    useRef: initial => cell(() => ({ current: initial })),
    useMemo(compute, deps) {
      const state = cell(() => ({}))
      if (!state.deps || deps === undefined || deps.some((value, index) => !Object.is(value, state.deps[index]))) {
        state.value = compute()
        state.deps = deps
      }
      return state.value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState(initial) {
      const state = cell(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next }]
    },
  }
  const module = { exports: {} }
  runInNewContext(bundle.text, {
    module, exports: module.exports, host: call, AbortController, URL,
    require: name => name === 'react' ? react : { createPortal: node => node },
    document: { body: { dataset: {} }, documentElement: { dataset: {} } },
    window: { addEventListener() {}, removeEventListener() {} },
    setTimeout, clearTimeout,
  })
  const render = (props = {}) => {
    const effects = []
    const expand = (node, path) => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${i}`))
      if (typeof node.type !== 'function' || node.type.name === 'SelectMenu') {
        return { ...node, props: { ...node.props, children: expand(node.props?.children ?? [], `${path}/child`) } }
      }
      const values = slots.get(path) ?? []
      slots.set(path, values)
      const parent = frame
      frame = { index: 0, slots: values, effects }
      try {
        const output = node.type(node.props)
        return expand(output, `${path}:${node.type.name}`)
      } finally { frame = parent }
    }
    const tree = expand(react.createElement(module.exports.PluginsSettingsPage, {
      surfaceMode: 'agent', subTarget: 'subagents', ...props,
    }), 'page')
    for (const fn of effects) fn()
    return tree
  }
  return render
}

function find(node, match) {
  if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
  if (!node || typeof node !== 'object') return undefined
  return match(node) ? node : find(node.props?.children, match)
}

const byRole = (tree, role) => find(tree, node => node.props?.role === role)
const named = (tree, name) => find(tree, node => node.props?.['aria-label'] === name)
const flush = () => new Promise(resolve => setImmediate(resolve))

function setup({ enabled = false, allowedModels = [], models = [], writable = true, supportsDefault = false, defaultModel, graphSchema = false } = {}) {
  let descriptor = { ns: namespace, revision: 3, value: { enabled, allowedModels, ...(defaultModel !== undefined ? { defaultModel } : {}) },
    schema: { type: 'object', dict: {
      enabled: { type: 'boolean' },
      allowedModels: { type: 'array', inner: { type: 'object' } },
      ...(supportsDefault ? { defaultModel: { type: 'object' } } : {}),
    } } }
  if (graphSchema) descriptor = { ...descriptor, schema: { uid: 1, refs: { 1: descriptor.schema } } }
  const mutations = []
  const render = mount(async (endpoint, body) => {
    if (endpoint === 'engine-plugins-list') return { available: true, plugins: [], bundles: [] }
    if (endpoint === 'engine-settings-list') return { available: true, writable, namespaces: [descriptor] }
    if (endpoint === 'models') return { modelsKey: 'key' }
    if (endpoint === 'state') return { models }
    if (endpoint === 'engine-model-catalog') return { groups: [...new Set(models.map(m => m.provider))].map(id => ({ id, name: id, models: models.filter(m => m.provider === id).map(m => ({ id: m.id, name: m.name })) })) }
    if (endpoint === 'engine-settings-mutate') {
      const { value, revision } = descriptor
      const request = JSON.parse(JSON.stringify(body))
      mutations.push(request)
      descriptor = { ...descriptor, revision: revision + 1, value: { ...value } }
      for (const op of request.ops) {
        if (op.op === 'unset') delete descriptor.value[op.path[0]]
        else descriptor.value[op.path[0]] = op.value
      }
      return descriptor
    }
    assert.fail(`Unexpected endpoint ${endpoint}`)
  })
  const loaded = async (props) => {
    render(props)
    await flush()
    render(props)
    await flush()
    return render(props)
  }
  return { render, loaded, mutations }
}

const model = { provider: 'custom', providerName: 'Custom', id: 'family/model', name: 'Custom model' }

const textOf = node => Array.isArray(node) ? node.map(textOf).join('')
  : node && typeof node === 'object' ? textOf(node.props?.children) : String(node ?? '')
const save = tree => find(tree, node => node.type === 'button' && textOf(node) === 'Save')
const route = (tree, ref) => find(tree, node => node.props?.['data-route-key'] === ref)

test('an empty allowlist cannot be committed until an exact catalog route is selected', async () => {
  const { render, loaded, mutations } = setup({ models: [model] })
  const original = await loaded()
  byRole(original, 'switch').props.onClick()
  let tree = await loaded()
  assert.equal(save(tree)?.props.disabled, true)
  assert.deepEqual(mutations, [], 'staging the switch does not write an empty enabled list')
  const picker = route(tree, 'custom/family/model')
  assert.ok(picker)
  picker.props.onChange()
  tree = render()
  assert.equal(save(tree)?.props.disabled, false)
  save(tree).props.onClick()
  await flush()
  assert.deepEqual(mutations, [
    { ns: namespace, expectedRevision: 3, ops: [
      { op: 'set', path: ['enabled'], value: true },
      { op: 'set', path: ['allowedModels'], value: [{ provider: 'custom', model: 'family/model' }] },
    ] },
  ])
})

test('an unavailable stored route is retained when adding another route', async () => {
  const saved = { provider: 'retired', model: 'old' }
  const { loaded, render, mutations } = setup({ enabled: true, allowedModels: [saved], models: [model] })
  const tree = await loaded()
  assert.equal(route(tree, 'retired/old')?.props.checked, true)
  route(tree, 'retired/old').props.onChange()
  assert.equal(save(render())?.props.disabled, true, 'an empty enabled list cannot be saved')
  route(render(), 'retired/old').props.onChange()
  route(render(), 'custom/family/model').props.onChange()
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations[0].ops[0].value, [saved, { provider: 'custom', model: 'family/model' }])
})

test('a read-only settings document cannot edit an existing allowlist', async () => {
  const { loaded, mutations } = setup({ enabled: true, writable: false, allowedModels: [{ provider: 'retired', model: 'old' }], models: [model] })
  const tree = await loaded()
  assert.equal(byRole(tree, 'switch')?.props.disabled, true)
  assert.equal(route(tree, 'retired/old')?.props.disabled, true)
  assert.equal(route(tree, 'custom/family/model')?.props.disabled, true)
  assert.deepEqual(mutations, [])
})

test('a legacy duplicate is explicitly repaired before the allowlist can be enabled', async () => {
  const saved = { provider: 'retired', model: 'old' }
  const { loaded, render, mutations } = setup({ allowedModels: [saved, saved] })
  const tree = await loaded()
  assert.equal(byRole(tree, 'switch')?.props.disabled, true)
  const repair = named(tree, 'Remove duplicate models')
  assert.ok(repair)
  repair.props.onClick()
  assert.deepEqual(mutations, [], 'repair follows the same explicit Save workflow')
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations[0].ops[0].value, [saved])
  assert.equal(byRole(render(), 'switch')?.props.disabled, false)
})

test('a malformed saved allowlist is kept until the user explicitly stages and saves its repair', async () => {
  const { loaded, render, mutations } = setup({ allowedModels: [{ provider: 'broken' }] })
  const tree = await loaded()
  assert.equal(byRole(tree, 'switch')?.props.disabled, true)
  assert.deepEqual(mutations, [])
  const reset = named(tree, 'Reset')
  assert.ok(reset)
  reset.props.onClick()
  assert.deepEqual(mutations, [])
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations, [{ ns: namespace, expectedRevision: 3, ops: [{ op: 'set', path: ['allowedModels'], value: [] }] }])
})

test('the default subagent model saves an exact route independently of the allowlist switch', async () => {
  const { loaded, render, mutations } = setup({ supportsDefault: true, models: [model] })
  const tree = await loaded()
  const select = named(tree, 'Default subagent model')
  assert.ok(select)
  select.props.onChange(select.props.options.find(option => option.label.includes('custom/family/model')).value)
  assert.deepEqual(mutations, [])
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations, [{ ns: namespace, expectedRevision: 3, ops: [{ op: 'set', path: ['defaultModel'], value: { provider: 'custom', model: 'family/model' } }] }])
})

test('the default model picker resolves the published graph-shaped settings schema', async () => {
  const { loaded, render, mutations } = setup({ supportsDefault: true, graphSchema: true, models: [model] })
  const tree = await loaded()
  const select = named(tree, 'Default subagent model')
  assert.ok(select)
  select.props.onChange(select.props.options.find(option => option.label.includes('custom/family/model')).value)
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations[0].ops, [{ op: 'set', path: ['defaultModel'], value: { provider: 'custom', model: 'family/model' } }])
})

test('an unavailable default remains selected and inherit removes only the default override', async () => {
  const { loaded, render, mutations } = setup({ supportsDefault: true, defaultModel: { provider: 'retired', model: 'old' }, models: [model] })
  const tree = await loaded()
  const select = named(tree, 'Default subagent model')
  assert.equal(select.props.value, 'retired\0old')
  assert.ok(select.props.options.some(option => option.value === 'retired\0old'))
  select.props.onChange('')
  save(render()).props.onClick()
  await flush()
  assert.deepEqual(mutations[0].ops, [{ op: 'unset', path: ['defaultModel'] }])
})

test('a malformed default requires an explicit replacement and read-only blocks the picker', async () => {
  const malformed = setup({ supportsDefault: true, defaultModel: { provider: 'broken' }, models: [model] })
  let tree = await malformed.loaded()
  assert.equal(named(tree, 'Default subagent model').props.value, '__invalid__')
  assert.equal(save(tree)?.props.disabled, true)
  named(tree, 'Default subagent model').props.onChange('')
  tree = malformed.render()
  assert.equal(save(tree)?.props.disabled, false)
  const locked = setup({ supportsDefault: true, models: [model], writable: false })
  assert.equal(named(await locked.loaded(), 'Default subagent model').props.disabled, true)
})
