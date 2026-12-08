import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const source = await loadClientBundle("export { MoMoAccountPage, MoMoAccountControls, CloudRouteRepairs, formatCloudQuota } from './src/client/momo-account-page.js'; export { ACCOUNT_COPY } from './src/client/locales/account-copy.js'")
const find = (node, predicate) => Array.isArray(node) ? node.flatMap(item => find(item, predicate)) : node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...find(node.children, predicate)] : []
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' ? node.type === 'style' ? '' : textOf(node.children) : node == null ? '' : String(node)
const settle = () => new Promise(resolve => setImmediate(resolve))
function bench(t) {
  const harness = makeStatefulReact(), timers = new Map(), module = { exports: {} }
  runInNewContext(source, { module, exports: module.exports, Intl, URL, window: {}, document: { body: {} }, fetch: () => Promise.reject(new Error('Unexpected network')), require: name => { if (name === 'react-dom') return { createPortal: node => node }; assert.equal(name, 'react'); return harness.React }, setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id }, clearTimeout: id => timers.delete(id) })
  t.after(() => harness.unmount())
  const Section = ({ title, action, children }) => harness.React.createElement('section', null, harness.React.createElement('h3', null, title), action, children)
  const Row = ({ label, children }) => harness.React.createElement('div', null, label, children)
  const render = props => harness.render(harness.React.createElement(module.exports.MoMoAccountPage, { Section, Row, ...props }))
  const repairRequest = async name => {
    assert.equal(name, 'momo-account-route-repairs')
    return { revision: 1, candidates: [], backups: [] }
  }
  const controls = props => harness.render(harness.React.createElement(module.exports.MoMoAccountControls, { Section, Row, request: repairRequest, ...props }))
  return { ...module.exports, harness, render, controls, timers }
}
const connected = { state: 'connected', configured: true, issuer: 'https://models.example.test', account: { id: 1, username: 'user-example', quota: 500000, usedQuota: 100000 }, billing: { preference: 'wallet_only', quotaPerUnit: 500000, currency: 'USD' } }
const button = (tree, label) => find(tree, node => node.type === 'button' && textOf(node) === label).at(-1)
async function openModels(b, props, render = b.render) {
  render(props)
  await settle()
  const tree = render(props)
  const manage = button(tree, 'Manage displayed models')
  assert.ok(manage, 'model management is available from the cloud model summary')
  manage.props.onClick()
  return render(props)
}

test('account controls show setup, browser sign-in, cancellation and retained-account sign-out', t => {
  const b = bench(t), calls = []
  const operate = (...args) => calls.push(args)
  let tree = b.controls({ status: { state: 'unconfigured' }, issuer: '', setIssuer() {}, operate })
  assert.equal(find(tree, node => node.type === 'form').length, 1)
  assert.match(textOf(tree), /HTTPS|restarts MoMo/)
  tree = b.controls({ status: { state: 'signed-out' }, operate })
  for (const [label, intent] of [['Sign in to MoMo', 'login'], ['Register', 'register']]) {
    find(tree, node => node.type === 'button' && textOf(node) === label)[0].props.onClick()
    assert.equal(calls.at(-1)[1].intent, intent)
  }
  tree = b.controls({ status: { state: 'authorizing' }, busy: 'sign-in', operate })
  assert.equal(find(tree, node => node.type === 'button' && textOf(node) === 'Cancel')[0].props.disabled, false)
  for (const state of ['expired', 'unavailable']) {
    tree = b.controls({ status: { ...connected, state }, operate })
    assert.ok(find(tree, node => node.type === 'button' && textOf(node) === 'Sign out').length)
  }
})

test('connected account displays authoritative balance and bills with website actions', async t => {
  const b = bench(t), calls = []
  const props = { status: connected, models: [{ id: 'cloud-model', api: 'openai-completions' }], usage: { items: [{ id: '1', timestamp: 1234567890, model: 'cloud-model', inputTokens: 10, outputTokens: 3, quota: 5000, requestId: 'req-example' }], total: 21 }, operate: (...args) => calls.push(args), changePage: value => calls.push(value) }
  const tree = b.controls(props)
  assert.match(textOf(tree), /user-example/); assert.match(textOf(tree), /req-example/); assert.match(textOf(tree), /\$1/)
  assert.match(textOf(tree), /Signed in/)
  assert.match(textOf(tree), /Cloud model calls are charged/)
  find(tree, node => node.type === 'button' && textOf(node) === 'Top up on website')[0].props.onClick(); assert.equal(calls.at(-1)[1].page, 'topup')
  button(tree, 'View bills').props.onClick(); assert.equal(calls.at(-1)[1].page, 'billing')
  button(tree, 'Manage devices').props.onClick(); assert.equal(calls.at(-1)[1].page, 'security')
  find(tree, node => node.type === 'button' && textOf(node) === 'Next')[0].props.onClick(); assert.equal(calls.at(-1), 2)
  assert.equal(find(tree, node => node.type === 'input' && node.props.type === 'checkbox').length, 0)
  assert.equal(find(await openModels(b, props, b.controls), node => node.type === 'input' && node.props.type === 'checkbox').length, 1)
  assert.match(b.formatCloudQuota(12, {}), /12 quota units/)
  assert.match(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'CNY', exchangeRate: 7.3 }), /7\.3/)
  assert.equal(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'CUSTOM', exchangeRate: 2, currencySymbol: '★' }), '★2')
  assert.match(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'TOKENS', exchangeRate: 7 }), /500,000 quota units/)
  assert.match(b.formatCloudQuota(100, { quotaPerUnit: 500000, currency: 'CNY' }), /100 quota units/)
})

