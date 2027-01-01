import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { GenericProvider } from 'electron-updater/out/providers/GenericProvider.js'
import { create } from 'tar'
import { desktopEntry, publicConfig, signCatalog } from '../scripts/distribution.mjs'
import { previewServer } from '../scripts/serve-distribution.mjs'
import { createComponentBridge } from '../src/distribution/bridge.mjs'
import { createComponentStore } from '../src/distribution/components.mjs'
import { catalogPath, trustConfig, verifyCatalog } from '../src/distribution/catalog.mjs'
import { fileHash, flowFiles, inventory, saveJson } from '../src/distribution/files.mjs'
import { desktopFeed } from '../src/distribution/desktop.mjs'
import { createMacUpdater } from '../src/mac-updater.mjs'
import { createFlowHost } from '../src/momo-flow-host.mjs'
import { watchReleases } from '../src/updates.mjs'
import { patchElectronUpdaterProvider } from '../src/updater-channel-provider.mjs'

const id = 'momo-flow'
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'momo-dist-'))
  const site = join(root, 'site')
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const requests = []
  const server = previewServer(site, (path, offset) => requests.push({ path, offset }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const config = trustConfig(publicConfig(privateKey, origin), { development: true })
  const publish = entries => saveJson(join(site, catalogPath), signCatalog(entries, privateKey))
  const metadata = { channel: 'stable', build: 1, minDesktop: '0.4.7', notes: '', publishedAt: new Date().toISOString() }
  async function release(version) {
    const source = join(root, version)
    for (const name of flowFiles) {
      const file = join(source, name)
      await mkdir(dirname(file), { recursive: true })
      if (name === 'build/skills/canvas') await mkdir(file)
      else await writeFile(file, name)
    }
    await saveJson(join(source, 'upstream.json'), { version })
    await writeFile(join(source, 'payload'), randomBytes(1024 * 1024))
    const path = '/components/momo-flow/' + version + '.tgz'
    const file = join(site, path)
    await mkdir(dirname(file), { recursive: true })
    await create({ cwd: source, file, gzip: true }, ['.'])
    const entry = {
      id, version, platform: process.platform, arch: process.arch, path, ...metadata, ...await inventory(source),
      sha256: await fileHash(file), size: (await readFile(file)).length,
    }
    await publish([entry])
    return entry
  }
  async function open(options = {}) {
    const store = createComponentStore({
      profile: join(root, 'account'), cache: join(root, 'cache'), bundled: {}, desktop: '0.4.7',
      config, fetch, channel: () => 'stable', onChange() {}, ...options,
    })
    await store.ready
    t.after(() => store.close())
    return store
  }
  return { config, root, site, requests, open, release, publish, privateKey, metadata }
}

test('interrupted downloads resume with Range after restart, share only verified bytes and work offline', async t => {
  const { open, requests, release, root } = await fixture(t)
  await release('2.2.0')
  let first
  first = await open({ onChange(items) {
    if (items[id].state === 'downloading' && items[id].received) void first.get(id).interrupt('paused')
  } })
  const job = first.get(id).ensure()
  assert.equal(job, first.get(id).ensure())
  await assert.rejects(job, { code: 'paused' })
  await first.close()
  const next = await open()
  const component = next.get(id)
  assert.equal(component.status().state, 'paused')
  assert.ok(component.status().received > 0)
  const dir = await component.ensure(component.resumeAction())
  assert.ok(requests.some(request => request.offset > 0))
  await component.confirm()
  const offline = await open({ fetch: () => assert.fail('unexpected remote request') })
  assert.equal(await offline.get(id).ensure(), dir)
  const other = await open({ profile: join(root, 'other') })
  assert.equal(other.get(id).status().version, undefined)
  const second = await other.get(id).ensure()
  assert.notEqual(dir, second)
  await other.get(id).remove()
  assert.equal(await offline.get(id).ensure(), dir)
  assert.equal(requests.filter(request => request.path.endsWith('.tgz')).length, 2)
})

test('invalid catalog, incompatible releases and corrupt downloads preserve the previous working version', async t => {
  const { open, release, publish, site, privateKey, config } = await fixture(t)
  const original = await release('2.2.0')
  const store = await open()
  const component = store.get(id)
  const first = await component.ensure()
  await component.confirm()
  const tampered = signCatalog([original], privateKey)
  tampered.payload += ' '
  await saveJson(join(site, catalogPath), tampered)
  await assert.rejects(component.ensure('update'), { code: 'signature' })
  for (const path of ['https://other.invalid/archive', '/components/momo-flow/../test', '//other.invalid/x']) {
    assert.throws(() => verifyCatalog(config, signCatalog([{ ...original, path }], privateKey)), { code: 'origin' })
  }
  const upgrade = await release('2.3.0')
  await publish([{ ...upgrade, minDesktop: '9.0.0' }])
  await assert.rejects(component.ensure('update'), { code: 'unavailable' })
  await publish([{ ...upgrade, sha256: 'a'.repeat(64) }])
  await assert.rejects(component.ensure('update'), { code: 'checksum' })
  assert.equal(component.directory(), first)
  await publish([upgrade])
  assert.notEqual(await component.ensure('update'), first)
  assert.equal(await component.rollback(), true)
  assert.equal(await component.ensure(), first)
})

test('a confirmed upgrade damaged on disk falls back once to the intact, signed version offline', async t => {
  const { open, release, requests } = await fixture(t)
  await release('2.2.0')
  const store = await open()
  const component = store.get(id)
  const first = await component.ensure()
  await component.confirm()
  await release('2.2.1')
  const second = await component.ensure('update')
  assert.notEqual(first, second)
  await component.confirm()
  assert.equal(await component.rollback(), false)
  await writeFile(join(second, 'payload'), 'damaged')
  await store.close()
  const count = requests.length
  const offline = await open({ fetch: () => assert.fail('cannot download') })
  assert.equal(await offline.get(id).ensure(), first)
  assert.equal(requests.length, count)
})

test('cancelling after a restart discards just the interrupted transfer', async t => {
  const { open, release, root } = await fixture(t)
  await release('2.2.0')
  let store
  store = await open({ onChange(items) {
    if (items[id].state === 'downloading' && items[id].received) void store.get(id).interrupt('paused')
  } })
  await assert.rejects(store.get(id).ensure(), { code: 'paused' })
  await store.close()
  const next = await open()
  await next.get(id).interrupt('cancelled')
  assert.deepEqual(await readdir(join(root, 'cache')), [])
  assert.equal(next.get(id).status().state, 'idle')
  assert.equal((await open()).get(id).status().state, 'idle')
})

test('a dropped response resumes automatically and a server ignoring Range restarts safely', async t => {
  const { open, release, requests } = await fixture(t)
  await release('2.2.0')
  let interrupted = false
  let range
  const store = await open({ fetch: async (url, init) => {
    if (!url.endsWith('.tgz')) return fetch(url, init)
    if (interrupted) {
      range = init.headers.Range
      return fetch(url, { ...init, headers: {} })
    }
    interrupted = true
    const response = await fetch(url, init)
    const reader = response.body.getReader()
    const { value } = await reader.read()
    await reader.cancel()
    return new Response(value, { headers: response.headers })
  } })
  assert.ok(await store.get(id).ensure())
  assert.match(range, /^bytes=[1-9]\d*-$/u)
  assert.equal(requests.filter(request => request.path.endsWith('.tgz')).length, 2)
})

test('a restarted desktop finishes an interrupted plugin install and registers Flow only after verification', async t => {
  const { root, config, requests, release } = await fixture(t)
  await release('2.2.0')
  const profile = join(root, 'test-profile')
  const app = { isPackaged: false, getVersion: () => '0.4.7', getPath: () => root }
  const options = { profile, config, app, here: join(root, 'src'), fetch, channel: () => 'stable' }
  let closing
  const first = createComponentBridge({ ...options, onChange(items) {
    if (!closing && items[id].state === 'downloading' && items[id].received > 0) closing = first.close()
  } })
  await first.ready
  await assert.rejects(first.get(id).ensure(), { code: 'closing' })
  await closing
  const installed = Promise.withResolvers()
  const second = createComponentBridge({ ...options, flow: () => flow, onChange() {} })
  const flow = createFlowHost({
    root: join(profile, id), component: second.get(id),
    onStatus(next) {
      if (next.installed || next.state === 'error') installed.resolve(next)
    },
  })
  t.after(() => Promise.all([second.close(), flow.close()]))
  assert.equal((await flow.dispatch('status')).installed, false)
  await second.recover()
  assert.equal((await installed.promise).installed, true)
  assert.ok(requests.some(request => request.offset > 0))
  assert.equal((await second.dispatch(id, 'status'))[id].version, '2.2.0')
  // A click in response to the installed event can arrive before the install command returns.
  await second.dispatch(id, 'uninstall')
  assert.equal((await flow.dispatch('status')).installed, false)
})

test('bundled Flow opens offline and preserves disable and uninstall across restarts and desktop upgrades', async t => {
  const { open, release, root } = await fixture(t)
  await release('2.2.0')
  await release('2.3.0')
  const profile = join(root, 'account')
  const data = join(profile, id, 'data')
  const launched = []
  async function launchDesktop(version, account = profile) {
    const runtime = join(root, version)
    const store = await open({ profile: account, bundled: { [id]: runtime }, fetch: () => assert.fail('Flow should work offline') })
    const component = store.get(id)
    const host = createFlowHost({
      root: join(account, id), component, onStatus() {},
      async launch(_root, directory) {
        const { promise, resolve } = Promise.withResolvers()
        launched.push(directory)
        return { stop: resolve, finished: promise }
      },
    })
    t.after(() => host.close())
    return { ...host, component, shutdown: async () => { await host.close(); await store.close() } }
  }

  const first = await launchDesktop('2.2.0')
  const ready = { installed: true, enabled: true, state: 'stopped' }
  const disabled = { installed: true, enabled: false, state: 'disabled' }
  const uninstalled = { installed: false, enabled: false, state: 'uninstalled' }
  assert.deepEqual(await first.dispatch('status'), ready)
  assert.deepEqual(launched, [])
  assert.equal((await first.dispatch('start')).state, 'running')
  assert.deepEqual(launched, [join(root, '2.2.0')])
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'project.json'), '{"canvas":"saved"}')
  await writeFile(join(data, 'settings.json'), '{"theme":"light"}')
  assert.deepEqual(await first.dispatch('disable'), disabled)
  await first.shutdown()

  const updated = await launchDesktop('2.3.0')
  assert.equal(updated.component.status().version, '2.3.0')
  assert.deepEqual(await updated.dispatch('status'), disabled)
  assert.deepEqual(await updated.dispatch('start'), disabled)
  assert.deepEqual(launched, [join(root, '2.2.0')])
  assert.deepEqual(await updated.dispatch('enable'), ready)
  assert.equal((await updated.dispatch('start')).state, 'running')
  assert.equal(launched.at(-1), join(root, '2.3.0'))
  await updated.dispatch('disable')
  assert.deepEqual(await updated.dispatch('uninstall'), uninstalled)
  await updated.shutdown()

  // A stale registration file cannot override the persisted uninstall choice.
  await writeFile(join(profile, id, 'installed'), '')
  const restarted = await launchDesktop('2.3.0')
  assert.deepEqual(await restarted.dispatch('status'), uninstalled)
  assert.equal(restarted.component.directory(), undefined)
  assert.deepEqual(await restarted.dispatch('enable'), uninstalled)
  assert.deepEqual(await restarted.dispatch('start'), uninstalled)
  const another = join(root, 'another-account')
  const pending = join(another, 'components', id, 'pending.json')
  await saveJson(pending, { action: 'install', paused: true })
  const other = await launchDesktop('2.3.0', another)
  assert.deepEqual(await other.dispatch('status'), ready)
  assert.equal(other.component.status().state, 'idle')
  assert.equal((await other.dispatch('start')).state, 'running')
  await assert.rejects(readFile(pending), { code: 'ENOENT' })
  assert.deepEqual(await restarted.dispatch('install'), ready)
  assert.equal((await restarted.dispatch('start')).state, 'running')
  assert.equal(await readFile(join(data, 'project.json'), 'utf8'), '{"canvas":"saved"}')
  assert.equal(await readFile(join(data, 'settings.json'), 'utf8'), '{"theme":"light"}')
})

