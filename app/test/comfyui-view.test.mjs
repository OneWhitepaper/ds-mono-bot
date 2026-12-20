import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { ComfyEditorView, resolveComfyEditor } from '../src/comfyui-view.mjs'
import { editorHeaderLayout } from '../src/comfyui-header.mjs'

const appOrigin = 'http://127.0.0.1:1199'
const editorOrigin = 'http://127.0.0.1:8188'
const bounds = { x: 20, y: 10, width: 1000, height: 500 }
const request = { instanceId: 'managed', bounds }
const deferred = () => Promise.withResolvers()

function fixture(resolveTarget = async () => new URL(editorOrigin), onOpenAccount, onHandoff, onAgentToggle) {
  const views = []
  const links = []
  const window = {
    contentView: {
      addChildView: view => views.push(view),
      removeChildView: view => views.splice(views.indexOf(view), 1),
    },
    webContents: { getZoomFactor: () => 2, focus() {} },
    getContentSize: () => [1200, 600],
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
  }
  const errors = []
  class View {
    constructor(options) {
      const contents = new EventEmitter()
      contents.ipc = new EventEmitter()
      contents.mainFrame = { get url() { return contents.url } }
      contents.session = {
        setPermissionCheckHandler(check) { this.checkPermission = check },
        setPermissionRequestHandler(check) { this.requestPermission = check },
      }
      contents.loadURL = async url => { contents.url = url }
      contents.getURL = () => contents.url
      contents.scripts = []
      contents.executeJavaScript = async script => contents.scripts.push(script)
      contents.setWindowOpenHandler = handler => { contents.open = handler }
      contents.isDestroyed = () => Boolean(contents.closed)
      contents.isFocused = () => true
      contents.close = () => { contents.closed = true }
      contents.setIgnoreMenuShortcuts = value => { contents.ignoreMenuShortcuts = value }
      this.webContents = contents
      this.options = options
    }
    setVisible(value) { this.visible = value }
    getVisible() { return this.visible }
    setBounds(value) { this.bounds = value }
  }
  const editor = new ComfyEditorView({
    window, WebContentsView: View, appOrigin, profileKey: 'guest',
    resolveTarget, onOpenAccount, onHandoff, onAgentToggle, onError: error => errors.push(error), openInBrowser: url => links.push(url),
  })
  return { window, editor, views, errors, links }
}

test('loads the registered editor through the owner session and verifies its origin', async () => {
  const replies = { instanceId: 'managed', url: editorOrigin, generation: 'engine-1' }
  const window = { webContents: { session: { async fetch(url, options) {
    assert.equal(url, appOrigin + '/api/momo-comfyui')
    assert.equal(options.credentials, 'include')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.origin, appOrigin)
    assert.deepEqual(JSON.parse(options.body), { action: 'editorTarget', instanceId: 'managed' })
    return Response.json({ data: replies })
  } } } }
  const signal = new AbortController().signal
  const resolved = await resolveComfyEditor(window, appOrigin, 'managed', signal)
  assert.equal(resolved.origin, editorOrigin)
  assert.equal(resolved.generation, 'engine-1')
  replies.url = appOrigin
  await assert.rejects(resolveComfyEditor(window, appOrigin, 'managed', signal), /Invalid local ComfyUI address/u)
  replies.url = 'https://example.com/'
  await assert.rejects(resolveComfyEditor(window, appOrigin, 'managed', signal), /Invalid local ComfyUI address/u)
  replies.instanceId = 'unrelated'
  await assert.rejects(resolveComfyEditor(window, appOrigin, 'managed', signal), /Could not open/u)
})

