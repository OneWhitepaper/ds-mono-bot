import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { browserFolders, createFlowHost, programFolders } from '../src/momo-flow-host.mjs'
import { createToonflowDesktop } from '../src/toonflow-desktop.mjs'

const rect = { x: 51, y: 40, width: 1000, height: 800 }

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'flow-host-'))
  const runtime = join(root, 'runtime')
  const views = new Set()
  const created = []
  const services = []
  const changes = []
  const window = {
    isDestroyed: () => false,
    webContents: { getZoomFactor: () => 1.25 },
    getContentSize: () => [1320, 860],
    contentView: {
      addChildView: view => views.add(view),
      removeChildView: view => views.delete(view),
    },
  }
  class View {
    constructor(options) {
      this.options = options
      this.handlers = new Map()
      this.messages = []
      created.push(this)
      this.webContents = Object.assign(new EventEmitter(), {
        ipc: { handle: (channel, handler) => this.handlers.set(channel, handler) },
        mainFrame: { send: (...args) => this.messages.push(args) },
        id: created.length,
        session: { webRequest: { onBeforeSendHeaders: handler => { this.onRequest = handler } } },
        isDestroyed: () => this.closed === true,
        isFocused: () => false,
        focus() {},
        setWindowOpenHandler() {},
        loadURL: async url => { this.url = url; this.webContents.mainFrame.url = url },
        close: () => { this.closed = true },
      })
    }
    setBounds(value) { this.bounds = value }
  }
  const host = createFlowHost({
    root, runtime, window: () => window, WebContentsView: View, partition: 'test-flow',
    configureSession: async () => {},
    onStatus: state => changes.push(state),
    launch: async (_root, _runtime, _signal, invokeDesktop) => {
      const { promise, resolve } = Promise.withResolvers()
      const service = { origin: 'http://127.0.0.1:48921', mode: 'local', credential: 'test', finished: promise, stop: resolve, invokeDesktop }
      services.push(service)
      return service
    },
    ...overrides,
  })
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  async function bundle() {
    for (const path of ['tools', 'nodes', 'ext', 'panel', 'skills']) await mkdir(join(runtime, 'build', path), { recursive: true })
    for (const path of ['upstream.json', 'build/web/index.html', 'build/server/momo-host.js', 'build/mcp/stdio.js',
      'build/multiTenant/installed.json', process.platform === 'win32' ? 'bun.exe' : 'bun']) {
      await mkdir(dirname(join(runtime, path)), { recursive: true })
      await writeFile(join(runtime, path), '')
    }
  }
  return { root, bundle, views, created, changes, services, ...host }
}

test('Flow registration requires a complete bundle and uninstall retains project files', async t => {
  const { dispatch, root, bundle, services } = await fixture(t)
  assert.deepEqual(await dispatch('status'), { installed: false, enabled: false, state: 'uninstalled' })
  assert.deepEqual(await dispatch('install'), { installed: false, enabled: false, state: 'error', error: 'runtime' })
  await bundle()
  assert.deepEqual(await dispatch('install'), { installed: true, enabled: true, state: 'stopped' })
  assert.equal(services.length, 0)
  const project = join(root, 'data', 'canvas.json')
  await writeFile(project, '{}')
  await dispatch('start')
  assert.equal(services.length, 1)
  assert.equal((await dispatch('uninstall')).installed, false)
  await services[0].finished
  await dispatch('show', rect)
  assert.equal(services.length, 1)
  await dispatch('install')
  assert.equal(await readFile(project, 'utf8'), '{}')
})

