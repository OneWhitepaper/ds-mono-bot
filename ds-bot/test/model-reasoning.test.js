import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const source = await loadClientBundle("export { reasoningPatch, ModelReasoningSetup } from './src/client/model-reasoning.js'")
const plain = value => JSON.parse(JSON.stringify(value))
const nodes = (tree, match) => (!tree || typeof tree !== 'object' ? [] : [...(match(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, match))])
const text = tree => typeof tree === 'string' ? tree : (tree?.children ?? []).map(text).join('')
const tick = () => new Promise(resolve => setImmediate(resolve))
const makeDetail = (models = {}) => ({
  id: 'custom-gpt', family: 'pi-ai', writable: true, declared: true, revision: 17,
  fields: ['models', 'modelOverrides'],
  models: {
    user: [
      { id: 'gpt-6.1-sol', name: 'My model', contextWindow: 256000, input: ['text', 'image'], reasoningEfforts: { low: 'fast', high: 'deep' } },
      { id: 'other', contextWindow: 100000, reasoningEfforts: false },
    ],
    inherited: [], overrides: null, installed: [], served: [], reasoningLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
    ...models,
  },
})

function environment() {
  const hooks = makeStatefulReact()
  const module = { exports: {} }
  runInNewContext(source, {
    module, exports: module.exports,
    require: name => name === 'react' ? hooks.React : {},
  })
  return { ...hooks, ...module.exports }
}

function component(actions, extra = {}) {
  const env = environment()
  const props = { modelRef: 'custom-gpt/gpt-6.1-sol', actions, ...extra }
  const render = () => env.render(env.React.createElement(env.ModelReasoningSetup, props))
  let tree = render()
  const button = label => nodes(tree, node => node.type === 'button' && text(node) === label)[0]
  return {
    env, props, button,
    get tree() { return tree },
    render() { tree = render(); return tree },
    async settle() { await tick(); await tick(); tree = render(); return tree },
  }
}

test('thinking capability edits change only the chosen explicit model and retain its other settings', () => {
  const { reasoningPatch } = environment()
  const detail = makeDetail()
  const before = structuredClone(detail)
  const mapping = { low: 'fast', medium: 'medium', high: 'deep' }
  const patch = reasoningPatch(detail, 'gpt-6.1-sol', mapping)
  assert.deepEqual(plain(patch), {
    models: [{ ...detail.models.user[0], reasoningEfforts: mapping }, detail.models.user[1]],
  })
  assert.deepEqual(detail, before, 'patch preparation must not mutate a provider snapshot')
})

test('catalog thinking edits preserve unrelated overrides and do not materialize a model list', () => {
  const { reasoningPatch } = environment()
  const overrides = { 'gpt-6.1-sol': { contextWindow: 128000, name: 'My alias' }, other: { reasoningEfforts: false } }
  const detail = makeDetail({ user: null, overrides, installed: [{ id: 'gpt-6.1-sol' }] })
  detail.declared = false
  const patch = reasoningPatch(detail, 'gpt-6.1-sol', { high: 'high' })
  assert.deepEqual(plain(patch), {
    modelOverrides: { ...overrides, 'gpt-6.1-sol': { ...overrides['gpt-6.1-sol'], reasoningEfforts: { high: 'high' } } },
  })
  assert.equal('models' in patch, false)
})

test('inherited model lists take precedence over catalog overrides when configuring thinking levels', () => {
  const { reasoningPatch } = environment()
  const inherited = [{ id: 'gpt-6.1-sol', name: 'Inherited alias' }, { id: 'other', reasoningEfforts: false }]
  const detail = makeDetail({ user: null, inherited, served: [{ id: 'gpt-6.1-sol' }] })
  const patch = reasoningPatch(detail, 'gpt-6.1-sol', { medium: 'medium' })
  assert.deepEqual(plain(patch), { models: [{ ...inherited[0], reasoningEfforts: { medium: 'medium' } }, inherited[1]] })
  assert.equal('modelOverrides' in patch, false)
})

test('thinking edits retain existing per-model overrides when a list is materialized', () => {
  const { reasoningPatch } = environment()
  const detail = makeDetail({ overrides: { 'gpt-6.1-sol': { maxTokens: 50000 }, other: { name: 'Other alias' } } })
  const patch = reasoningPatch(detail, 'gpt-6.1-sol', { high: 'deep' })
  assert.deepEqual(plain(patch), {
    models: [
      { ...detail.models.user[0], maxTokens: 50000, reasoningEfforts: { high: 'deep' } },
      { ...detail.models.user[1], name: 'Other alias' },
    ],
  })
  assert.equal('modelOverrides' in patch, false, 'DSH accepts either a list or overrides in one save')
  assert.throws(() => reasoningPatch(makeDetail({ overrides: { hidden: { name: 'Unlisted override' } } }), 'gpt-6.1-sol', { high: 'high' }), /cannot be configured/, 'a capability edit must not silently discard an unlisted override')
})