test('chat can inspect only the matching managed tab after navigation, with no hidden edit access', async () => {
  const target = { address: editorOrigin, generation: 'session-1' }
  const loading = deferred()
  const { editor, views } = fixture(() => loading.promise, undefined, undefined, () => {})
  assert.deepEqual(await editor.managedWorkflow(target), { status: 'editor_not_open' })
  const opening = editor.show(request)
  assert.deepEqual(await editor.managedWorkflow(target), { status: 'editor_loading' })
  loading.resolve({ origin: editorOrigin, href: editorOrigin, generation: target.generation })
  await opening
  const contents = views[0].webContents
  const active = { name: 'Studio', path: 'workflows/Studio.json', modified: true, temporary: false, nodeCount: 5 }
  contents.executeJavaScript = async script => {
    assert.ok(script.endsWith('"overview",null)'))
    return { ...active, widgets: ['private'] }
  }
  assert.deepEqual(await editor.canvas('managed', 'overview'), { error: 'invalid' })
  editor.hide()
  assert.deepEqual(await editor.managedWorkflow(target), active)
  assert.deepEqual(await editor.canvas('managed', 'read'), { error: 'unavailable' })
  assert.deepEqual(await editor.canvas('managed', 'apply', {}), { error: 'unavailable' })
  assert.equal(await editor.managedWorkflow({ ...target, generation: 'session-2' }), null)
  assert.equal(await editor.managedWorkflow({ ...target, address: appOrigin }), null)
  contents.url = appOrigin
  assert.equal(await editor.managedWorkflow(target), null)
  contents.url = editorOrigin
  const delayed = deferred()
  contents.executeJavaScript = () => delayed.promise
  const pending = editor.managedWorkflow(target)
  await editor.show({ ...request, instanceId: 'external' })
  delayed.resolve(active)
  assert.equal(await pending, null)
  assert.deepEqual(await editor.managedWorkflow(target), { status: 'editor_not_open' })
})

test('preserves the official page across navigation and temporarily hides it for app dialogs', async () => {
  let resolutions = 0
  const { editor, views } = fixture(async () => { resolutions++; return new URL(editorOrigin) })
  assert.equal(await editor.show(request), true)
  assert.equal(views.length, 1)
  const view = views[0]
  const contents = view.webContents
  assert.equal(contents.url, editorOrigin + '/')
  assert.equal(view.visible, true)
  assert.deepEqual(view.bounds, { x: 40, y: 20, width: 1160, height: 580 })
  editor.hide()
  assert.equal(view.visible, false)
  assert.equal(contents.isDestroyed(), false)
  editor.cover(true)
  assert.equal(await editor.show(request), true)
  assert.equal(view.visible, false)
  editor.cover(false)
  assert.equal(view.visible, true)
  assert.equal(views[0], view)
  assert.equal(resolutions, 1)
  editor.invalidate('another')
  assert.equal(views.length, 1)
  editor.invalidate('managed')
  assert.equal(views.length, 0)
  assert.equal(contents.isDestroyed(), true)
})

test('does not uncover an editor that finishes loading after MoMo navigated away', async () => {
  const target = deferred()
  const { editor, views } = fixture(() => target.promise)
  const opened = editor.show(request)
  editor.hide()
  target.resolve(new URL(editorOrigin))
  assert.equal(await opened, false)
  assert.equal(views.length, 1)
  assert.equal(views[0].visible, false)
  assert.equal(await editor.show(request), true)
  assert.equal(views.length, 1)
  assert.equal(views[0].visible, true)
})

test('updates editor colors in place and reapplies them only on a registered origin', async () => {
  const { editor, views } = fixture()
  const appearance = {
    scheme: 'light', main: '#ffffff', sidebar: '#eeeeee', card: '#fafafa',
    ink: '#171717', muted: 'color(srgb 0.09 0.09 0.09 / 0.6)', line: 'rgba(23, 23, 23, .15)',
    accent: '#171717', accentInk: '#ffffff',
    header: 'color(srgb 0.88 0.88 0.88)', headerLine: 'rgba(23, 23, 23, .08)',
    headerHover: 'rgba(119, 119, 119, .09)', headerActive: 'rgba(119, 119, 119, .17)', headerRadius: 12,
  }
  assert.equal(await editor.show({ ...request, appearance }), true)
  const { webContents: contents } = views[0]
  assert.match(contents.scripts[0], /"scheme":"light"/u)
  assert.ok(contents.scripts[0].includes(`"header":"${appearance.header}"`))
  assert.ok(contents.scripts[0].includes('"headerRadius":12'))

  await editor.show({ ...request, bounds: { ...bounds, height: 400 }, appearance })
  await editor.show({ ...request, appearance: { ...appearance, main: 'red; display: none' } })
  await editor.show({ ...request, appearance: { ...appearance, headerHover: 'red; display: none' } })
  await editor.show({ ...request, appearance: { ...appearance, headerRadius: '10px' } })
  assert.equal(contents.scripts.length, 1)

  const dark = { ...appearance, scheme: 'dark', main: '#171717', header: '#212121' }
  await editor.show({ ...request, appearance: dark })
  assert.match(contents.scripts[1], /"scheme":"dark","main":"#171717"/u)
  assert.equal(views[0].webContents, contents)
  contents.url = appOrigin
  contents.emit('did-finish-load')
  assert.equal(contents.scripts.length, 2)
  contents.url = editorOrigin
  contents.emit('did-finish-load')
  assert.match(contents.scripts[2], /momo-comfyui-header/u)
  assert.ok(contents.scripts[2].endsWith(contents.scripts[1]))
})

