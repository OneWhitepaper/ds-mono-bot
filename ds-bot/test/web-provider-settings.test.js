import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/engine-settings.js'

function fixture() {
  const base = { searchProvider: 'auto', fetchProvider: 'http' }
  const user = { searchProvider: 'previous' }
  const providers = { search: [{ id: 'auto' }, { id: 'api', title: 'Search API' }], fetch: [{ id: 'http' }] }
  let revision = 5
  let web = { listProviders() { return providers } }
  const settings = {
    writable: true,
    describe(options) {
      assert.deepEqual(options, { redactSecrets: true })
      return [{ ns: 'web', schema: {}, base, user: { ...user }, value: { ...base, ...user }, revision }]
    },
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'web')
      if (expectedRevision !== revision) throw Object.assign(new Error('Settings changed'), { code: 'SETTINGS_CONFLICT' })
      for (const op of ops) {
        const [key] = op.path
        if (op.op === 'unset') delete user[key]
        else user[key] = op.value
      }
      revision++
    },
  }
  const rt = { ctx: { get: service => ({ settings, web })[service] }, readOnly: () => undefined }
  install(rt)
  return { endpoint: rt.engineEndpoint, providers, removeWeb: () => { web = undefined } }
}

test('Engine settings carry the current search and fetch provider lists from Harness', async () => {
  const { endpoint, providers, removeWeb } = fixture()
  const listed = await endpoint('settings-list')
  assert.deepEqual(listed.webProviders, providers)
  assert.equal(listed.namespaces[0].value.searchProvider, 'previous')
  providers.search.push({ id: 'third-party' })
  assert.equal((await endpoint('settings-list')).webProviders.search.at(-1).id, 'third-party')
  removeWeb()
  assert.equal((await endpoint('settings-list')).webProviders, undefined)
  await assert.rejects(endpoint('settings-list', {}, undefined, { remote: true }), { code: 'bot/refused' })
})

test('setting a provider follows Settings revisions and resetting restores the composed value', async () => {
  const { endpoint } = fixture()
  const { namespaces: [original] } = await endpoint('settings-list')
  const ns = original.ns
  const updated = await endpoint('settings-mutate', { ns, expectedRevision: original.revision,
    ops: [{ op: 'set', path: ['searchProvider'], value: 'api' }] })
  assert.deepEqual(updated.value, { searchProvider: 'api', fetchProvider: 'http' })
  const reset = [{ op: 'unset', path: ['searchProvider'] }]
  await assert.rejects(endpoint('settings-mutate', { ns, expectedRevision: original.revision, ops: reset }), { code: 'bot/stale' })
  assert.deepEqual((await endpoint('settings-list')).namespaces[0].user, { searchProvider: 'api' })
  const restored = await endpoint('settings-mutate', { ns, expectedRevision: updated.revision, ops: reset })
  assert.deepEqual(restored.value, original.base)
  assert.deepEqual(restored.user, {})
})
