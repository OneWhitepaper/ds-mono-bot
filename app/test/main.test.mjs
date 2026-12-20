// The main process of the app: the window hides instead of closing, the tray is the way
// back to it, and a window that is gone for good is built anew and talks to the Host that
// runs. The Electron parts are test doubles: no display, no DSH, no data of the user.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { paths, session, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, startState, startWindows, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => { await startApp() })

test('the app starts with a window and a tray', async () => {
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  assert.equal(state.tray.tooltip, 'MoMo bot')
  assert.equal(state.quits, 0, 'the app goes on')
})

test('the mac Host receives the MoMo helper bundle and private persistent home', { skip: process.platform !== 'darwin' }, async () => {
  await waitFor(() => hostState.envs.some(env => env.DS_BOT_APP === '1'), 'start the app Host')
  const env = hostState.envs.find(env => env.DS_BOT_APP === '1')
  assert.equal(env.DS_BOT_MOMO_COMPUTER_BUNDLE, join(paths.resources, 'momo-computer-use', 'MoMo Computer Use.app'))
  assert.equal(env.DS_BOT_COMPUTER_HELPER_HOME, join(paths.userData, 'computer-use'))
})

test('places saved before the free space at the start was kept keep it from this start on', async () => {
  const saved = () => JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8'))
  await waitFor(() => saved().freeAtStart > 0, 'keep the free space of the data\'s drive')
  // Kept from now on: this start shows no place line.
  assert.ok(startWindows()[0].webContents.sent.every(([channel, snapshot]) => channel !== 'ds-bot:start-state' || snapshot.place === undefined))
})

test('the first window trades the launch URL for the Host\'s cookie', async () => {
  const win = window()
  hostState.release()
  await waitFor(() => win.loaded.some(url => url.includes('token=')), 'reach the Host')
  assert.equal(win.loaded.filter(url => url.includes('token=')).length, 1, 'the token is used once')
  assert.equal(state.cookies.length, 1, 'the Host left a cookie for its address')
  // The team view is ready: the start window hands over to the team window.
  await handOff()
})

test('only the team window can ask for a plugin archive or source folder', async () => {
  hostState.release()
  await waitFor(() => window()?.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'load the team view')
  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const pick = state.ipc.get('ds-bot:plugin-pick-source')
  assert.equal(typeof pick, 'function')
  const beforePicks = state.pickers.length
  await assert.rejects(pick({ ...event, senderFrame: { url: win.url } }, 'archive'), /unknown page/)
  await assert.rejects(pick(event, 'save'), /invalid plugin source/i)
  assert.equal(state.pickers.length, beforePicks)
  const path = join(paths.downloads, 'fixture with spaces.tgz')
  writeFileSync(path, '')
  state.openAnswer = { canceled: false, filePaths: [path] }
  try {
    assert.equal(await pick(event, 'archive'), path)
    assert.equal(state.pickers.at(-1).mode, 'file')
    const nonArchive = join(paths.downloads, 'not-a-package.txt')
    writeFileSync(nonArchive, '')
    state.openAnswer = { canceled: false, filePaths: [nonArchive] }
    await assert.rejects(pick(event, 'archive'), /\.tgz/)
    state.openAnswer = { canceled: false, filePaths: [paths.downloads] }
    assert.equal(await pick(event, 'folder'), paths.downloads)
    assert.equal(state.pickers.at(-1).mode, 'folder')
    state.openAnswer = { canceled: true }
    assert.equal(await pick(event, 'archive'), undefined)
  } finally { delete state.openAnswer }
})

test('only the team page can choose a workspace folder, and cancellation changes nothing', async () => {
  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const pick = state.ipc.get('ds-bot:workspace-pick-folder')
  assert.equal(typeof pick, 'function')
  const beforePicks = state.pickers.length
  await assert.rejects(pick({ ...event, senderFrame: { url: win.url } }), /unknown page/)
  await assert.rejects(pick({ ...event, sender: startWindows()[0].webContents }), /unknown page/)
  const trustedUrl = event.senderFrame.url
  event.senderFrame.url = 'https://example.invalid/'
  try { await assert.rejects(pick(event), /unknown page/) }
  finally { event.senderFrame.url = trustedUrl }
  assert.equal(state.pickers.length, beforePicks, 'an untrusted caller cannot open the picker')

  const path = join(paths.downloads, 'project with spaces')
  state.openAnswer = { canceled: false, filePaths: [path] }
  try {
    assert.equal(await pick(event), path)
    assert.equal(state.pickers.at(-1).mode, 'folder')
    assert.equal(state.pickers.at(-1).title, 'Choose a project workspace folder')
    state.openAnswer = { canceled: true }
    assert.equal(await pick(event), undefined)
  } finally { delete state.openAnswer }
})

