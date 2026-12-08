import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/providers.js'

const CANONICAL = 'https://api.deepseek.com/anthropic'

function fixture({ endpoint, baseURL, writable = true, readOnly = false, desktop = true } = {}) {
  let revision = 0
  let user = endpoint === undefined ? {} : { baseURL: endpoint }
  const base = { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-flash', name: 'Saved Flash', input: ['text', 'image'] }], ...(baseURL && { baseURL }) }
  const writes = []
  const credentialWrites = []
  const listeners = new Map()
  const settings = {
    writable,
    describe: () => [{ ns: 'llm-deepseek', revision, user: structuredClone(user), base: structuredClone(base), value: { ...base, ...user } }],
    async mutate(ns, ops, expected) {
      assert.equal(ns, 'llm-deepseek')
      assert.equal(writable, true)
      assert.equal(expected, revision)
      for (const { op, path, value } of ops) {
        assert.deepEqual(path, ['baseURL'])
        if (op === 'set') user.baseURL = value
        else delete user.baseURL
      }
      writes.push(ops)
      revision++
    },
  }
  const rt = {
    state: { bots: {} }, readOnly: () => readOnly ? 'Read only' : undefined,
    dropCatalog() {}, catalog: async () => [],
    ctx: {
      on: (event, fn) => { listeners.set(event, fn) },
      get: name => name === 'settings' ? settings : name === 'credentials' ? {
        describe: async () => ({ configured: true, writable: true }),
        set: async (...args) => credentialWrites.push(args),
      } : undefined,
      llm: { listConfigurableProviders: () => [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [], defaultBaseURL: CANONICAL }] },
    },
  }
  install(rt, desktop)
  return { rt, settings, writes, credentialWrites, listeners }
}

test('legacy official DeepSeek endpoints migrate to Messages before models are used', async () => {
  for (const endpoint of ['https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/']) {
    const f = fixture({ endpoint })
    await f.rt.prepareProviderCatalog()
    const detail = await f.rt.providerDetail('deepseek-official')
    assert.equal(detail.baseURL.value, CANONICAL, endpoint)
    assert.deepEqual(detail.models.inherited, [{ id: 'deepseek-flash', name: 'Saved Flash', input: ['text', 'image'] }])
    assert.equal(detail.key.configured, true)
    assert.equal(f.writes.length, 1, 'the repair is idempotent')
    assert.deepEqual(f.credentialWrites, [])
  }
})

test('DeepSeek endpoint saves normalize official legacy paths and keep gateway paths', async () => {
  const f = fixture()
  for (const [endpoint, expected] of [
    ['https://api.deepseek.com', CANONICAL], ['https://api.deepseek.com/v1/', CANONICAL],
    ['https://api.deepseek.com/anthropic', CANONICAL], ['https://api.deepseek.com/anthropic/v1', 'https://api.deepseek.com/anthropic/v1'],
    ['https://gateway.example/v1', 'https://gateway.example/v1'],
  ]) {
    const detail = await f.rt.providerDetail('deepseek-official')
    await f.rt.saveProvider({ provider: 'deepseek-official', revision: detail.revision, patch: { baseURL: endpoint } })
    assert.equal((await f.rt.providerDetail('deepseek-official')).baseURL.value, expected)
  }
  assert.deepEqual(f.credentialWrites, [])
})

test('endpoint migration leaves custom, inherited, environment and read-only configuration alone', async () => {
  for (const endpoint of [undefined, CANONICAL, 'https://gateway.example/v1', 'https://api.deepseek.com/custom',
    'https://api.deepseek.com:8443/v1', 'https://api.deepseek.com/v1?proxy=yes', 'https://api.deepseek.com/#fragment']) {
    const f = fixture({ endpoint })
    await f.rt.prepareProviderCatalog()
    assert.deepEqual(f.writes, [], String(endpoint))
  }
  for (const options of [{ writable: false }, { readOnly: true }, { desktop: false }]) {
    const f = fixture({ ...options, endpoint: 'https://api.deepseek.com' })
    await f.rt.prepareProviderCatalog()
    assert.deepEqual(f.writes, [])
  }
  const inherited = fixture({ baseURL: 'https://api.deepseek.com' })
  await inherited.rt.prepareProviderCatalog()
  assert.deepEqual(inherited.writes, [])
})

test('a DeepSeek migration conflict does not block independent custom route repair', async () => {
  const original = 'https://api.deepseek.com'
  const endpoint = original
  const pi = { providers: { relay: { api: 'openai-completions', baseURL: 'https://gateway.example/v1', models: [{ id: 'm' }] } } }
  const writes = []
  const rt = {
    dropCatalog() {},
    ctx: {
      get: name => name === 'credentials' ? {} : name === 'settings' ? {
        describe: () => [
          { ns: 'llm-deepseek', revision: 1, user: { baseURL: endpoint }, value: { baseURL: endpoint } },
          { ns: 'llm-pi-ai', revision: 2, user: pi, value: pi },
        ],
        async mutate(ns, ops, revision) {
          if (ns === 'llm-deepseek') {
            throw new Error('Settings changed in another window')
          }
          assert.equal(revision, 2)
          writes.push({ ns, ops })
          pi.providers.relay.compat = ops[0].value
        },
      } : undefined,
      llm: { listConfigurableProviders: () => [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [] }] },
    },
  }
  install(rt, true)
  await rt.prepareProviderCatalog()
  assert.equal(endpoint, original)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].ns, 'llm-pi-ai')
  assert.deepEqual(writes[0].ops[0].path, ['providers', 'relay', 'compat'])
  assert.equal(pi.providers.relay.compat.supportsDeveloperRole, false)
})
