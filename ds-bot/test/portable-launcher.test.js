import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkDataFolders, checkNodeVersion, launchEnv, main, runDev } from '../../scripts/start.mjs'

test('the launcher accepts the MoMo runtime floors and keeps development outside the DSH home', t => {
  assert.throws(() => checkNodeVersion('24.22.2'), /24\.22\.3/u)
  assert.throws(() => checkNodeVersion('26.13.0'), /26\.13\.1/u)
  checkNodeVersion('24.22.3')
  checkNodeVersion('26.13.1')
  const root = mkdtempSync(join(tmpdir(), 'momo-launcher-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const protectedRoot = join(root, '.dsh')
  mkdirSync(protectedRoot)
  const env = launchEnv({ ELECTRON_RUN_AS_NODE: '1' }, join(root, 'live'))
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
  checkDataFolders(env, protectedRoot)
  assert.throws(() => checkDataFolders(launchEnv({}, protectedRoot), protectedRoot), /DeepSeek Harness data/u)
})

test('prepare-only builds the renderer without opening the app or starting watchers', async () => {
  const calls = []
  await main(['--dev', '--prepare-only'], {
    prepare: () => ({}),
    runNpm: args => calls.push(args),
    runDev: () => assert.fail('dev watchers must not start'),
  })
  assert.deepEqual(calls, [['run', 'build']])
})

test('dev stop closes a renderer watcher that finishes opening after SIGINT', async () => {
  const signals = new EventEmitter()
  const watchers = []
  let releaseUi
  const pending = runDev({ dataRoot: 'unused' }, {
    signals,
    prepare: () => ({}),
    armWatchers: () => [],
    startUi: () => new Promise(resolve => { releaseUi = resolve }),
    spawnApp: () => assert.fail('Electron must not start'),
  })
  signals.emit('SIGINT')
  await new Promise(resolve => setImmediate(resolve))
  releaseUi({ close() { watchers.push('closed') } })
  assert.equal(await pending, 0)
  assert.deepEqual(watchers, ['closed'])
  assert.equal(signals.listenerCount('SIGINT'), 0)
  assert.equal(signals.listenerCount('SIGTERM'), 0)
})