test('bundled Flow compares signed updates by build and digest and uninstalls the independent copy', async t => {
  const { open, publish, release, root, config } = await fixture(t)
  const original = await release('2.2.0')
  const directory = join(root, original.version)
  const { version, tree, unpacked } = original
  const store = await open({ bundled: { [id]: directory }, config: { ...config, bundledFlow: { version, tree, unpacked, build: 5 } } })
  const component = store.get(id)
  // Installer signing can alter the executable's bytes without changing the build.
  await writeFile(join(directory, flowFiles[0]), 'signed executable')
  await publish([{ ...original, build: 6 }])
  assert.equal((await store.check())[id].canUpdate, false)
  await publish([{ ...original, tree: 'a'.repeat(64), build: 4 }])
  assert.equal((await store.check())[id].canUpdate, false)
  await publish([{ ...original, tree: 'a'.repeat(64), build: 6 }])
  assert.equal((await store.check())[id].canUpdate, true)

  await release('2.3.0')
  const downloaded = await component.ensure('update')
  assert.notEqual(downloaded, directory)
  assert.equal(await component.rollback(), true)
  assert.equal(component.directory(), directory)
  const installed = await component.ensure('update')
  await component.confirm()
  await component.remove()
  assert.equal(component.status().removed, true)
  await assert.rejects(readdir(downloaded), { code: 'ENOENT' })
  await assert.rejects(readdir(installed), { code: 'ENOENT' })
  await assert.rejects(component.ensure('repair'), { code: 'unavailable' })
  assert.equal(await component.ensure('install'), directory)
})