test('an empty desktop catalog has the same status in account settings and the model list', async t => {
  const b = bench(t)
  const props = { status: { ...connected, account: { ...connected.account, group: 'default' } }, models: [], imageModels: [], usage: null }
  b.controls(props)
  await settle()
  for (const modelsOnly of [false, true]) {
    const tree = b.controls({ ...props, modelsOnly })
    assert.match(textOf(tree), /No cloud models are currently available on the desktop/)
    assert.doesNotMatch(textOf(tree), /Account group|default|synchronization failed/)
  }
  const failed = b.controls({ ...props, modelsOnly: true, catalogError: 'Could not refresh the catalog.' })
  assert.match(textOf(failed), /Could not refresh the catalog/)
  assert.doesNotMatch(textOf(failed), /No cloud models/)
})

test('signing out requires confirming the account-space restart', t => {
  const b = bench(t), calls = []
  const props = { status: connected, models: [], usage: null, operate: (...args) => calls.push(args) }
  let tree = b.controls(props)
  button(tree, 'Sign out').props.onClick()
  tree = b.controls(props)
  const dialog = find(tree, node => node.props?.role === 'dialog')[0]
  assert.ok(dialog, 'the canonical dialog protects the account-space transition')
  assert.match(textOf(dialog), /Sign out and restart MoMo\?/)
  assert.match(textOf(dialog), /local space/)
  assert.equal(calls.length, 0)
  button(dialog, 'Cancel').props.onClick()
  tree = b.controls(props)
  assert.equal(calls.length, 0, 'cancelling does not sign out')
  button(tree, 'Sign out').props.onClick()
  tree = b.controls(props)
  button(tree, 'Sign out and restart').props.onClick()
  assert.deepEqual(calls.map(call => call[0]), ['sign-out'])
})

test('the account model list offers one checkbox per model and saves a chosen subset', async t => {
  const b = bench(t), writes = []
  let refreshes = 0
  let fail = true
  const models = [{ id: 'claude', api: 'anthropic-messages', name: 'Claude' }, { id: 'gpt', api: 'openai-responses', name: 'GPT' }, { id: 'claude', api: 'openai-completions' }]
  let modelIds = null
  const props = { actions: { refreshModels: () => { refreshes++ } }, request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (endpoint === 'momo-account-status') return connected
    if (endpoint === 'momo-account-model-selection') return { models, modelIds }
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    if (endpoint === 'momo-account-model-selection-set') {
      writes.push(body.modelIds === null ? null : Array.from(body.modelIds))
      if (fail) throw new Error('Mock save could not complete')
      modelIds = body.modelIds
      return { models, modelIds }
    }
    throw new Error(endpoint)
  } }
  const inputs = tree => find(tree, node => node.type === 'input' && node.props.type === 'checkbox')
  const button = (tree, label) => find(tree, node => node.type === 'button' && textOf(node) === label)[0]
  b.render(props); await settle(); await settle()
  let tree = await openModels(b, props)
  assert.deepEqual(inputs(tree).map(node => node.props.checked), [true, true])

  inputs(tree)[1].props.onChange({ target: { checked: false } })
  tree = b.render(props)
  assert.deepEqual(inputs(tree).map(node => node.props.checked), [true, false])
  await button(tree, 'Save model selection').props.onClick(); await settle()
  tree = b.render(props)
  assert.match(textOf(tree), /Could not save model selection/)
  assert.deepEqual(inputs(tree).map(node => node.props.checked), [true, false])
  assert.equal(refreshes, 0)

  fail = false
  await button(tree, 'Save model selection').props.onClick(); await settle()
  tree = b.render(props)
  assert.doesNotMatch(textOf(tree), /Could not save model selection/)
  assert.deepEqual(inputs(tree).map(node => node.props.checked), [true, false])
  assert.equal(refreshes, 1)
  button(tree, 'Clear selection').props.onClick()
  tree = b.render(props)
  assert.deepEqual(inputs(tree).map(node => node.props.checked), [false, false])
  assert.match(textOf(tree), /0 of 2 selected/)
  await button(tree, 'Show all models').props.onClick(); await settle()
  assert.deepEqual(inputs(b.render(props)).map(node => node.props.checked), [true, true])
  assert.deepEqual(writes, [['claude'], ['claude'], null])
  assert.equal(refreshes, 2)
})

