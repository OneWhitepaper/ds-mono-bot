import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createCatalogManager } from '../src/host/plugins/catalog.js'
import { defaultRegistryUrl } from '../src/host/plugins/registry-url.js'
import { configuredGitHubClientId } from '../src/host/connectors/catalog.js'
import { configuredClientMetadataUrl, resolveClient } from '../src/host/connectors/oauth.js'
import { fakeContext } from './fake-ctx.js'

test('the bundled plugin catalog needs no inherited or placeholder service', async () => {
  let requests = 0
  const manager = createCatalogManager({ env: {}, fetchImpl: async () => { requests += 1; throw new Error('unexpected network') } })
  assert.equal(defaultRegistryUrl({}), '')
  assert.equal(defaultRegistryUrl({ DS_BOT_PLUGIN_REGISTRY: 'https://registry.example.test/catalog.json' }), 'https://registry.example.test/catalog.json')
  const catalog = await manager.load({ force: true })
  assert.equal(requests, 0)
  assert.equal(catalog.offline, true)
  assert.ok(catalog.entries.length > 0)
  assert.deepEqual(catalog.errors, [])
})

test('saved inherited relay settings cannot automatically reconnect to the upstream service', async t => {
  const home = mkdtempSync(join(tmpdir(), 'momo-relay-upgrade-'))
  writeFileSync(join(home, 'phone.json'), JSON.stringify({ on: true, server: 'wss://relay.dsbot.app/link' }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const phone = rt.phoneView()
  assert.equal(phone.server, '')
  assert.equal(phone.status, 'off')
  assert.match(phone.error, /Configure your relay server/)
})

test('OAuth has no inherited client identity and only uses an explicitly configured metadata URL', async () => {
  assert.equal(configuredClientMetadataUrl({}), null)
  assert.equal(configuredClientMetadataUrl({ DS_BOT_OAUTH_CLIENT_METADATA_URL: 'http://unsafe.test/client.json' }), null)
  assert.equal(configuredClientMetadataUrl({ DS_BOT_OAUTH_CLIENT_METADATA_URL: 'https://momo.example.test/client.json' }), 'https://momo.example.test/client.json')
  const previous = process.env.DS_BOT_OAUTH_CLIENT_METADATA_URL
  delete process.env.DS_BOT_OAUTH_CLIENT_METADATA_URL
  try {
    const discovery = { metadata: { client_id_metadata_document_supported: true } }
    const legacy = { via: 'cimd', clientId: 'https://dsbot.app/oauth/client.json' }
    const client = await resolveClient({ auth: { kind: 'oauth' } }, discovery, 'http://127.0.0.1:38517/callback', true, legacy)
    assert.equal(client, null)
  } finally {
    if (previous === undefined) delete process.env.DS_BOT_OAUTH_CLIENT_METADATA_URL
    else process.env.DS_BOT_OAUTH_CLIENT_METADATA_URL = previous
  }
})


test('GitHub uses a distributor-owned OAuth client only when explicitly configured', () => {
  assert.equal(configuredGitHubClientId({}), '')
  assert.equal(configuredGitHubClientId({ DS_BOT_GITHUB_OAUTH_CLIENT_ID: '  ' }), '')
  assert.equal(configuredGitHubClientId({ DS_BOT_GITHUB_OAUTH_CLIENT_ID: 'momo-oauth-app' }), 'momo-oauth-app')
})