test('the preload exposes workspace folder selection only to its own team page', async () => {
  const source = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:43117'
  const load = pageOrigin => {
    const exposed = {}
    const calls = []
    runInNewContext(source, {
      process: { argv: ['electron', `--ds-bot-origin=${origin}`] },
      location: { origin: pageOrigin, href: `${pageOrigin}/` },
      document: { readyState: 'loading' },
      window: { addEventListener() {} },
      require: () => ({
        contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value } },
        ipcRenderer: { on() {}, invoke: async (...args) => { calls.push(args); return '/picked/project' } },
      }),
    })
    return { exposed, calls }
  }
  const own = load(origin)
  assert.equal(await own.exposed.dsBotApp.pickWorkspaceFolder(), '/picked/project')
  assert.deepEqual(own.calls, [['ds-bot:workspace-pick-folder']])
  assert.equal(load('https://example.invalid').exposed.dsBotApp, undefined)
})

test('the preload gives the ComfyUI handoff only to its own team page and supports unsubscribe', () => {
  const source = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:43117'
  const handlers = new Map()
  const exposed = {}
  const ipcRenderer = {
    on(channel, handler) { handlers.set(channel, handler) },
    removeListener(channel, handler) { if (handlers.get(channel) === handler) handlers.delete(channel) },
  }
  runInNewContext(source, {
    process: { argv: ['electron', '--ds-bot-origin=' + origin] },
    location: { origin, href: origin + '/' },
    document: { readyState: 'loading' },
    window: { addEventListener() {} },
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value } },
      ipcRenderer,
    }),
  })

  const received = []
  const unsubscribe = exposed.dsBotApp.onComfyEditorHandoff(selection => received.push(selection))
  const channel = 'ds-bot:comfy-editor-handoff'
  assert.equal(handlers.has(channel), true)
  handlers.get(channel)({}, { instanceId: 'local', workflowPath: 'workflows/catalog.json' })
  handlers.get(channel)({}, { instanceId: 'local', workflowPath: null })
  handlers.get(channel)({}, { instanceId: 'local' })
  handlers.get(channel)({}, { workflowPath: null })
  assert.deepEqual(received, [
    { instanceId: 'local', workflowPath: 'workflows/catalog.json' },
    { instanceId: 'local', workflowPath: null },
  ])
  unsubscribe()
  assert.equal(handlers.has(channel), false)
})

test('only the owning team frame can request the embedded ComfyUI canvas', async () => {
  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const canvas = state.ipc.get('ds-bot:comfy-editor-canvas')
  assert.throws(() => canvas({ ...event, senderFrame: { url: win.url } }, { operation: 'read' }), /unknown page/u)
  assert.deepEqual(await canvas(event, { operation: 'read', instanceId: 'unknown' }), { error: 'unavailable' })
})

test('a window that is gone for good is built anew and talks to the same Host', async () => {
  const first = window()
  first.destroy()
  trayMenu()[0].click()
  await waitFor(() => teamWindows().length === 2, 'build a new window')
  const second = window()
  await waitFor(() => second.loaded.some(url => url.startsWith('http://127.0.0.1:')), 'reach the Host')
  assert.equal(second.loaded.filter(url => url.includes('token=')).length, 0, 'the token is not used again')
  assert.equal(hostState.starts, 1, 'no second Host was started')

  second.webContents.mainFrame.url = second.url
  const details = { requestingUrl: second.url, isMainFrame: true, securityOrigin: new URL(second.url).origin, mediaTypes: ['audio'] }
  const request = contents => new Promise(resolve => session.defaultSession.requestPermission(contents, 'media', resolve, details))
  assert.equal(await request(first.webContents), false, 'the old window cannot use media')
  assert.equal(await request(second.webContents), true, 'the session policy recognizes the replacement team window')
})