test('expanding a cloud text model keeps its limits read-only and saves local preferences', async t => {
  const b = bench(t), writes = []
  const model = { id: 'momo-model-abc', model: 'gpt-sol', name: 'Cloud GPT', group: 'team-a', api: 'openai-responses', contextWindow: 32000, maxTokens: 4000, input: ['text', 'image'], reasoningEfforts: { high: 'high', max: 'ultra' } }
  let saved
  const props = { request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (endpoint === 'momo-account-status') return connected
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    if (endpoint === 'momo-account-model-preferences-set') {
      writes.push(JSON.parse(JSON.stringify(body)))
      saved = body.preferences
    } else assert.equal(endpoint, 'momo-account-model-selection')
    return { models: [{ ...model, ...(saved ? { preferences: saved } : {}) }], modelIds: null, revision: 4, preferenceScope: 'test-account-scope' }
  } }
  const byButton = (tree, label) => find(tree, node => node.type === 'button' && (node.props['aria-label'] === label || textOf(node) === label))[0]
  const input = (tree, label) => find(tree, node => node.type === 'input' && node.props['aria-label'] === label)[0]
  const modelRow = tree => find(tree, node => node.type === 'button' && typeof node.props['aria-expanded'] === 'boolean' && textOf(node).includes('gpt-sol'))[0]
  b.render(props); await settle(); await settle()
  let tree = await openModels(b, props)
  const row = modelRow(tree)
  assert.match(textOf(row), /Cloud GPT.*TextImages/)
  row.props.onClick()
  tree = b.render(props)
  assert.match(textOf(tree), /Cloud details.*gpt-sol.*team-a.*OpenAI Responses.*32K.*4K/)
  assert.equal(input(tree, 'Local context budget').props.max, 32000)
  input(tree, 'Display name').props.onChange({ target: { value: 'My GPT' } })
  input(tree, 'Local context budget').props.onChange({ target: { value: '10000' } })
  tree = b.render(props)
  byButton(tree, 'Allow image input').props.onClick()
  tree = b.render(props)
  const form = find(tree, node => node.type === 'form' && node.props['aria-label'] === 'Local preferences')[0]
  await form.props.onSubmit({ preventDefault() {} }); await settle()
  assert.deepEqual(writes, [{ id: model.id, api: model.api, revision: 4, preferenceScope: 'test-account-scope', preferences: { displayName: 'My GPT', contextWindow: 10000, imageInput: false } }])
  tree = b.render(props)
  assert.match(textOf(tree), /My GPT/)
  assert.match(textOf(modelRow(tree)), /Text/)
  assert.doesNotMatch(textOf(modelRow(tree)), /Images/)
  const dialog = find(tree, node => node.props?.role === 'dialog')[0]
  const cloudFacts = find(dialog, node => node.type === 'dl')[0]
  assert.match(textOf(cloudFacts), /InputTextImages/)
  await byButton(tree, 'Restore defaults').props.onClick(); await settle()
  assert.deepEqual(writes.at(-1), { id: model.id, api: model.api, revision: 4, preferenceScope: 'test-account-scope', preferences: null })
})

test('the Models provider detail validates budgets and blocks an editor opened before a catalog refresh', async t => {
  const b = bench(t), calls = []
  let preferenceScope = 'original-scope'
  const model = { id: 'scope-test', api: 'openai-responses', name: 'Cloud Test' }
  const props = { modelsOnly: true, request: async endpoint => {
    calls.push(endpoint)
    if (endpoint === 'momo-account-status' || endpoint === 'momo-account-refresh') return connected
    assert.equal(endpoint, 'momo-account-model-selection')
    return { models: [model], modelIds: null, preferenceScope }
  } }
  const button = (tree, label) => find(tree, node => node.type === 'button' && textOf(node) === label)[0]
  const field = (tree, label) => find(tree, node => node.type === 'input' && node.props['aria-label'] === label)[0]
  b.render(props); await settle(); await settle()
  let tree = b.render(props)
  assert.doesNotMatch(textOf(tree), /New API wallet|Cloud usage and bills|Wallet balance/)
  assert.deepEqual(calls, ['momo-account-status', 'momo-account-model-selection'])
  find(tree, node => node.type === 'button' && node.props['aria-expanded'] === false && textOf(node).includes('Cloud Test'))[0].props.onClick()
  tree = b.render(props)
  assert.match(textOf(tree), /Context windowNot published/)
  assert.match(textOf(tree), /InputText/)
  assert.doesNotMatch(textOf(tree), /Allow image input/)
  field(tree, 'Local context budget').props.onChange({ target: { value: '2000' } })
  field(tree, 'Local output budget').props.onChange({ target: { value: '3000' } })
  tree = b.render(props)
  assert.match(textOf(tree), /Output cannot exceed context/)
  assert.equal(button(tree, 'Save preferences').props.disabled, true)
  field(tree, 'Local output budget').props.onChange({ target: { value: '1200' } })
  tree = b.render(props)
  assert.equal(button(tree, 'Save preferences').props.disabled, false)
  preferenceScope = 'updated-scope'
  await button(tree, 'Refresh cloud models').props.onClick(); await settle()
  tree = b.render(props)
  assert.match(textOf(tree), /cloud catalog changed/)
  assert.equal(button(tree, 'Save preferences').props.disabled, true)
  assert.deepEqual(calls, ['momo-account-status', 'momo-account-model-selection', 'momo-account-refresh', 'momo-account-model-selection'])
})

test('the Models provider detail links signed-out users to the shared account settings', t => {
  const b = bench(t)
  let opened = false
  const tree = b.controls({ modelsOnly: true, status: { state: 'signed-out' }, onOpenAccount: () => { opened = true } })
  assert.match(textOf(tree), /Sign in from MoMo account settings/)
  find(tree, node => node.type === 'button' && textOf(node) === 'Manage MoMo account')[0].props.onClick()
  assert.equal(opened, true)
})