test('thinking edits refuse read-only, unsupported and missing model targets', () => {
  const { reasoningPatch } = environment()
  const cases = [
    { ...makeDetail(), writable: false },
    { ...makeDetail(), family: 'deepseek' },
    makeDetail({ reasoningLevels: [] }),
    makeDetail({ user: [{ id: 'other' }] }),
    makeDetail({ user: [], installed: [{ id: 'gpt-6.1-sol' }] }),
    { ...makeDetail(), fields: [] },
  ]
  for (const detail of cases) assert.throws(() => reasoningPatch(detail, 'gpt-6.1-sol', { high: 'high' }), /cannot be configured/)
})

test('a failed capability read exposes Retry and performs no configuration write before it succeeds', async () => {
  let reads = 0
  let saves = 0
  const view = component({
    providerDetail: async () => {
      reads += 1
      if (reads === 1) throw new Error('Provider temporarily unavailable')
      return makeDetail()
    },
    saveProvider: async () => { saves += 1 },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    assert.match(text(nodes(view.tree, node => node.props.role === 'alert')[0]), /Provider temporarily unavailable/)
    assert.equal(view.button('Save'), undefined)
    assert.equal(saves, 0)
    view.button('Retry').props.onClick()
    await view.settle()
    assert.equal(reads, 2)
    assert.ok(view.button('Save'))
    assert.equal(saves, 0, 'loading choices must not silently configure the provider')
  } finally { view.env.unmount() }
})

test('inline thinking setup saves its revision and wire values, reports failures, then retries successfully', async () => {
  const saves = []
  let saved = 0
  const detail = makeDetail()
  const view = component({
    providerDetail: async provider => { assert.equal(provider, 'custom-gpt'); return detail },
    saveProvider: async body => {
      saves.push(plain(body))
      if (saves.length === 1) throw new Error('Temporary save failure')
    },
  }, { onSaved: async () => { saved += 1 } })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    assert.equal(view.button('Low').props['aria-pressed'], true)
    assert.equal(view.button('High').props['aria-pressed'], true)
    view.button('Medium').props.onClick()
    view.render()
    view.button('Save').props.onClick()
    await view.settle()
    assert.equal(saved, 0, 'a failed save must not refresh the capabilities as if it succeeded')
    assert.match(text(nodes(view.tree, node => node.props.role === 'alert')[0]), /Temporary save failure/)
    assert.equal(view.button('Save').props.disabled, false)
    assert.equal(view.button('Medium').props['aria-pressed'], true)
    assert.equal(saves[0].provider, 'custom-gpt')
    assert.equal(saves[0].revision, 17)
    assert.deepEqual(saves[0].patch.models, [{ ...detail.models.user[0], reasoningEfforts: { low: 'fast', medium: 'medium', high: 'deep' } }, detail.models.user[1]])
    view.button('Save').props.onClick()
    await view.settle()
    assert.equal(saves.length, 2)
    assert.equal(saved, 1)
    assert.ok(view.button('Configure thinking levels…'), 'the successful form should close after refreshing capabilities')
  } finally { view.env.unmount() }
})

test('disabled setup performs no reads or writes, and a read-only provider cannot expose a save action', async () => {
  let reads = 0
  let saves = 0
  const actions = {
    providerDetail: async () => { reads += 1; return { ...makeDetail(), writable: false } },
    saveProvider: async () => { saves += 1 },
  }
  const disabled = component(actions, { disabled: true })
  try {
    assert.equal(disabled.button('Configure thinking levels…').props.disabled, true)
    disabled.button('Configure thinking levels…').props.onClick()
    await disabled.settle()
    assert.equal(reads, 0)
    assert.equal(saves, 0)
  } finally { disabled.env.unmount() }
  const readOnly = component(actions)
  try {
    readOnly.button('Configure thinking levels…').props.onClick()
    await readOnly.settle()
    assert.equal(reads, 1)
    assert.equal(readOnly.button('Save'), undefined)
    assert.equal(saves, 0)
    assert.ok(nodes(readOnly.tree, node => node.props.role === 'alert').length)
  } finally { readOnly.env.unmount() }
})

test('thinking setup displays Ultra and unknown levels only when the provider schema supplies them', async () => {
  const detail = makeDetail({ reasoningLevels: ['off', 'low', 'high', 'max', 'ultra', 'future-deep'] })
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(text), ['Off', 'Low', 'High', 'Max', 'Ultra', 'future-deep'])
    assert.ok(view.button('Ultra'))
    assert.ok(view.button('future-deep'))
    view.button('Ultra').props.onClick()
    view.render()
    view.button('future-deep').props.onClick()
    view.render()
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models[0].reasoningEfforts, { low: 'fast', high: 'deep', ultra: 'ultra', 'future-deep': 'future-deep' })
  } finally { view.env.unmount() }
})

