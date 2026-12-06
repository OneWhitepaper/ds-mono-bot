import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const source = await loadClientBundle("export { MoMoAccountPage, MoMoAccountControls, formatCloudQuota } from './src/client/momo-account-page.js'; export { ACCOUNT_COPY } from './src/client/locales/account-copy.js'")
const find = (node, predicate) => Array.isArray(node) ? node.flatMap(item => find(item, predicate)) : node && typeof node === 'object' ? [...(predicate(node) ? [node] : []), ...find(node.children, predicate)] : []
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : node && typeof node === 'object' ? node.type === 'style' ? '' : textOf(node.children) : node == null ? '' : String(node)
const settle = () => new Promise(resolve => setImmediate(resolve))
function bench(t) {
  const harness = makeStatefulReact(), timers = new Map(), module = { exports: {} }
  runInNewContext(source, { module, exports: module.exports, Intl, URL, fetch: () => Promise.reject(new Error('Unexpected network')), require: name => { assert.equal(name, 'react'); return harness.React }, setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id }, clearTimeout: id => timers.delete(id) })
  t.after(() => harness.unmount())
  const Section = ({ title, children }) => harness.React.createElement('section', null, harness.React.createElement('h3', null, title), children)
  const Row = ({ label, children }) => harness.React.createElement('div', null, label, children)
  const render = props => harness.render(harness.React.createElement(module.exports.MoMoAccountPage, { Section, Row, ...props }))
  const controls = props => harness.render(harness.React.createElement(module.exports.MoMoAccountControls, { Section, Row, ...props }))
  return { ...module.exports, harness, render, controls, timers }
}
const connected = { state: 'connected', configured: true, issuer: 'https://models.example.test', account: { id: 1, username: 'user-example', quota: 500000, usedQuota: 100000 }, billing: { preference: 'wallet_only', quotaPerUnit: 500000, currency: 'USD' } }

test('account controls show setup, browser sign-in, cancellation and retained-account sign-out', t => {
  const b = bench(t), calls = []
  const operate = (...args) => calls.push(args)
  let tree = b.controls({ status: { state: 'unconfigured' }, issuer: '', setIssuer() {}, operate })
  assert.equal(find(tree, node => node.type === 'form').length, 1)
  assert.match(textOf(tree), /HTTPS|restarts MoMo/)
  tree = b.controls({ status: { state: 'signed-out' }, operate })
  for (const [label, intent] of [['Sign in', 'login'], ['Register', 'register']]) {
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

test('connected account displays authoritative balance and bills with website actions', t => {
  const b = bench(t), calls = []
  const tree = b.controls({ status: connected, models: [{ id: 'cloud-model', api: 'openai-completions' }], usage: { items: [{ id: '1', timestamp: 1234567890, model: 'cloud-model', inputTokens: 10, outputTokens: 3, quota: 5000, requestId: 'req-example' }], total: 21 }, operate: (...args) => calls.push(args), changePage: value => calls.push(value) })
  assert.match(textOf(tree), /user-example/); assert.match(textOf(tree), /req-example/); assert.match(textOf(tree), /\$1/)
  assert.match(textOf(tree), /New API wallet/); assert.match(textOf(tree), /own billing/)
  find(tree, node => node.type === 'button' && textOf(node) === 'Top up')[0].props.onClick(); assert.equal(calls.at(-1)[1].page, 'topup')
  find(tree, node => node.type === 'button' && textOf(node) === 'Next')[0].props.onClick(); assert.equal(calls.at(-1), 2)
  assert.equal(find(tree, node => node.type === 'input' && node.props.type === 'checkbox').length, 1)
  assert.match(b.formatCloudQuota(12, {}), /12 quota units/)
  assert.match(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'CNY', exchangeRate: 7.3 }), /7\.3/)
  assert.equal(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'CUSTOM', exchangeRate: 2, currencySymbol: '★' }), '★2')
  assert.match(b.formatCloudQuota(500000, { quotaPerUnit: 500000, currency: 'TOKENS', exchangeRate: 7 }), /500,000 quota units/)
  assert.match(b.formatCloudQuota(100, { quotaPerUnit: 500000, currency: 'CNY' }), /100 quota units/)
})