test('the model-picker settings shortcut opens model management in the shared account page', t => {
  const b = bench(t)
  const props = { status: connected, focusModels: true, models: [{ id: 'cloud-test', name: 'Cloud Test', api: 'openai-completions' }], usage: null }
  b.controls(props)
  const tree = b.controls(props)
  const dialog = find(tree, node => node.props?.role === 'dialog')[0]
  assert.ok(dialog)
  assert.match(textOf(dialog), /Manage displayed models/)
  assert.match(textOf(dialog), /Cloud Test/)
  assert.ok(button(dialog, 'Done'))
})

test('cloud image preferences show no conversation budget or image-input override', async t => {
  const b = bench(t)
  const props = { status: connected, models: [], imageModels: [{ id: 'cloud-art', name: 'Art Studio', model: 'image-generator', supportsEdits: true }], usage: null }
  let tree = await openModels(b, props, b.controls)
  const row = find(tree, node => node.type === 'button' && node.props['aria-expanded'] === false && textOf(node).includes('Art Studio'))[0]
  assert.ok(row, 'the image catalog is displayed separately')
  row.props.onClick()
  tree = b.controls(props)
  assert.match(textOf(tree), /Image editing/)
  assert.doesNotMatch(textOf(tree), /InputText/)
  assert.ok(find(tree, node => node.props?.['aria-label'] === 'Display name').length)
  assert.ok(find(tree, node => node.props?.['aria-label'] === 'Show in model pickers').length)
  assert.equal(find(tree, node => ['Local context budget', 'Local output budget', 'Allow image input', 'Default thinking level'].includes(node.props?.['aria-label'])).length, 0)
})

test('image model visibility is independent of the selected chat models', async t => {
  const b = bench(t)
  const props = {
    status: connected,
    usage: null,
    models: [{ id: 'chat-one', api: 'openai-completions' }],
    modelIds: ['chat-one'],
    imageModels: [
      { id: 'visible-image', name: 'Visible image' },
      { id: 'hidden-image', name: 'Hidden image', preferences: { visible: false } },
    ],
  }
  const imageRow = (tree, name) => find(tree, node => node.props?.className === 'bt-pv-model' && textOf(node).startsWith(name))[0]
  const hiddenMarkers = (tree, name) => find(imageRow(tree, name), node => node.props?.title === 'Hidden in model pickers')
  let tree = await openModels(b, props, b.controls)
  assert.equal(hiddenMarkers(tree, 'Visible image').length, 0)
  assert.equal(hiddenMarkers(tree, 'Hidden image').length, 1)

  tree = b.controls({ ...props, modelDraft: [] })
  assert.equal(hiddenMarkers(tree, 'Visible image').length, 0)
  assert.equal(hiddenMarkers(tree, 'Hidden image').length, 1)
  find(imageRow(tree, 'Visible image'), node => node.type === 'button' && node.props['aria-expanded'] === false)[0].props.onClick()
  tree = b.controls({ ...props, modelDraft: [] })
  assert.equal(find(imageRow(tree, 'Visible image'), node => node.props?.['aria-label'] === 'Show in model pickers')[0].props['aria-checked'], true)
})

test('the cloud checklist groups model families independently of the connection protocol', async t => {
  const b = bench(t)
  const models = [
    { id: 'claude-opus-5', api: 'openai-completions', name: 'Claude Opus' },
    { id: 'gpt-6.2-sol', api: 'openai-completions', name: 'Sol' },
    { id: 'claude-opus-5', api: 'anthropic-messages' },
    { id: 'gpt-6.2-sol', api: 'anthropic-messages' },
    { id: 'deepseek-think', api: 'openai-completions', name: 'DeepSeek Think' },
    { id: 'example-next-model', api: 'anthropic-messages', name: 'Example' },
  ]
  const tree = await openModels(b, { status: connected, models, modelIds: ['gpt-6.2-sol'], usage: null }, b.controls)
  const groups = find(tree, node => node.props?.role === 'group' && ['Claude', 'GPT', 'DeepSeek', 'Other models'].includes(node.props['aria-label']))
  assert.deepEqual(groups.map(group => [
    group.props['aria-label'],
    find(group, node => node.type === 'label').map(node => [node.props.title, node.children[0].props.checked]),
  ]), [
    ['Claude', [['claude-opus-5', false]]],
    ['GPT', [['gpt-6.2-sol', true]]],
    ['DeepSeek', [['deepseek-think', false]]],
    ['Other models', [['example-next-model', false]]],
  ])
  assert.match(textOf(tree), /1 of 4 selected/)
})

