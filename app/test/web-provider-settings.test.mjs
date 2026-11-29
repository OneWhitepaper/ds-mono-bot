import assert from 'node:assert/strict'
import { test } from 'node:test'
import { webProviderMenu } from '../ui/src/web-provider-settings.js'

const providers = {
  search: [{ id: 'auto' }, { id: 'search', title: 'Search service' }],
  fetch: [{ id: 'http' }, { id: 'fetch', title: 'Fetch service' }],
}
const search = { kind: 'string', path: ['searchProvider'], value: 'auto' }
const fetch = { kind: 'string', path: ['fetchProvider'], value: 'http' }
const descriptor = { ns: 'web', base: { searchProvider: 'auto', fetchProvider: 'http' }, user: {} }

test('the provider menus use the matching capability and keep explicit auto distinct from the profile default', () => {
  const searchMenu = webProviderMenu(descriptor, search, providers)
  const fetchMenu = webProviderMenu(descriptor, fetch, providers)
  assert.deepEqual(searchMenu.options, [
    { value: '', label: 'Default (auto)' },
    { value: 'auto', label: 'auto' },
    { value: 'search', label: 'Search service' },
  ])
  assert.deepEqual(fetchMenu.options, [
    { value: '', label: 'Default (http)' },
    { value: 'http', label: 'http' },
    { value: 'fetch', label: 'Fetch service' },
  ])
  assert.equal(searchMenu.value, '')
  assert.deepEqual(searchMenu.operation('auto'), { op: 'set', path: search.path, value: 'auto' })
  assert.equal(searchMenu.operation('fetch'), null)
  assert.deepEqual(fetchMenu.operation('fetch'), { op: 'set', path: fetch.path, value: 'fetch' })
})

test('a provider that disappeared remains selected until the user replaces or resets it', () => {
  const menu = webProviderMenu({ ...descriptor, user: { searchProvider: 'old-provider' } }, { ...search, value: 'old-provider' }, providers)
  assert.equal(menu.value, 'old-provider')
  assert.deepEqual(menu.options.at(-1), { value: 'old-provider', label: 'old-provider (Unavailable)', disabled: true })
  assert.deepEqual(menu.operation(''), { op: 'unset', path: search.path })
  assert.equal(menu.operation('old-provider'), null)
})

test('without a composed provider the default passes selection back to Harness', () => {
  const menu = webProviderMenu({ ns: 'web', base: {}, user: {} }, { ...search, value: '' }, providers)
  assert.deepEqual(menu.options[0], { value: '', label: 'Default' })
  assert.equal(menu.value, '')
  assert.deepEqual(menu.operation(''), { op: 'unset', path: search.path })
  const withoutRegistry = webProviderMenu({ ns: 'web' }, { ...search, value: 'existing' }, undefined)
  assert.equal(withoutRegistry.value, 'existing')
  assert.deepEqual(withoutRegistry.options.at(-1), { value: 'existing', label: 'existing', disabled: true })
  assert.equal(webProviderMenu({ ns: 'unrelated' }, search, providers), null)
  assert.equal(webProviderMenu(descriptor, { ...search, path: ['nested', 'searchProvider'] }, providers), null)
})