test('macOS and Debian select their own verified assets from the same signed catalog', async t => {
  const { root, config, metadata, privateKey } = await fixture(t)
  const current = '0.4.7'
  const version = '0.4.8'
  const entries = []
  for (const [platform, arch, suffix] of [['darwin', 'arm64', 'mac-arm64.zip'], ['linux', 'x64', 'linux-amd64.deb']]) {
    const file = join(root, 'MoMo-Bot-' + version + '-' + suffix)
    await writeFile(file, 'test-' + platform)
    entries.push(await desktopEntry(file, platform, arch, version, metadata))
  }
  const trust = { ...config, origin: 'https://downloads.example' }
  const signed = signCatalog(entries, privateKey)
  const read = async input => {
    assert.equal(input, trust.origin + catalogPath)
    return Response.json(signed)
  }
  const mac = desktopFeed({ config: trust, current, fetch: read, platform: 'darwin', arch: 'arm64' })
  const updater = createMacUpdater({ current, arch: 'arm64', fetch: mac.releases, appPath: root, stagingRoot: root })
  t.after(updater.stop)
  updater.autoDownload = false
  updater.setFeedURL(mac.url)
  assert.equal((await updater.checkForUpdates()).updateInfo.version, version)
  const sums = await mac.releases(trust.origin + entries[0].path + '.sha256')
  assert.equal(await sums.text(), entries[0].sha256 + '  MoMo-Bot-0.4.8-mac-arm64.zip\n')
  const linux = desktopFeed({ config: trust, current, fetch: read, platform: 'linux', arch: 'x64' })
  const updates = watchReleases({
    current, arch: 'x64', fetch: linux.releases, feed: linux.url, asset: ver => 'MoMo-Bot-' + ver + '-linux-amd64.deb',
  })
  t.after(updates.stop)
  assert.deepEqual(await updates.latest(), { version, page: trust.origin + entries[1].path })
})

