import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'
import { momoAccountKey, momoAccountPlaces } from '../src/momo-account-profile.mjs'

await installHooks()

test('desktop moves the retired account site while keeping its DSH profile and partition', async () => {
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  const identity = { issuer: 'https://39.107.37.149', id: 7 }
  // The Electron test double's encryption is deliberately synthetic; no user keychain is opened.
  writeFileSync(join(paths.userData, 'momo-account.enc'), JSON.stringify({ version: 1, issuer: identity.issuer,
    identity: { id: 7, username: 'test-user', quota: 10, usedQuota: 0 },
    tokens: { access: 'synthetic-access-credential', refresh: 'synthetic-refresh-credential', relay: 'synthetic-relay-credential', expiresAt: Date.now() + 900000 } }))
  const base = await startApp()
  await waitFor(() => hostState.starts === 1 && window(), 'boot signed-in local account')
  const expected = momoAccountPlaces({ dataDir: base.home, workspace: base.workspace }, identity)
  assert.equal(hostState.envs[0].DSH_HOME, expected.dataDir)
  assert.equal(hostState.envs[0].DS_BOT_WORKSPACE, expected.workspace)
  assert.equal(window().options.webPreferences.partition, `persist:momo-account-${momoAccountKey(identity)}`)
  const migrated = JSON.parse(readFileSync(join(paths.userData, 'momo-account.enc'), 'utf8'))
  assert.equal(migrated.issuer, 'https://momo.agentera.com.cn')
  assert.equal(migrated.identity.id, identity.id)
  assert.equal(migrated.tokens, undefined)
  const saved = JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8'))
  assert.equal(saved.dataDir, base.home)
  assert.equal(saved.workspace, base.workspace)
  assert.ok(state.safeStorageCalls.every(call => call.startWindows > 0), 'keychain work happens after initial paint')
  hostState.release()
  trayMenu().at(-1).click()
  await waitFor(() => state.quits > 0, 'end test desktop')
})