test('searching the cloud checklist does not change selections outside the results', async t => {
  const b = bench(t), writes = []
  const models = [
    { id: 'claude-opus-5', api: 'openai-completions', name: 'Opus' },
    { id: 'gpt-6.2-sol', api: 'openai-completions', name: 'Sol' },
    { id: 'example-next-model', api: 'anthropic-messages', name: 'Example' },
  ]
  let modelIds = ['claude-opus-5']
  const props = { request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (endpoint === 'momo-account-status') return connected
    if (endpoint === 'momo-account-model-selection') return { models, modelIds }
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    if (endpoint === 'momo-account-model-selection-set') {
      modelIds = body.modelIds
      writes.push(modelIds === null ? null : Array.from(modelIds))
      return { models, modelIds }
    }
    throw new Error(endpoint)
  } }
  const search = tree => find(tree, node => node.type === 'input' && node.props['aria-label'] === 'Search models')[0]
  const labels = tree => find(tree, node => node.type === 'label' && node.props.title)
  b.render(props); await settle(); await settle()
  let tree = await openModels(b, props)
  assert.ok(search(tree), 'the catalog exposes a model search')
  search(tree).props.onChange({ target: { value: 'gpt sol' } })
  tree = b.render(props)
  assert.deepEqual(labels(tree).map(node => node.props.title), ['gpt-6.2-sol'])
  search(tree).props.onChange({ target: { value: 'anthropic' } })
  tree = b.render(props)
  assert.deepEqual(labels(tree).map(node => node.props.title), ['claude-opus-5'])
  search(tree).props.onChange({ target: { value: 'openai' } })
  tree = b.render(props)
  assert.deepEqual(labels(tree).map(node => node.props.title), ['gpt-6.2-sol'])
  labels(tree)[0].children[0].props.onChange({ target: { checked: true } })
  tree = b.render(props)
  assert.match(textOf(tree), /2 of 3 selected/)
  search(tree).props.onChange({ target: { value: 'missing model' } })
  tree = b.render(props)
  assert.equal(labels(tree).length, 0)
  assert.match(textOf(tree), /No matching models/)
  await find(tree, node => node.type === 'button' && textOf(node) === 'Save model selection')[0].props.onClick()
  await settle()
  tree = b.render(props)
  search(tree).props.onChange({ target: { value: '' } })
  tree = b.render(props)
  assert.deepEqual(labels(tree).map(node => [node.props.title, node.children[0].props.checked]), [
    ['claude-opus-5', true], ['gpt-6.2-sol', true], ['example-next-model', false],
  ])
  assert.deepEqual(writes, [['claude-opus-5', 'gpt-6.2-sol']])
})

test('page loads current account models and server usage, paginates and cleans polling', async t => {
  const b = bench(t), calls = []
  const request = async (name, body) => {
    calls.push({ name, body })
    if (name === 'momo-account-status' || name === 'momo-account-refresh') return connected
    if (name === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (name === 'momo-account-model-selection') return { models: [{ id: 'cloud-model', api: 'openai-completions' }], modelIds: null }
    if (name === 'momo-account-usage') return { items: [{ id: String(body.page), model: `page-${body.page}`, requestId: `req-${body.page}`, quota: 5000 }], total: 21 }
    throw new Error(name)
  }
  const props = { request }
  b.render(props); await settle(); await settle()
  b.render(props); await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /Cloud models are ready/); assert.match(textOf(tree), /req-1/)
  await find(tree, node => node.type === 'button' && textOf(node) === 'Next')[0].props.onClick(); await settle()
  tree = b.render(props); assert.match(textOf(tree), /req-2/)
  assert.equal(calls.filter(item => item.name === 'momo-account-usage').at(-1).body.page, 2)
  assert.ok(b.timers.size > 0, 'account polling is scheduled while the page is mounted')
  b.harness.unmount(); assert.equal(b.timers.size, 0)
})

test('a failed initial usage request stops loading and can recover with Refresh', async t => {
  const b = bench(t), calls = []
  let usageAttempts = 0
  let finishRetry
  const request = async (name, body) => {
    calls.push({ name, body })
    if (name === 'momo-account-status' || name === 'momo-account-refresh') return connected
    if (name === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (name === 'momo-account-model-selection') return { models: [{ id: 'cloud-model', api: 'openai-completions' }], modelIds: null }
    if (name === 'momo-account-usage') {
      if (++usageAttempts === 1) throw new Error('Temporary connection failure')
      return new Promise(resolve => { finishRetry = resolve })
    }
    throw new Error(name)
  }
  const props = { request }
  const usageSection = tree => find(tree, node => node.type === 'details' && textOf(node).startsWith('Cloud usage and bills'))[0]
  b.render(props); await settle(); await settle()
  let tree = b.render(props)
  let section = usageSection(tree)
  assert.match(textOf(section), /Could not load cloud usage\. Retry\./)
  assert.equal(find(section, node => node.props?.role === 'status' && textOf(node) === 'Loading…').length, 0, 'a settled failure must not remain in the loading state')
  assert.doesNotMatch(textOf(section), /No cloud usage yet\./, 'a failure must not be presented as an empty ledger')
  const refreshing = find(tree, node => node.type === 'button' && textOf(node) === 'Refresh')[0].props.onClick()
  await settle()
  section = usageSection(b.render(props))
  assert.equal(find(section, node => node.props?.role === 'alert').length, 0, 'retrying clears the previous failure')
  assert.equal(find(section, node => node.props?.role === 'status' && textOf(node) === 'Loading…').length, 1)
  finishRetry({ items: [], total: 0 })
  await refreshing; await settle()
  tree = b.render(props); section = usageSection(tree)
  assert.match(textOf(section), /No cloud usage yet\./)
  assert.equal(find(section, node => node.props?.role === 'alert').length, 0)
  assert.deepEqual(calls.filter(item => item.name === 'momo-account-usage').map(item => ({ ...item.body })), [{ page: 1, pageSize: 20 }, { page: 1, pageSize: 20 }])
})

test('retrying an unreadable account status reads status again and recovers the sign-in controls', async t => {
  const b = bench(t), calls = []
  let offline = true
  const props = { request: async name => {
    calls.push(name)
    assert.equal(name, 'momo-account-status')
    if (offline) throw new Error('Temporary status failure')
    return { state: 'signed-out', configured: true }
  } }
  b.render(props); await settle(); await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /Could not read the MoMo account/)
  assert.doesNotMatch(textOf(tree), /Checking MoMo account/)
  offline = false
  await find(tree, node => node.type === 'button' && textOf(node) === 'Retry')[0].props.onClick()
  await settle()
  tree = b.render(props)
  assert.equal(find(tree, node => node.props?.role === 'alert').length, 0)
  assert.ok(find(tree, node => node.type === 'button' && textOf(node) === 'Sign in to MoMo').length)
  assert.deepEqual(calls, ['momo-account-status', 'momo-account-status'])
})