test('the signed desktop feed selects a compatible installer and an explicit rollback without contacting GitHub', async t => {
  const { site, config, publish, metadata } = await fixture(t)
  await mkdir(site)
  const entries = []
  for (const version of ['0.4.6', '0.4.8', '0.4.9-alpha.1']) {
    const file = join(site, 'MoMo-Bot-' + version + '-win-x64.exe')
    await writeFile(file, 'test download')
    entries.push(await desktopEntry(file, 'win32', 'x64', version, { ...metadata, channel: version.includes('-') ? 'alpha' : 'stable' }))
  }
  const nightly = { ...entries[1], build: 10, channel: 'nightly', path: entries[1].path.replace('/stable/', '/nightly/') }
  await publish([...entries, nightly])
  const currentVersion = '0.4.7'
  const distribution = desktopFeed({ config, current: currentVersion, fetch, platform: 'win32', arch: 'x64' })
  const provider = new GenericProvider({ url: config.origin + '/' }, {}, { platform: 'win32' })
  let channel = 'stable'
  let pinned
  const cleanup = patchElectronUpdaterProvider(provider, {
    distribution, currentVersion, getChannel: () => channel, getPinnedTarget: () => pinned,
  })
  t.after(cleanup)
  const stable = await provider.getLatestVersion()
  assert.equal(stable.version, '0.4.8')
  assert.equal(stable.files[0].sha512, entries[1].sha512)
  assert.equal(provider.resolveFiles(stable)[0].url.href, config.origin + entries[1].path)
  assert.ok(distribution.permits(stable.files[0].url))
  assert.equal(distribution.permits('https://example.org/redirect.exe'), false)
  channel = 'alpha'
  assert.equal((await provider.getLatestVersion()).version, '0.4.9-alpha.1')
  pinned = { version: '0.4.6' }
  assert.equal((await provider.getLatestVersion()).version, pinned.version)
})