test('closing the window hides it; the app goes on', async () => {
  const win = window()
  win.close()
  await waitFor(() => win.visible === false, 'hide the window')
  assert.equal(win.isDestroyed(), false, 'the window is there')
  assert.equal(state.quits, 0, 'the app goes on')
  assert.equal(hostState.stops, 0, 'the Host goes on')
  assert.equal(state.dialogs.length, 0, 'the notice was answered already')
})

test('the tray opens the window again', async () => {
  const win = window()
  trayMenu()[0].click()
  await waitFor(() => win.visible === true, 'show the window')
  assert.equal(win.focused > 0, true, 'the window has the focus')
})

test('saving a generated image starts in the Host-resolved workspace and writes to the chosen file', async () => {
  const win = window()
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const workspace = realpathSync(mkdtempSync(join(paths.root, 'image-workspace-')))
  const chosen = join(workspace, 'selected-image.png')
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3u8AAAAASUVORK5CYII=', 'base64')
  const requests = []
  const previous = [hostState.onSend, state.openAnswer]
  hostState.onSend = (request, reply) => {
    if (request?.type !== 'ds-bot:workspace-resolve-target') return
    requests.push(request)
    reply({
      type: 'ds-bot:workspace-resolve-target-response', id: request.id,
      result: { root: workspace, target: workspace, dir: workspace, isDirectory: true },
    })
  }
  state.openAnswer = { canceled: false, filePaths: [chosen] }
  try {
    const save = state.ipc.get('ds-bot:save-image')
    const saved = await save(event, bytes.toString('base64'), 'workspace-reference.png', { sessionId: 'active-part', botId: 'bot' })
    assert.deepEqual(requests.map(({ sessionId, botId, path }) => ({ sessionId, botId, path })), [{ sessionId: 'active-part', botId: 'bot', path: '' }])
    const { mode, start, name } = state.pickers.at(-1)
    assert.deepEqual({ mode, start, name }, { mode: 'save', start: workspace, name: 'workspace-reference.png' })
    assert.deepEqual(saved, { ok: true, path: chosen })
    assert.deepEqual(readFileSync(chosen), bytes)
  } finally {
    ;[hostState.onSend, state.openAnswer] = previous
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('open-in-app and start-drag delegate containment to the Host IPC even after renderer spoofs team-workspace to /', async () => {
  const win = window()
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  // Renderer spoofs `places.workspace` to root `/`.
  state.ipc.get('ds-bot:team-workspace')(event, '/')

  const hostRequests = []
  hostState.onSend = (msg, reply) => {
    if (msg?.type !== 'ds-bot:workspace-resolve-target') return
    hostRequests.push(msg)
    if (msg.path === 'ok.txt') {
      reply({
        type: 'ds-bot:workspace-resolve-target-response',
        id: msg.id,
        result: { root: '/real-ws', target: '/real-ws/ok.txt', dir: '/real-ws', isDirectory: false },
      })
      return
    }
    reply({
      type: 'ds-bot:workspace-resolve-target-response',
      id: msg.id,
      error: { message: 'Path is outside the active workspace', code: 'bot/refused' },
    })
  }
  try {
    // 1. Spoofed open-in-app-open to `/etc/hosts` MUST route to Host and reject, and `botId` MUST be preserved.
    const listRes = await state.ipc.get('ds-bot:open-in-app-list')(event, { sessionId: 'b1', botId: 'member-1', path: '' })
    assert.ok(hostRequests.some(r => r.sessionId === 'b1' && r.botId === 'member-1'), 'open-in-app-list must forward botId to Host IPC')
    const anyAppId = listRes.apps[0]?.id ?? 'finder'
    await assert.rejects(
      () => state.ipc.get('ds-bot:open-in-app-open')(event, anyAppId, { sessionId: '', path: '/etc/hosts', dirPath: '/' }),
      /outside the active workspace/i,
    )
    assert.ok(hostRequests.some(r => r.path === '/etc/hosts'), 'open-in-app-open must ask Host over private IPC')

    // 2. Spoofed start-drag to `/etc/hosts` MUST NOT start native drag; Host-approved target DOES start drag with Host canonical path.
    win.webContents.drags.length = 0
    state.ipc.get('ds-bot:start-drag')(event, { sessionId: '', path: '/etc/hosts' })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(win.webContents.drags.length, 0, 'start-drag must refuse Host-rejected path even after team-workspace spoof')

    state.ipc.get('ds-bot:start-drag')(event, { sessionId: 'b1', path: 'ok.txt' })
    await waitFor(() => win.webContents.drags.length === 1, 'start-drag invokes webContents.startDrag with Host canonical path')
    assert.equal(win.webContents.drags[0].file, '/real-ws/ok.txt')

    // 3. When workspace is an ancestor of `userData` (e.g. `$HOME`), files outside `userData` MUST be allowed,
    //    while files inside `userData` and directory targets enclosing `userData` MUST still be rejected.
    // The Host replies with canonical (realpath) targets, so the fixture must too: on macOS the
    // temp folder lives under the `/var` -> `/private/var` symlink.
    const ancestorRoot = realpathSync(paths.root) // parent of `paths.userData`
    const realUserData = realpathSync(paths.userData)
    const siblingFile = join(ancestorRoot, 'home-note.txt')
    const insideUserData = join(realUserData, 'locations.json')
    // An app id that is never installed: the guard must reject before app lookup, and a broken
    // guard then fails with "not installed" instead of launching a real app on the test machine.
    const neverInstalled = 'ds-bot-test-never-installed'
    hostState.onSend = (msg, reply) => {
      if (msg?.type !== 'ds-bot:workspace-resolve-target') return
      if (msg.path === 'home-note.txt') {
        reply({
          type: 'ds-bot:workspace-resolve-target-response',
          id: msg.id,
          result: { root: ancestorRoot, target: siblingFile, dir: ancestorRoot, isDirectory: false },
        })
        return
      }
      if (msg.path === 'inside-ud') {
        reply({
          type: 'ds-bot:workspace-resolve-target-response',
          id: msg.id,
          result: { root: ancestorRoot, target: insideUserData, dir: realUserData, isDirectory: false },
        })
        return
      }
      if (msg.path === '') {
        reply({
          type: 'ds-bot:workspace-resolve-target-response',
          id: msg.id,
          result: { root: ancestorRoot, target: ancestorRoot, dir: ancestorRoot, isDirectory: true },
        })
      }
    }
    win.webContents.drags.length = 0
    state.ipc.get('ds-bot:start-drag')(event, { sessionId: 'b1', path: 'home-note.txt' })
    await waitFor(() => win.webContents.drags.length === 1, 'file in ancestor of userData ($HOME) must be allowed for drag/open')
    assert.equal(win.webContents.drags[0].file, siblingFile)

    await assert.rejects(
      () => state.ipc.get('ds-bot:open-in-app-open')(event, neverInstalled, { sessionId: 'b1', path: 'inside-ud' }),
      /protected data/i,
    )
    await assert.rejects(
      () => state.ipc.get('ds-bot:open-in-app-open')(event, neverInstalled, { sessionId: 'b1', path: '' }),
      /protected data/i,
    )
  } finally {
    hostState.onSend = null
  }
})

test('a runtime Host crash forgets the dead host before Retry so tray Open does not reconnect to it', async () => {
  const current = window()
  const beforeCount = teamWindows().length
  hostState.crash(new Error('The DSH Host stopped (exit null, signal SIGKILL)'))
  await waitFor(() => startState()?.view === 'failed', 'show the runtime failure page')
  assert.equal(startState().failure.reason, 'engine')
  assert.equal(startState().failure.running, true)
  assert.equal(startState().phase, 'engine')
  assert.deepEqual(startState().done, ['data'])
  assert.equal(current.visible, false, 'the team window hides on runtime stop')
  // Destroy the hidden team window and click tray Open before clicking Retry:
  // forgetHost() cleared bootstrap/hostReady immediately in fail(), so no new
  // team window is rebuilt or connected against the dead Host.
  current.destroy()
  trayMenu()[0].click()
  await new Promise(resolve => { setTimeout(resolve, 50) })
  assert.equal(teamWindows().length, beforeCount, 'must not rebuild a team window against a dead Host')
})

test('the tray quit ends the app and stops the Host', async () => {
  trayMenu().at(-1).click()
  await waitFor(() => state.quits > 0, 'end the app')
  await waitFor(() => hostState.stops === 1, 'stop the Host')
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