test('failed registration leaves the form usable even if reading account status also fails', async t => {
  const b = bench(t), starts = []
  let offline = false
  const props = { request: async (name, body) => {
    if (name === 'momo-account-status') {
      if (offline) throw new Error('Could not read status')
      return { state: 'signed-out', configured: true }
    }
    if (name === 'momo-account-sign-in') {
      starts.push(body.intent)
      if (starts.length > 1) return connected
      offline = true
      throw Object.assign(new Error('Could not reach the MoMo website. Check your network or proxy and try again.'), { code: 'bot/refused', details: { momoAccountCode: 'network-error' } })
    }
    if (name === 'momo-account-model-selection') return { models: [], modelIds: null }
    if (name === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [] }
    if (name === 'momo-account-usage') return { items: [], total: 0 }
    throw new Error(name)
  } }
  b.render(props); await settle(); await settle()
  const register = tree => find(tree, node => node.type === 'button' && textOf(node) === 'Register')[0]
  await register(b.render(props)).props.onClick()
  await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /Check your network or proxy/)
  assert.doesNotMatch(textOf(tree), /Complete sign-in and desktop authorization in your browser/)
  const retry = register(tree)
  assert.ok(retry && !retry.props.disabled)
  offline = false
  await retry.props.onClick(); await settle()
  tree = b.render(props)
  assert.equal(find(tree, node => node.props?.role === 'alert').length, 0)
  assert.match(textOf(tree), /user-example/)
  assert.deepEqual(starts, ['register', 'register'])
})

test('cancelling in the browser restores login with a neutral status', async t => {
  const b = bench(t)
  const props = { request: async name => {
    if (name === 'momo-account-status') return { state: 'signed-out', configured: true }
    if (name === 'momo-account-sign-in') {
      throw Object.assign(new Error('MoMo sign-in was cancelled.'), { code: 'bot/refused', details: { momoAccountCode: 'cancelled' } })
    }
    throw new Error(name)
  } }
  const signIn = tree => find(tree, node => node.type === 'button' && textOf(node) === 'Sign in to MoMo')[0]
  b.render(props); await settle()
  await signIn(b.render(props)).props.onClick(); await settle()
  const tree = b.render(props)
  assert.ok(find(tree, node => node.props?.role === 'status' && textOf(node) === 'MoMo sign-in was cancelled.').length)
  assert.equal(find(tree, node => node.props?.role === 'alert').length, 0)
  assert.equal(signIn(tree).props.disabled, false)
})

test('all supported translation packs cover account-specific copy', t => {
  const b = bench(t)
  for (const locale of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    for (const label of ['MoMo account', 'Cloud usage and bills', 'MoMo Cloud', 'Custom API', 'Choose cloud models', 'No cloud models are selected.', 'No cloud models are currently available on the desktop.', 'Reconnect MoMo Cloud', 'Restore previous connection', 'Save a backup of each of these {count} old connections, clear them, and synchronize models from the current account.']) {
      assert.equal(typeof b.ACCOUNT_COPY[locale][label], 'string')
    }
    assert.equal(Object.keys(b.ACCOUNT_COPY[locale]).length, Object.keys(b.ACCOUNT_COPY.zh).length)
  }
})