test('saving schema-supplied future levels keeps their keys and wire values alongside a canonical Max to Ultra mapping', async () => {
  const mapping = { low: 'fast', max: 'ultra', ultra: 'ultra-v2', 'future-deep': 'wire-v3' }
  const detail = makeDetail({
    reasoningLevels: ['low', 'max', 'ultra', 'future-deep'],
    user: [{ id: 'gpt-6.1-sol', name: 'My model', reasoningEfforts: mapping }, { id: 'other', reasoningEfforts: false }],
  })
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    view.button('Save').props.onClick()
    await view.settle()
    assert.equal(saves.length, 1)
    assert.deepEqual(saves[0].patch.models[0].reasoningEfforts, mapping)
    assert.deepEqual(detail.models.user[0].reasoningEfforts, mapping, 'the provider snapshot must stay unchanged')
    assert.equal(saves[0].patch.models[1].reasoningEfforts, false)
  } finally { view.env.unmount() }
})

test('the default thinking schema does not gain an Ultra level or mapping', async () => {
  const detail = makeDetail()
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(text), ['Off', 'Low', 'Medium', 'High', 'Extra high'])
    assert.equal(view.button('Ultra'), undefined)
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models[0].reasoningEfforts, { low: 'fast', high: 'deep' })
    assert.equal(Object.hasOwn(saves[0].patch.models[0].reasoningEfforts, 'ultra'), false)
  } finally { view.env.unmount() }
})

test('thinking setup labels an existing canonical Max to Ultra mapping as Ultra without changing its saved key', async () => {
  const mapping = { low: 'fast', max: 'ultra' }
  const detail = makeDetail({
    reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    user: [{ id: 'gpt-6.1-sol', reasoningEfforts: mapping }],
  })
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(text), ['Low', 'Medium', 'High', 'Extra high', 'Ultra'])
    assert.equal(view.button('Ultra').props['aria-pressed'], true)
    assert.equal(view.button('Max'), undefined)
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models[0].reasoningEfforts, mapping)
    assert.equal(Object.hasOwn(saves[0].patch.models[0].reasoningEfforts, 'ultra'), false)
  } finally { view.env.unmount() }
})

test('an explicit model override replaces the base thinking map without merging its levels on save', async () => {
  const mapping = { max: 'ultra' }
  const detail = makeDetail({
    reasoningLevels: ['low', 'high', 'max'],
    overrides: { 'gpt-6.1-sol': { maxTokens: 42000, reasoningEfforts: mapping } },
  })
  const before = structuredClone(detail)
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(node => [text(node), node.props['aria-pressed']]), [
      ['Low', false], ['High', false], ['Ultra', true],
    ])
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models, [
      { ...detail.models.user[0], maxTokens: 42000, reasoningEfforts: mapping },
      detail.models.user[1],
    ])
    assert.deepEqual(detail, before)
  } finally { view.env.unmount() }
})

test('an unrelated model override retains the inherited thinking map and wire values on save', async () => {
  const mapping = { max: 'ultra' }
  const inherited = [{ id: 'gpt-6.1-sol', name: 'Inherited model', reasoningEfforts: mapping }, { id: 'other', reasoningEfforts: false }]
  const detail = makeDetail({
    user: null, inherited, reasoningLevels: ['low', 'high', 'max'],
    overrides: { 'gpt-6.1-sol': { maxTokens: 42000 } },
  })
  const before = structuredClone(detail)
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(node => [text(node), node.props['aria-pressed']]), [
      ['Low', false], ['High', false], ['Ultra', true],
    ])
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models, [
      { ...inherited[0], maxTokens: 42000, reasoningEfforts: mapping },
      inherited[1],
    ])
    assert.equal('modelOverrides' in saves[0].patch, false)
    assert.deepEqual(detail, before)
  } finally { view.env.unmount() }
})

test('schema level names matching Object prototype properties keep their own labels, selection and wire values', async () => {
  const detail = makeDetail({
    reasoningLevels: ['low', 'constructor', 'toString'],
    user: [{ id: 'gpt-6.1-sol', reasoningEfforts: { low: 'fast' } }],
  })
  const saves = []
  const view = component({
    providerDetail: async () => detail,
    saveProvider: async body => { saves.push(plain(body)) },
  })
  try {
    view.button('Configure thinking levels…').props.onClick()
    await view.settle()
    const group = nodes(view.tree, node => node.props.className === 'bt-reasoning-levels')[0]
    assert.deepEqual(nodes(group, node => node.type === 'button').map(node => [text(node), node.props['aria-pressed']]), [
      ['Low', true], ['constructor', false], ['toString', false],
    ])
    view.button('constructor').props.onClick()
    view.render()
    view.button('toString').props.onClick()
    view.render()
    view.button('Save').props.onClick()
    await view.settle()
    assert.deepEqual(saves[0].patch.models[0].reasoningEfforts, { low: 'fast', constructor: 'constructor', toString: 'toString' })
  } finally { view.env.unmount() }
})