test('the account model list offers one checkbox per model and saves a chosen subset', async t => {
  const b = bench(t), writes = []
  let refreshes = 0
  let fail = true
  const models = [{ id: 'claude', api: 'anthropic-messages', name: 'Claude' }, { id: 'gpt', api: 'openai-responses', name: 'GPT' }, { id: 'claude', api: 'openai-completions' }]
  let modelIds = null
  const props = { actions: { refreshModels: () => { refreshes++ } }, request: async (endpoint, body) => {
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
  let tree = b.render(props)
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

test('the cloud checklist groups model families independently of the connection protocol', t => {
  const b = bench(t)
  const models = [
    { id: 'claude-opus-5', api: 'openai-completions', name: 'Claude Opus' },
    { id: 'gpt-6.2-sol', api: 'openai-completions', name: 'Sol' },
    { id: 'claude-opus-5', api: 'anthropic-messages' },
    { id: 'gpt-6.2-sol', api: 'anthropic-messages' },
    { id: 'deepseek-think', api: 'openai-completions', name: 'DeepSeek Think' },
    { id: 'example-next-model', api: 'anthropic-messages', name: 'Example' },
  ]
  const tree = b.controls({ status: connected, models, modelIds: ['gpt-6.2-sol'], usage: null })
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
  let tree = b.render(props)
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
    if (name === 'momo-account-model-selection') return { models: [{ id: 'cloud-model', api: 'openai-completions' }], modelIds: null }
    if (name === 'momo-account-usage') return { items: [{ id: String(body.page), model: `page-${body.page}`, requestId: `req-${body.page}`, quota: 5000 }], total: 21 }
    throw new Error(name)
  }
  const props = { request }
  b.render(props); await settle(); await settle()
  let tree = b.render(props)
  assert.match(textOf(tree), /cloud-model/); assert.match(textOf(tree), /req-1/)
  await find(tree, node => node.type === 'button' && textOf(node) === 'Next')[0].props.onClick(); await settle()
  tree = b.render(props); assert.match(textOf(tree), /req-2/)
  assert.equal(calls.filter(item => item.name === 'momo-account-usage').at(-1).body.page, 2)
  assert.equal(b.timers.size, 1); b.harness.unmount(); assert.equal(b.timers.size, 0)
})

test('a failed initial usage request stops loading and can recover with Refresh', async t => {
  const b = bench(t), calls = []
  let usageAttempts = 0
  let finishRetry
  const request = async (name, body) => {
    calls.push({ name, body })
    if (name === 'momo-account-status' || name === 'momo-account-refresh') return connected
    if (name === 'momo-account-model-selection') return { models: [{ id: 'cloud-model', api: 'openai-completions' }], modelIds: null }
    if (name === 'momo-account-usage') {
      if (++usageAttempts === 1) throw new Error('Temporary connection failure')
      return new Promise(resolve => { finishRetry = resolve })
    }
    throw new Error(name)
  }
  const props = { request }
  const usageSection = tree => find(tree, node => node.type === 'section' && textOf(node).startsWith('Cloud usage and bills'))[0]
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
  assert.ok(find(tree, node => node.type === 'button' && textOf(node) === 'Sign in').length)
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
  const signIn = tree => find(tree, node => node.type === 'button' && textOf(node) === 'Sign in')[0]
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
    for (const label of ['MoMo account', 'Cloud usage and bills', 'MoMo Cloud', 'Custom API', 'Choose cloud models', 'No cloud models are selected.']) {
      assert.equal(typeof b.ACCOUNT_COPY[locale][label], 'string')
    }
    assert.equal(Object.keys(b.ACCOUNT_COPY[locale]).length, Object.keys(b.ACCOUNT_COPY.zh).length)
  }
})