test('repairing a detached cloud route exposes one action and keeps rollback in collapsed connection details', async t => {
  const b = bench(t), calls = [], id = 'momo-cloud-anthropic'
  let repaired = false, restored = false
  const props = { request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision: repaired ? 2 : 1, candidates: repaired || restored ? [] : [{ id, endpoint: 'http://127.0.0.1:34566' }], backups: repaired && !restored ? [{ id }] : [] }
    calls.push({ endpoint, body })
    if (endpoint === 'momo-account-repair-route') { repaired = true; return connected }
    if (endpoint === 'momo-account-restore-route') { restored = true; return connected }
    throw new Error(endpoint)
  } }
  const render = () => b.harness.render(b.harness.React.createElement(b.CloudRouteRepairs, { ...props, models: repaired && !restored ? [{ id: 'claude', api: 'anthropic-messages' }] : [] }))
  render(); await settle()
  let tree = render()
  assert.match(textOf(tree), /Cloud model connection needs repair/)
  assert.doesNotMatch(textOf(tree), /No cloud models are currently available on the desktop/)
  const details = find(tree, node => node.type === 'details' && textOf(node).includes(id))[0]
  assert.ok(details, 'technical connection identifiers live in a details disclosure')
  assert.ok(!details.props.open, 'connection details start collapsed')
  button(tree, 'Repair connection').props.onClick(); tree = render()
  assert.equal(find(tree, node => node.props?.role === 'dialog').length, 0, 'repair confirmation stays beside the affected cloud connection')
  assert.match(textOf(tree), /backup|save|backed up/i)
  assert.equal(calls.length, 0)
  await button(tree, 'Start repair').props.onClick(); await settle()
  tree = render()
  assert.equal(calls[0].endpoint, 'momo-account-repair-route')
  assert.equal(calls[0].body.provider, id); assert.equal(calls[0].body.revision, 1)
  assert.match(textOf(tree), /Cloud models are ready/)
  const repairedDetails = find(tree, node => node.type === 'details' && textOf(node).includes('Undo last repair'))[0]
  assert.ok(repairedDetails, 'rollback remains available in connection details')
  assert.ok(!repairedDetails.props.open)
  button(tree, 'Undo last repair').props.onClick(); tree = render()
  const dialog = find(tree, node => node.props?.role === 'dialog')[0]
  assert.ok(dialog)
  assert.match(textOf(dialog), /another repair|repair.*again|reconnect/i)
  await button(dialog, 'Undo repair').props.onClick(); await settle()
  render()
  assert.equal(calls[1].endpoint, 'momo-account-restore-route')
  assert.equal(calls[1].body.revision, 2)
})

test('one repair confirmation submits all inspected legacy connections together', async t => {
  const b = bench(t), calls = [], ids = ['momo-cloud-openai', 'momo-cloud-anthropic']
  let repaired = false, refreshed = 0
  const props = { models: [], onChanged: () => { refreshed++ }, request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision: repaired ? 8 : 7, candidates: repaired ? [] : ids.map(id => ({ id })), backups: repaired ? ids.map(id => ({ id })) : [] }
    assert.equal(endpoint, 'momo-account-repair-route')
    calls.push({ ...body, providers: body.providers && Array.from(body.providers) })
    repaired = true
    return connected
  } }
  const render = () => b.harness.render(b.harness.React.createElement(b.CloudRouteRepairs, props))
  render(); await settle()
  button(render(), 'Repair connection').props.onClick()
  const confirmation = render()
  assert.match(textOf(confirmation), /each of these 2 old connections/)
  assert.equal(calls.length, 0)
  await button(confirmation, 'Start repair').props.onClick(); await settle()
  assert.deepEqual(calls, [{ providers: ids, revision: 7 }])
  assert.equal(refreshed, 1)
  assert.equal(find(render(), node => node.type === 'button' && textOf(node) === 'Undo last repair').length, 2)
})

test('refreshing inspection does not widen a pending repair confirmation', async t => {
  const b = bench(t), writes = [], ids = ['momo-cloud-openai', 'momo-cloud-anthropic']
  let revision = 7, refreshed = 0
  const props = { models: [], refreshKey: 1, onChanged: () => { refreshed++ }, request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision, candidates: [...ids, ...(revision === 8 ? ['momo-cloud-responses'] : [])].map(id => ({ id })), backups: [] }
    assert.equal(endpoint, 'momo-account-repair-route')
    writes.push({ ...body, providers: body.providers && Array.from(body.providers) })
    throw new Error('The saved connection changed. Refresh MoMo account settings before reconnecting.')
  } }
  const render = () => b.harness.render(b.harness.React.createElement(b.CloudRouteRepairs, props))
  render(); await settle()
  button(render(), 'Repair connection').props.onClick(); render()
  revision = 8
  props.refreshKey = 2
  render(); await settle()
  const confirmation = render()
  assert.match(textOf(confirmation), /each of these 2 old connections/)
  await button(confirmation, 'Start repair').props.onClick(); await settle()
  assert.deepEqual(writes, [{ providers: ids, revision: 7 }])
  assert.equal(refreshed, 0)
  assert.match(textOf(render()), /saved connection changed/)
})

test('a failed connection repair can retry with the latest inspected revision', async t => {
  const b = bench(t), writes = [], id = 'momo-cloud-anthropic'
  let revision = 1, repaired = false, refreshes = 0
  const props = { models: [], onChanged: () => { refreshes++ }, request: async (endpoint, body) => {
    if (endpoint === 'momo-account-route-repairs') return { revision, candidates: repaired ? [] : [{ id, endpoint: 'http://127.0.0.1:34566' }], backups: [] }
    assert.equal(endpoint, 'momo-account-repair-route')
    writes.push({ ...body })
    if (writes.length === 1) {
      revision = 2
      throw new Error('The connection changed. Inspect it and try again.')
    }
    repaired = true
    return connected
  } }
  const render = () => b.harness.render(b.harness.React.createElement(b.CloudRouteRepairs, props))
  render(); await settle()
  button(render(), 'Repair connection').props.onClick()
  await button(render(), 'Start repair').props.onClick(); await settle()
  let tree = render()
  assert.ok(find(tree, node => node.props?.role === 'alert' && textOf(node).includes('connection changed')).length)
  assert.equal(refreshes, 0, 'a failed mutation does not report a successful model refresh')
  assert.ok(button(tree, 'Repair connection'), 'the repair action remains available after failure')
  button(tree, 'Repair connection').props.onClick()
  await button(render(), 'Start repair').props.onClick(); await settle()
  tree = render()
  assert.deepEqual(writes.map(write => write.revision), [1, 2])
  assert.equal(refreshes, 1)
  assert.equal(find(tree, node => node.props?.role === 'alert').length, 0)
})