test('reserves the native caption at each edge of the shared editor bar', () => {
  const rect = { x: 52, y: 0, width: 800 }
  const header = { height: 52, left: 0, right: 0, draggable: false }
  assert.deepEqual(editorHeaderLayout('darwin', false, rect, 852), { ...header, left: 36, draggable: true })
  assert.deepEqual(editorHeaderLayout('darwin', false, { ...rect, x: 46 }, 852), { ...header, left: 42, draggable: true })
  assert.deepEqual(editorHeaderLayout('win32', false, rect, 852), { ...header, right: 156, draggable: true })
  assert.deepEqual(editorHeaderLayout('darwin', true, rect, 852), header)
  assert.deepEqual(editorHeaderLayout('linux', false, rect, 852), header)
})

test('opens MoMo account settings only from the active editor top frame', async () => {
  const opened = []
  const { editor, views, window } = fixture(undefined, id => opened.push(id))
  await editor.show({ ...request, accountLabel: 'MoMo 账号' })
  const { webContents: contents, options } = views[0]
  assert.match(options.webPreferences.preload, /comfyui-preload\.cjs$/u)
  assert.match(contents.scripts[0], /"accountLabel":"MoMo 账号"/u)
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const open = (source = event) => contents.ipc.emit('ds-bot:comfy-editor-open-account', source)

  open({ ...event, senderFrame: { url: editorOrigin } })
  open({ ...event, sender: window.webContents })
  contents.url = appOrigin
  open()
  contents.url = editorOrigin
  editor.cover(true)
  open()
  editor.cover(false)
  window.isFocused = () => false
  open()
  window.isFocused = () => true
  editor.hide()
  open()
  assert.deepEqual(opened, [])

  await editor.show({ ...request, accountLabel: 'MoMo account' })
  assert.equal(views[0].webContents, contents)
  assert.match(contents.scripts.at(-1), /"accountLabel":"MoMo account"/u)
  open()
  assert.deepEqual(opened, ['managed'])
  editor.invalidate()
  open()
  assert.deepEqual(opened, ['managed'])
})

test('hands off only a saved workflow path or no path from the current visible editor', async () => {
  const handoffs = []
  const { editor, views, window } = fixture(undefined, undefined, selection => handoffs.push(selection))
  await editor.show({ ...request, handoffLabel: '交给 MoMo' })
  const { webContents: contents, options } = views[0]
  assert.match(options.webPreferences.preload, /comfyui-preload\.cjs$/u)
  assert.match(contents.scripts[0], /"handoffLabel":"交给 MoMo"/u)
  const path = 'workflows/电商/商品图.JSON'
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const handoff = (workflowPath, source = event) => contents.ipc.emit('ds-bot:comfy-editor-handoff', source, workflowPath)

  for (const value of [
    undefined, {}, '/workflows/image.json', 'workflows', 'workflows/.index.json',
    'workflows/../image.json', 'workflows/%2e%2e/image.json', 'workflows/./image.json',
    'workflows//image.json', 'workflows/other\\image.json', 'workflows/abc\n.json',
    'workflows/' + 'x'.repeat(241) + '.json', 'workflows/' + ('x'.repeat(200) + '/').repeat(5) + 'image.json',
  ]) handoff(value)
  handoff(path, { ...event, senderFrame: { url: editorOrigin } })
  handoff(path, { ...event, sender: window.webContents })
  contents.url = appOrigin
  handoff(path)
  contents.url = editorOrigin
  editor.cover(true)
  handoff(path)
  editor.cover(false)
  editor.setWindowHidden(true)
  handoff(path)
  editor.setWindowHidden(false)
  window.isMinimized = () => true
  handoff(path)
  window.isMinimized = () => false
  window.isFocused = () => false
  handoff(path)
  window.isFocused = () => true
  assert.deepEqual(handoffs, [])

  handoff(path)
  handoff(null)
  await editor.show({ ...request, instanceId: 'second' })
  handoff(path)
  assert.deepEqual(handoffs, [
    { instanceId: 'managed', workflowPath: path },
    { instanceId: 'managed', workflowPath: null },
  ])
})

