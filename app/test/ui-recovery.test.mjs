import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUiRecovery, isModuleLoadError } from '../ui/src/ui-recovery.js'
import { flushDrafts, keepDraft } from '../../ds-bot/src/client/draft-keep.js'

const missingModule = () => new TypeError('Failed to fetch dynamically imported module: http://localhost/assets/old.js')
const memoryStorage = () => {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  }
}
function fixture(overrides = {}) {
  const store = memoryStorage()
  const local = memoryStorage()
  let reloads = 0
  const recovery = createUiRecovery({
    readEntry: () => 'http://localhost/assets/index-old.js',
    readLatestEntry: async () => 'http://localhost/assets/index-new.js',
    storage: () => store,
    flush: () => flushDrafts(local),
    reload: () => { reloads++ },
    ...overrides,
  })
  return { recovery, store, local, reloads: () => reloads }
}

test('a new build reloads once, flushes pending text and restores the requested page once', async () => {
  const f = fixture()
  keepDraft({ chatId: 'agent:session', part: 'session', text: 'Still unsent', files: [] }, f.local, { deferMs: 60_000 })
  assert.equal(f.local.getItem('ds-bot:drafts'), null)
  assert.equal(await f.recovery.recover(missingModule(), 'agent:automations'), true)
  assert.equal(f.reloads(), 1)
  assert.deepEqual(JSON.parse(f.local.getItem('ds-bot:drafts')), { 'agent:session': { part: 'session', text: 'Still unsent' } })
  assert.equal(f.recovery.takeTarget(), 'agent:automations')
  assert.equal(f.recovery.takeTarget(), null)

  // Even a failed reload that returns the old HTML cannot create an automatic loop.
  const again = fixture({ storage: () => f.store })
  assert.equal(await again.recovery.recover(missingModule(), 'agent:automations'), false)
  assert.equal(again.reloads(), 0)
})

test('an unchanged build, failed version check or foreign entry never triggers automatic reload', async () => {
  for (const readLatestEntry of [
    async () => 'http://localhost/assets/index-old.js',
    async () => null,
    async () => 'http://other-host/assets/index-new.js',
    async () => { throw new Error('offline') },
  ]) {
    const f = fixture({ readLatestEntry })
    assert.equal(await f.recovery.recover(missingModule(), 'agent:automations'), false)
    assert.equal(f.reloads(), 0)
    assert.equal(f.recovery.takeTarget(), null)
  }
})

test('automatic recovery requires working window storage to prevent reload loops', async () => {
  for (const storage of [() => undefined, () => { throw new Error('blocked') }, () => ({
    getItem: () => null, setItem: () => { throw new Error('full') },
  })]) {
    const f = fixture({ storage })
    assert.equal(await f.recovery.recover(missingModule(), 'agent:automations'), false)
    assert.equal(f.reloads(), 0)
    assert.equal(f.recovery.retry(missingModule(), 'agent:automations'), true)
    assert.equal(f.reloads(), 1)
  }
})

test('concurrent chunk failures share one update check and reload', async () => {
  let finish
  const f = fixture({ readLatestEntry: () => new Promise(resolve => { finish = resolve }) })
  const first = f.recovery.recover(missingModule(), 'agent:automations')
  const second = f.recovery.recover(missingModule(), 'settings.section:plugins')
  finish('http://localhost/assets/index-new.js')
  await Promise.all([first, second])
  assert.equal(f.reloads(), 1)
  assert.equal(f.recovery.takeTarget(), 'agent:automations')
})

test('manual Retry during a version check causes only one reload', async () => {
  let finish
  const f = fixture({ readLatestEntry: () => new Promise(resolve => { finish = resolve }) })
  const pending = f.recovery.recover(missingModule(), 'agent:automations')
  f.recovery.retry(missingModule(), 'agent:automations')
  finish('http://localhost/assets/index-new.js')
  await pending
  assert.equal(f.reloads(), 1)
})

test('leaving the failed view during a version check cancels its automatic reload', async () => {
  let finish
  let current = true
  const f = fixture({ readLatestEntry: () => new Promise(resolve => { finish = resolve }) })
  const pending = f.recovery.recover(missingModule(), 'agent:automations', () => current)
  current = false
  finish('http://localhost/assets/index-new.js')
  assert.equal(await pending, false)
  assert.equal(f.reloads(), 0)
  assert.equal(f.recovery.takeTarget(), null)
})

test('a new failed view can recover while an abandoned version check is still pending', async () => {
  const checks = []
  let current = true
  const f = fixture({ readLatestEntry: () => new Promise(resolve => checks.push(resolve)) })
  const first = f.recovery.recover(missingModule(), 'agent:automations', () => current)
  current = false
  const second = f.recovery.recover(missingModule(), 'settings.section:plugins')
  checks[0]('http://localhost/assets/index-new.js')
  assert.equal(await first, false)
  checks[1]('http://localhost/assets/index-new.js')
  assert.equal(await second, true)
  assert.equal(f.reloads(), 1)
  assert.equal(f.recovery.takeTarget(), 'settings.section:plugins')
})

test('Retry restores built-in settings targets without trusting arbitrary plugin slot names', () => {
  for (const [slot, expected] of [
    ['settings.section:plugins', 'settings.section:plugins'],
    ['settings.general.item:session-log-deepseek', 'settings.section:general'],
    ['settings.section:external-plugin', null],
  ]) {
    const f = fixture()
    assert.equal(f.recovery.retry(missingModule(), slot), true)
    assert.equal(f.recovery.takeTarget(), expected)
  }
})

test('only explicit module or CSS preload failures qualify for page recovery', async () => {
  const f = fixture()
  for (const message of ['Failed to fetch', 'Cannot read properties of undefined', 'NetworkError', 'plugin failed']) {
    const error = new TypeError(message)
    assert.equal(isModuleLoadError(error), false)
    assert.equal(await f.recovery.recover(error, 'agent:automations'), false)
    assert.equal(f.recovery.retry(error, 'agent:automations'), false)
  }
  for (const message of [
    'Failed to fetch dynamically imported module: /assets/missing.js',
    'error loading dynamically imported module: /assets/missing.js',
    'Importing a module script failed.',
    'Unable to preload CSS for /assets/missing.css',
  ]) assert.equal(isModuleLoadError(new Error(message)), true)
  assert.equal(f.reloads(), 0)
})