test('repairing from the account page refreshes the real catalog before exposing model management', async t => {
  const b = bench(t), calls = [], id = 'momo-cloud-anthropic'
  let repaired = false, refreshedMenus = 0
  const props = { actions: { refreshModels: () => { refreshedMenus++ } }, request: async (endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'momo-account-status') return connected
    if (endpoint === 'momo-account-route-repairs') return { revision: repaired ? 2 : 1, candidates: repaired ? [] : [{ id }], backups: repaired ? [{ id }] : [] }
    if (endpoint === 'momo-account-model-selection') return { models: repaired ? [{ id: 'claude-test', api: 'anthropic-messages', name: 'Cloud Test' }] : [], modelIds: null }
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    assert.equal(endpoint, 'momo-account-repair-route')
    repaired = true
    return connected
  } }
  b.render(props); await settle(); await settle()
  b.render(props); await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /Signed in/)
  assert.match(textOf(tree), /Cloud model connection needs repair/)
  assert.doesNotMatch(textOf(tree), /No cloud models.*available/)
  button(tree, 'Repair connection').props.onClick()
  await button(b.render(props), 'Start repair').props.onClick(); await settle()
  tree = b.render(props)
  assert.match(textOf(tree), /Cloud models are ready/)
  assert.equal(refreshedMenus, 1)
  const writes = calls.filter(call => call.endpoint === 'momo-account-repair-route')
  assert.equal(writes.length, 1)
  assert.deepEqual({ ...writes[0].body }, { provider: id, revision: 1 })
  const models = await openModels(b, props)
  assert.match(textOf(find(models, node => node.props?.role === 'dialog')[0]), /Cloud Test/)
})

test('restoring a connection releases account controls when the account expires', async t => {
  const b = bench(t), calls = [], id = 'momo-cloud-anthropic'
  let restored = false
  const props = { request: (endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'momo-account-status') {
      if (!restored) return connected
      const result = Promise.resolve({ ...connected, state: 'expired' })
      // Commit the changed account before the awaiting repair resumes, as React can.
      void result.then(() => queueMicrotask(() => b.render(props)))
      return result
    }
    if (endpoint === 'momo-account-route-repairs') return { revision: 1, candidates: [], backups: [{ id }] }
    if (endpoint === 'momo-account-model-selection') return { models: [{ id: 'cloud-test', api: 'openai-completions' }], modelIds: null }
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    assert.equal(endpoint, 'momo-account-restore-route')
    restored = true
    return connected
  } }
  b.render(props); await settle(); await settle()
  b.render(props); await settle()
  button(b.render(props), 'Undo last repair').props.onClick()
  await button(b.render(props), 'Undo repair').props.onClick(); await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /Your desktop authorization expired/)
  assert.equal(find(tree, node => node.props?.['data-cloud-route-repairs'] !== undefined).length, 0)
  for (const label of ['Refresh', 'Sign in to MoMo', 'Register', 'Sign out']) {
    assert.equal(button(tree, label).props.disabled, false, `${label} remains available after the repair panel unmounts`)
  }
  const statusReads = calls.filter(call => call.endpoint === 'momo-account-status').length
  await button(tree, 'Refresh').props.onClick(); await settle()
  assert.equal(calls.filter(call => call.endpoint === 'momo-account-status').length, statusReads + 1)
  tree = b.render(props)
  button(tree, 'Sign out').props.onClick()
  assert.ok(button(b.render(props), 'Sign out and restart'))
  assert.deepEqual(calls.filter(call => call.endpoint === 'momo-account-restore-route').map(call => ({ ...call.body })), [{ provider: id, revision: 1 }])
})

test('a failed model fetch after repair does not report a successful refresh', async t => {
  const b = bench(t), id = 'momo-cloud-anthropic'
  let repaired = false
  const props = { request: async endpoint => {
    if (endpoint === 'momo-account-status') return connected
    if (endpoint === 'momo-account-route-repairs') return { revision: repaired ? 2 : 1, candidates: repaired ? [] : [{ id }], backups: repaired ? [{ id }] : [] }
    if (endpoint === 'momo-account-model-selection') {
      if (repaired) throw new Error('The model catalog is temporarily unavailable')
      return { models: [], modelIds: null }
    }
    if (endpoint === 'momo-account-usage') return { items: [], total: 0 }
    assert.equal(endpoint, 'momo-account-repair-route')
    repaired = true
    return connected
  } }
  b.render(props); await settle(); await settle()
  b.render(props); await settle()
  button(b.render(props), 'Repair connection').props.onClick()
  await button(b.render(props), 'Start repair').props.onClick(); await settle()
  const tree = b.render(props)
  assert.match(textOf(tree), /Model synchronization failed/)
  assert.doesNotMatch(textOf(tree), /Models have been refreshed/)
  assert.equal(button(tree, 'Manage displayed models'), undefined)
  assert.equal(button(tree, 'Retry').props.disabled, false)
})