test('the visible current editor can toggle the agent and run only its bounded canvas commands', async () => {
  const toggles = []
  const { editor, views, window } = fixture(undefined, undefined, undefined, id => toggles.push(id))
  await editor.show({ ...request, agentLabel: '智能体' })
  const { webContents: contents } = views[0]
  assert.match(contents.scripts[0], /"agentLabel":"智能体"/u)
  assert.match(contents.scripts[0], /"agentOpen":false/u)
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const toggle = source => contents.ipc.emit('ds-bot:comfy-editor-agent', source)
  toggle({ ...event, senderFrame: { url: editorOrigin } })
  window.isFocused = () => false
  toggle(event)
  window.isFocused = () => true
  editor.cover(true)
  toggle(event)
  assert.deepEqual(await editor.canvas('managed', 'read'), { error: 'unavailable' })
  editor.cover(false)
  assert.deepEqual(toggles, [])
  toggle(event)
  assert.deepEqual(toggles, ['managed'])

  await editor.show({ ...request, agentOpen: true })
  assert.equal(views.length, 1)
  assert.match(contents.scripts.at(-1), /"agentOpen":true/u)
  const parsed = []
  contents.executeJavaScript = async script => {
    parsed.push(script.split('\n').at(-1))
    return { applied: 1 }
  }
  const payload = { revision: 'fixture:revision', changes: [{ nodeId: '1', widget: 'steps', value: 22 }] }
  assert.deepEqual(await editor.canvas('other', 'read'), { error: 'unavailable' })
  assert.deepEqual(await editor.canvas('managed', 'eval'), { error: 'invalid' })
  assert.deepEqual(await editor.canvas('managed', 'apply', { ...payload, revision: '' }), { error: 'invalid' })
  assert.deepEqual(parsed, [])
  assert.deepEqual(await editor.canvas('managed', 'read'), { applied: 1 })
  assert.deepEqual(await editor.canvas('managed', 'apply', payload), { applied: 1 })
  assert.match(parsed[0], /"http:\/\/127\.0\.0\.1:8188","read",null\)/u)
  assert.match(parsed[1], /"apply",\{"revision":"fixture:revision","changes":\[\{"nodeId":"1","widget":"steps","value":22\}\]\}\)/u)
  await editor.show({ ...request, instanceId: 'other' })
  toggle(event)
  assert.deepEqual(toggles, ['managed'])
})