test('Flow receives the program folders that locate a system browser, not the user profile', () => {
  const folders = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }
  assert.deepEqual(programFolders({ ...folders, LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local', API_KEY: 'test' }), folders)
  assert.deepEqual(programFolders({}), {})
  if (process.platform === 'win32') assert.ok(programFolders().ProgramFiles)
})

test('Flow receives the Chrome and Edge data folders for an import that uses the browser sign-in', async () => {
  const folders = (platformOverride, homeOverride, envOverride = {}) => browserFolders({ platformOverride, homeOverride, envOverride })
  assert.deepEqual(await folders('win32', 'C:\\demo', { LOCALAPPDATA: 'D:\\Local' }),
    ['D:\\Local\\Google\\Chrome\\User Data', 'D:\\Local\\Microsoft\\Edge\\User Data'])
  assert.deepEqual(await folders('darwin', '/demo'),
    ['/demo/Library/Application Support/Google/Chrome', '/demo/Library/Application Support/Microsoft Edge'])
  assert.deepEqual(await folders('linux', '/demo'),
    ['/demo/.config/google-chrome', '/demo/.config/microsoft-edge'])
})

test('Flow scopes the guest to its own partition and scales its placement without restarting on tab changes', async t => {
  const { bundle, dispatch, services, views, created, changes } = await fixture(t)
  await bundle()
  await dispatch('install')
  await Promise.all([dispatch('show', rect), dispatch('show', rect)])
  assert.equal(services.length, 1)
  const [view] = views
  assert.equal(view.url, services[0].origin + '/?desktop=1')
  assert.equal(view.options.webPreferences.sandbox, true)
  assert.equal(view.options.webPreferences.nodeIntegration, false)
  assert.deepEqual(view.bounds, { x: 64, y: 50, width: 1250, height: 810 })
  const headersFor = url => {
    let headers
    view.onRequest({ url, webContentsId: 1, requestHeaders: {} }, reply => { headers = reply.requestHeaders })
    return headers
  }
  assert.ok(headersFor(services[0].origin + '/api/settings')['x-momo-flow-session'])
  assert.deepEqual(headersFor('https://example.org/'), {})
  await dispatch('hide')
  assert.equal(views.size, 0)
  await dispatch('show', rect)
  assert.equal(created.length, 1)
  services[0].stop()
  await services[0].finished
  assert.equal(changes.at(-1).error, 'stopped')
  assert.equal(view.closed, true)
  await dispatch('show', rect)
  assert.equal(services.length, 2)
  assert.equal(views.size, 1)
  await dispatch('stop')
  assert.equal(views.size, 0)
})

function accountFixture() {
  const events = new EventEmitter()
  const cloudIdentity = { issuer: 'https://example.org', id: 12 }
  const status = { issuer: cloudIdentity.issuer, state: 'connected', code: 'internal',
    account: { id: cloudIdentity.id, username: 'demo', displayName: 'Demo', quota: 1250000, group: 'private' },
    billing: { quotaPerUnit: 500000, currency: 'USD' } }
  const account = {
    status: () => status,
    subscribe(listener) {
      events.on('change', listener)
      return () => events.off('change', listener)
    },
    refresh: async () => status,
  }
  const change = next => events.emit('change', Object.assign(status, next))
  return { account, cloudIdentity, locale: 'en', change, events }
}

test('MoMo Flow synchronizes the current desktop identity and reattaches with the latest wallet', async t => {
  const { account, cloudIdentity, locale, change, events } = accountFixture()
  let opened = 0
  const { bundle, dispatch, created, close } = await fixture(t, {
    account, cloudIdentity, locale, onOpenAccount: () => { opened++; return true },
  })
  await bundle()
  await dispatch('install')
  await dispatch('show', rect)
  const [view] = created
  const { webContents: sender } = view
  const event = { sender, senderFrame: sender.mainFrame }
  const invoke = view.handlers.get('flow:account')
  const connected = { state: 'connected', username: 'demo', displayName: 'Demo', balance: '$2.50' }
  assert.deepEqual(view.messages, [['flow:account-changed', connected]])
  sender.mainFrame.url += '#/canvas'
  assert.deepEqual(await invoke(event, 'get'), connected)
  assert.equal(await invoke(event, 'open'), true)
  await dispatch('hide')
  assert.equal(await invoke(event, 'open'), false)
  assert.deepEqual(await invoke(event, 'get'), { state: 'signed-out' })
  change({ billing: { quotaPerUnit: 500000, exchangeRate: 2, currency: 'CUSTOM', currencySymbol: 'X' } })
  assert.equal(view.messages.length, 1)
  await dispatch('show', rect)
  assert.deepEqual(view.messages.at(-1), ['flow:account-changed', { ...connected, balance: 'X5' }])
  for (const state of ['expired', 'unavailable', 'authorizing']) {
    change({ state })
    assert.deepEqual(view.messages.at(-1), ['flow:account-changed', { state }])
  }
  change({ state: 'connected', billing: { currency: 'TOKENS' } })
  assert.deepEqual(await invoke(event, 'get'), { ...connected, balance: '1,250,000 quota units' })
  events.emit('change', { state: 'invalidating' })
  assert.deepEqual(view.messages.at(-1), ['flow:account-changed', { state: 'signed-out' }])
  assert.deepEqual(await invoke(event, 'get'), { state: 'signed-out' })
  change({ issuer: 'https://different.example.org' })
  assert.deepEqual(await invoke(event, 'get'), { state: 'signed-out' })
  change({ issuer: cloudIdentity.issuer, account: { id: 13, username: 'different' } })
  assert.deepEqual(await invoke(event, 'get'), { state: 'signed-out' })
  assert.equal(opened, 1)
  await close()
  assert.equal(events.listenerCount('change'), 0)
})

test('Flow opens the desktop sign-in for a guest without refreshing or adopting another profile', async t => {
  const { account, change } = accountFixture()
  let calls = 0
  account.refresh = async () => { calls++ }
  change({ state: 'signed-out', account: undefined })
  const { root, bundle, dispatch, created, enableAfterSignIn } = await fixture(t, { account, onOpenAccount: () => true })
  await bundle()
  await dispatch('install')
  await dispatch('show', rect)
  const [view] = created
  const { webContents: sender } = view
  const event = { sender, senderFrame: sender.mainFrame }
  const invoke = view.handlers.get('flow:account')
  assert.deepEqual(await invoke(event, 'refresh'), { state: 'signed-out' })
  const target = join(root, 'new-profile', 'momo-flow')
  await enableAfterSignIn(target)
  await assert.rejects(readFile(join(target, 'installed')), { code: 'ENOENT' })
  await writeFile(join(root, 'data', 'guest-project.json'), '{}')
  assert.equal(await invoke(event, 'open'), true)
  const removed = join(root, 'removed', 'momo-flow')
  await mkdir(join(removed, 'data'), { recursive: true })
  await enableAfterSignIn(removed)
  await assert.rejects(readFile(join(removed, 'installed')), { code: 'ENOENT' })
  assert.equal(await invoke(event, 'open'), true)
  await dispatch('hide')
  await dispatch('show', rect)
  await enableAfterSignIn(target)
  await assert.rejects(readFile(join(target, 'installed')), { code: 'ENOENT' })
  assert.equal(await invoke(event, 'open'), true)
  await dispatch('hide')
  change({ state: 'signed-out', issuer: 'https://another.example.org' })
  change({ state: 'authorizing' })
  await dispatch('show', rect)
  assert.deepEqual(await invoke(event, 'get'), { state: 'authorizing' })
  change({ state: 'connected', account: { id: 14, username: 'next' } })
  await enableAfterSignIn(target)
  assert.equal(await readFile(join(target, 'installed'), 'utf8'), '')
  await assert.rejects(readFile(join(target, 'data', 'guest-project.json')), { code: 'ENOENT' })
  assert.deepEqual(await invoke(event, 'refresh'), { state: 'signed-out' })
  assert.equal(calls, 0)
})

test('Flow limits account IPC to its local main page, including after an asynchronous refresh', async t => {
  const { account, cloudIdentity, locale, change } = accountFixture()
  const pending = Promise.withResolvers()
  let calls = 0
  account.refresh = () => { calls++; return pending.promise }
  const { bundle, dispatch, created } = await fixture(t, { account, cloudIdentity, locale, onOpenAccount: () => true })
  await bundle()
  await dispatch('install')
  await dispatch('show', rect)
  const [view] = created
  const { webContents: sender } = view
  const event = { sender, senderFrame: sender.mainFrame }
  const invoke = view.handlers.get('flow:account')
  const hidden = { state: 'signed-out' }
  assert.deepEqual(await invoke({ ...event, senderFrame: { url: view.url } }, 'get'), hidden)
  assert.deepEqual(await invoke({ ...event, sender: {} }, 'refresh'), hidden)
  const requests = [invoke(event, 'refresh'), invoke(event, 'refresh')]
  assert.equal(calls, 1)
  sender.mainFrame.url = view.url.replace('/?', '/asset.html?')
  assert.equal(await invoke(event, 'open'), false)
  change({ state: 'expired' })
  assert.equal(view.messages.length, 1)
  pending.resolve()
  assert.deepEqual(await Promise.all(requests), [hidden, hidden])
  sender.mainFrame.url = view.url
  change({ state: 'connected' })
  account.refresh = async () => { throw new Error('network') }
  assert.deepEqual(await invoke(event, 'refresh'), { state: 'unavailable' })
  await dispatch('stop')
  assert.deepEqual(await invoke(event, 'get'), hidden)
})

test('MoMo Flow restarts the service after changing mode and isolates device and site sessions', async t => {
  const adminPath = '/' + 'a'.repeat(32)
  const modes = ['local', 'remote', 'multiTenant']
  const exits = []
  const { account, cloudIdentity } = accountFixture()
  const { bundle, dispatch, created, views, changes } = await fixture(t, {
    account, cloudIdentity,
    launch: async () => {
      const { promise, resolve } = Promise.withResolvers()
      const mode = modes[exits.length]
      exits.push(resolve)
      return { origin: 'http://127.0.0.1:48921', mode, adminPath, credential: 'test', finished: promise, stop: resolve }
    },
  })
  await bundle()
  await dispatch('install')
  await dispatch('show', rect)
  exits[0]({ code: 99 })
  await t.waitFor(() => assert.equal(created.length, 2))
  assert.equal(created[0].closed, true)
  assert.equal(created[1].url, 'http://127.0.0.1:48921/?desktop=1&remote=1')
  assert.equal(created[1].handlers.has('flow:account'), false)
  assert.deepEqual(created[1].options.webPreferences.additionalArguments, [])
  assert.deepEqual(created[1].messages, [])
  assert.notEqual(created[1].options.webPreferences.partition, 'test-flow')
  assert.equal(views.size, 1)
  await dispatch('hide')
  exits[1]({ code: 99 })
  await t.waitFor(() => assert.equal(exits.length, 3))
  assert.equal(views.size, 0)
  await dispatch('show', rect)
  const site = created[2]
  assert.equal(site.url, 'http://127.0.0.1:48921' + adminPath)
  assert.equal(site.options.webPreferences.preload, undefined)
  assert.equal(site.handlers.size, 0)
  assert.deepEqual(site.messages, [])
  site.onRequest({ url: site.url, webContentsId: 3, requestHeaders: {} }, reply => assert.deepEqual(reply.requestHeaders, {}))
  assert.equal(changes.some(state => state.error), false)
})

test('a late Flow startup cannot cover the next tool, and a crashed view can reopen', async t => {
  const loading = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { bundle, dispatch, views, created, services } = await fixture(t, {
    configureSession: () => { loading.resolve(); return resume.promise },
  })
  await bundle()
  await dispatch('install')
  const opening = dispatch('show', rect)
  await loading.promise
  await dispatch('hide')
  resume.resolve()
  await opening
  assert.equal(views.size, 0)
  await dispatch('show', rect)
  created[0].webContents.emit('render-process-gone')
  assert.equal((await dispatch('status')).error, 'view')
  assert.equal((await dispatch('show', rect)).state, 'running')
  assert.equal(created.length, 2)
  assert.equal(services.length, 1)
})

test('disabling Flow aborts an in-flight open and drops queued placement requests', async t => {
  const started = Promise.withResolvers()
  let launches = 0
  const { bundle, dispatch, created } = await fixture(t, {
    async launch(_root, _runtime, signal) {
      launches++
      started.resolve()
      await once(signal, 'abort')
      signal.throwIfAborted()
    },
  })
  await bundle()
  await dispatch('install')
  const opening = dispatch('show', rect)
  await started.promise
  const earlier = dispatch('show', rect)
  const disabling = dispatch('disable')
  const later = dispatch('show', rect)
  await Promise.all([opening, earlier, disabling, later])
  assert.deepEqual(await dispatch('status'), { installed: true, enabled: false, state: 'disabled' })
  assert.equal(launches, 1)
  assert.equal(created.length, 0)
})

test('MoMo Flow native actions only reveal managed and chosen project paths while the plugin is visible', async t => {
  const revealed = []
  let canceled = true
  const { bundle, root, dispatch, services } = await fixture(t, {
    dialog: { showOpenDialog: async (owner, options) => {
      assert.equal(owner.isDestroyed(), false)
      assert.deepEqual(options.properties, ['openDirectory', 'createDirectory'])
      return { canceled, filePaths: [join(root, 'project')] }
    } },
    shell: { showItemInFolder: path => revealed.push(path) },
  })
  await mkdir(join(root, 'project'))
  await bundle()
  await dispatch('install')
  await dispatch('show', rect)
  const { invokeDesktop } = services[0]
  assert.equal(await invokeDesktop('selectDirectory'), null)
  canceled = false
  await assert.rejects(invokeDesktop('reveal', join(root, 'project')), /Choose the project/)
  const project = await invokeDesktop('selectDirectory')
  await invokeDesktop('reveal', project)
  await assert.rejects(invokeDesktop('reveal', join(project, '..', 'installed')), /Choose the project/)
  await dispatch('hide')
  await assert.rejects(invokeDesktop('selectDirectory'), /Open MoMo Flow/)
  await assert.rejects(invokeDesktop('reveal', project), /Open MoMo Flow/)
  assert.deepEqual(revealed, [project])
})

test('Toonflow desktop transport requires its process credential and rejects browser origins', async t => {
  const calls = []
  const bridge = await createToonflowDesktop({ credential: 'mock-process-credential', invoke: async (...args) => {
    calls.push(args)
    return 'chosen-folder'
  } })
  t.after(() => bridge.close())
  const options = {
    method: 'POST', headers: { authorization: 'Bearer mock-process-credential', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'selectDirectory', args: [] }),
  }
  assert.equal((await fetch(bridge.origin, { ...options, headers: { 'content-type': 'application/json' } })).status, 403)
  assert.equal((await fetch(bridge.origin, { ...options, headers: { ...options.headers, origin: 'https://example.com' } })).status, 403)
  assert.equal((await fetch(bridge.origin + '/other', options)).status, 403)
  assert.deepEqual(calls, [])
  const result = await fetch(bridge.origin, options)
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { value: 'chosen-folder' })
  assert.deepEqual(calls, [['selectDirectory']])
})
