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

test('signed-in desktop boots an isolated DSH profile and browser partition, preserving guest locations', async () => {
  state.encryptionAvailable = true
  state.storageBackend = 'gnome_libsecret'
  const identity = { issuer: 'https://models.example.test', id: 7 }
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
  assert.equal(JSON.parse(readFileSync(join(paths.userData, 'momo-account.enc'), 'utf8')).issuer, identity.issuer,
    'the production default does not replace the signed-in account issuer')
  const saved = JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8'))
  assert.equal(saved.dataDir, base.home)
  assert.equal(saved.workspace, base.workspace)
  assert.ok(state.safeStorageCalls.every(call => call.startWindows > 0), 'keychain work happens after initial paint')
  hostState.release()
  trayMenu().at(-1).click()
  await waitFor(() => state.quits > 0, 'end test desktop')
})