test('the guest preload sends account, agent and saved-workflow actions only for trusted clicks', async () => {
  const source = readFileSync(new URL('../src/comfyui-preload.cjs', import.meta.url), 'utf8')
  const sent = []
  let click
  let savedPath = 'workflows/catalog.json'
  const preload = { isMainFrame: true }
  const sandbox = {
    process: { isMainFrame: false },
    require(name) {
      assert.equal(name, 'electron')
      return {
        ipcRenderer: { send: (...args) => sent.push(args) },
        webFrame: { executeJavaScript: async () => savedPath },
      }
    },
    document: { addEventListener(type, listener, capture) {
      assert.equal(type, 'click')
      assert.equal(capture, true)
      click = listener
    } },
  }
  runInNewContext(source, sandbox)
  assert.equal(click, undefined)
  runInNewContext(source, { ...sandbox, process: preload })
  let stopped = false
  const event = {
    isTrusted: false,
    target: { closest: selector => selector === 'button[data-momo-editor-account]' },
    stopImmediatePropagation: () => { stopped = true },
  }
  await click(event)
  await click({ ...event, isTrusted: true, target: { closest: () => null } })
  assert.deepEqual(sent, [])
  assert.equal(stopped, false)
  await click({ ...event, isTrusted: true })
  assert.equal(stopped, true)
  assert.deepEqual(sent, [['ds-bot:comfy-editor-open-account']])

  const agentClick = { ...event, target: { closest: selector => selector === 'button[data-momo-editor-agent]' } }
  await click(agentClick)
  assert.equal(sent.length, 1)
  await click({ ...agentClick, isTrusted: true })
  assert.deepEqual(sent.at(-1), ['ds-bot:comfy-editor-agent'])

  await click({
    isTrusted: true,
    target: { closest: selector => selector === 'button[data-momo-editor-handoff]' },
    stopImmediatePropagation() {},
  })
  assert.deepEqual(sent.at(-1), ['ds-bot:comfy-editor-handoff', 'workflows/catalog.json'])

  savedPath = null
  await click({
    isTrusted: true,
    target: { closest: selector => selector === 'button[data-momo-editor-handoff]' },
    stopImmediatePropagation() {},
  })
  assert.deepEqual(sent.at(-1), ['ds-bot:comfy-editor-handoff', null])
})

test('rejects oversize and untrusted navigation without granting the editor a MoMo bridge', async () => {
  const { editor, views, links, errors } = fixture()
  await assert.rejects(editor.show({ ...request, instanceId: 'http://example.com' }), /Invalid ComfyUI instance/u)
  assert.equal(await editor.show({ ...request, bounds: { ...bounds, width: Infinity } }), false)
  assert.equal(await editor.show(request), true)
  const view = views[0]
  const contents = view.webContents
  const prefs = view.options.webPreferences
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.preload, undefined)
  assert.match(prefs.partition, /^persist:comfyui-[a-f0-9]{64}$/u)
  const navigate = (name, url, isMainFrame = true) => {
    let prevented = false
    contents.emit(name, { url, isMainFrame, preventDefault: () => { prevented = true } })
    return prevented
  }
  assert.equal(navigate('will-frame-navigate', editorOrigin + '/edit'), false)
  assert.equal(navigate('will-frame-navigate', appOrigin + '/', false), true)
  assert.equal(navigate('will-redirect', 'file:///tmp/'), true)
  assert.deepEqual(contents.open({ url: 'https://docs.comfy.org/' }), { action: 'deny' })
  assert.deepEqual(links, ['https://docs.comfy.org/'])
  assert.equal(contents.session.checkPermission(contents, 'clipboard-read', editorOrigin, { isMainFrame: true }), true)
  assert.equal(contents.session.checkPermission(contents, 'clipboard-read', appOrigin, { isMainFrame: true }), false)
  assert.equal(contents.session.checkPermission(contents, 'geolocation', editorOrigin, { isMainFrame: true }), false)
  contents.emit('before-input-event', {}, { meta: true, code: 'KeyW' })
  assert.equal(contents.ignoreMenuShortcuts, true)
  contents.emit('before-input-event', {}, { meta: true, code: 'KeyQ' })
  assert.equal(contents.ignoreMenuShortcuts, false)
  contents.emit('render-process-gone', {}, { reason: 'crashed' })
  assert.equal(errors[0].instanceId, 'managed')
  assert.equal(views.length, 0)
  assert.equal(await editor.show(request), true)
})

test('reports current load failures and allows a retry after closing the pane', async () => {
  const failed = deferred()
  let openings = 0
  const { editor } = fixture(async () => {
    if (++openings === 1) return failed.promise
    if (openings === 2) throw new Error('not ready yet')
    return new URL(editorOrigin)
  })
  const opening = editor.show(request)
  editor.hide()
  failed.reject(new Error('unavailable'))
  assert.equal(await opening, false)
  await assert.rejects(editor.show(request), /not ready yet/u)
  assert.equal(await editor.show(request), true)
})
