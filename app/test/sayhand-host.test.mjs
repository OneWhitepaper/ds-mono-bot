import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSayHandHost } from '../src/sayhand-host.mjs'

const box = { x: 100, y: 50, width: 440, height: 672 }
const placement = { ...box, clip: box }

function fixture(options = {}) {
  const calls = []
  const exit = Promise.withResolvers()
  const native = {
    ready: () => true,
    open() { calls.push('open'); return true },
    place() { return 'embedded' },
    hide() { calls.push('hide') },
    dismiss() { calls.push('dismiss') },
    quit() { calls.push('quit'); exit.resolve({ code: 0 }); return true },
  }
  const host = createSayHandHost({
    available: true,
    otherInstance: () => false,
    install: async () => ({ cwd: 'runtime' }),
    launch(exe, args) {
      calls.push(['launch', ...args])
      return { pid: 46, finished: exit.promise, stop: () => assert.fail('Unexpected forced stop') }
    },
    nativeWindow: ({ pid }) => { assert.equal(pid, 46); return native },
    onStatus() {},
    ...options,
  })
  return { host, calls, native, exit }
}

test('SayHand starts once, stays active across navigation, and handles tray exit', async t => {
  const { host, calls, exit } = fixture()
  t.after(() => host.close())
  assert.equal((await host.dispatch('status')).state, 'stopped')
  assert.deepEqual(calls, [])
  await Promise.all([host.dispatch('start'), host.dispatch('start')])
  assert.deepEqual(calls, [['launch'], 'open'])
  await assert.rejects(host.dispatch('show', { ...placement, width: Infinity }), /viewport/u)
  await host.dispatch('hide')
  assert.equal((await host.dispatch('show', placement)).settings, 'embedded')
  assert.equal((await host.dispatch('dismiss')).state, 'running')
  assert.equal((await host.dispatch('start')).settings, 'embedded')
  assert.deepEqual(calls, [['launch'], 'open', 'hide', 'dismiss', 'open'])
  exit.resolve({ code: 0 })
  await exit.promise
  assert.equal((await host.dispatch('status')).state, 'stopped')
})

test('MoMo Go resumes only opted-in profiles and waits for navigation to open settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'momo-go-wake-'))
  const { host, calls } = fixture({ root })
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })
  await host.resumeWake()
  await mkdir(join(root, 'app'))
  const file = join(root, 'app', 'settings.toml')
  for (const setting of ['[audio]', '[audio]\nwake_word = false', '[audio]\nwake_word = "true"', '[app]\nwake_word = true']) {
    await writeFile(file, setting)
    await host.resumeWake()
  }
  assert.deepEqual(calls, [])
  await writeFile(file, '[audio]\nwake_word = true')
  await Promise.all([host.resumeWake(), host.resumeWake()])
  assert.deepEqual(calls, [['launch', '--standby']])
  assert.deepEqual(await host.dispatch('status'), { state: 'running', settings: 'closed', error: undefined })
  await host.dispatch('start')
  assert.deepEqual(calls, [['launch', '--standby'], 'open'])
})

test('MoMo Go handles a missing standby account while the user opens settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'momo-go-navigate-'))
  const standby = Promise.withResolvers()
  const manual = Promise.withResolvers()
  const launches = []
  const { host, native, calls } = fixture({
    root,
    launch(_exe, args) {
      launches.push(args)
      return { pid: 46, finished: args.length ? standby.promise : manual.promise }
    },
  })
  native.ready = () => launches.length > 1
  native.quit = () => { manual.resolve({ code: 0 }); return true }
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'app'))
  await writeFile(join(root, 'app', 'settings.toml'), '[audio]\nwake_word = true')
  const resumed = host.resumeWake()
  await t.waitFor(() => assert.equal(launches.length, 1))
  const opened = host.dispatch('start')
  standby.resolve({ code: 0 })
  await resumed
  assert.equal((await opened).settings, 'embedded')
  assert.deepEqual(launches, [['--standby'], []])
  assert.deepEqual(calls, ['open'])
})

test('SayHand retries a reopen while the original WebView thread is still shutting down', async t => {
  const { host, native, calls } = fixture()
  t.after(() => host.close())
  await host.dispatch('start')
  await host.dispatch('dismiss')
  native.place = () => calls.filter(call => call === 'open').length === 3 ? 'embedded' : 'waiting'
  assert.equal((await host.dispatch('start')).settings, 'opening')
  await t.waitFor(async () => assert.equal((await host.dispatch('status')).settings, 'embedded'), { timeout: 3000 })
  await Promise.all([host.dispatch('stop'), host.close()])
  assert.equal(calls.filter(call => call === 'quit').length, 1)
  assert.equal((await host.dispatch('start')).state, 'stopped')
})

test('SayHand closes a late settings window after a quick page change', async t => {
  const { host, native, calls } = fixture()
  t.after(() => host.close())
  native.place = () => 'waiting'
  await host.dispatch('start')
  await host.dispatch('dismiss')
  native.place = () => 'embedded'
  await t.waitFor(() => assert.ok(calls.includes('dismiss')))
  assert.equal((await host.dispatch('status')).settings, 'closed')
})

test('SayHand respects independent instances and cancellation during setup', async () => {
  const independent = fixture({ otherInstance: () => true })
  assert.equal((await independent.host.dispatch('start')).error, 'busy')
  await independent.host.close()
  assert.deepEqual(independent.calls, [])
  const pending = Promise.withResolvers()
  const { host, calls } = fixture({ install: () => pending.promise })
  const start = host.dispatch('start')
  const close = host.close()
  pending.resolve({ cwd: 'runtime' })
  await Promise.all([start, close])
  assert.deepEqual(calls, [])
})
