import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const stubs = {
  'cells.js': 'export const workPhrase = () => ""\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'ui-api.js': 'export const openFeed = () => () => {}\n',
}

const entryCode = `
  export { createTeam } from './ui/src/team.js'
  export { MAIN_PANEL_SLOT, slots } from './ui/src/slots.js'
  export { watchEmbeddedPanel } from './ui/src/embedded-panel.js'
  export { matchGlobalShortcut } from './ui/src/shortcuts.js'
  export { closeActiveSurface, reloadActiveSurface } from './ui/src/surface-shortcuts.js'
  export { paintMode } from './ui/src/mode.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'team-browser-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /(src\/client\/(cells|api)|ui\/src\/api)\.js$|^\.\/(cells|api)\.js$/ }, (args) => {
        const dir = args.resolveDir.replace(/\\/g, '/')
        if (args.path === './api.js' && dir.endsWith('/app/ui/src')) {
          return { path: 'ui-api.js', namespace: 'tb-stub' }
        }
        if ((args.path === './cells.js' || args.path === './api.js') && dir.endsWith('/ds-bot/src/client')) {
          return { path: args.path.slice(2), namespace: 'tb-stub' }
        }
        if (args.path.endsWith('/ds-bot/src/client/cells.js')) return { path: 'cells.js', namespace: 'tb-stub' }
        if (args.path.endsWith('/ds-bot/src/client/api.js')) return { path: 'api.js', namespace: 'tb-stub' }
        if (args.path.endsWith('/app/ui/src/api.js')) return { path: 'ui-api.js', namespace: 'tb-stub' }
        return null
      })
      bundler.onLoad({ filter: /.*/, namespace: 'tb-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = v => JSON.parse(JSON.stringify(v))

function createHarness() {
  const storageMap = new Map()
  let current
  const slot = (make) => {
    const bucket = current.fiber
    const index = bucket.index++
    return bucket.slots[index] ??= make()
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef: initial => slot(() => ({ current: initial })),
    useEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) {
      const cell = slot(() => ({ sub: null }))
      if (cell.sub !== subscribe) {
        cell.stop?.()
        cell.sub = subscribe
        cell.stop = subscribe(() => {})
      }
      return getSnapshot()
    },
  }

  const bodyAttrs = new Set()
  const mediaListeners = new Set()
  const mediaQuery = {
    matches: false,
    addEventListener(name, fn) { if (name === 'change') mediaListeners.add(fn) },
    removeEventListener(name, fn) { if (name === 'change') mediaListeners.delete(fn) },
  }
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __testCall: async () => ({}),
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      throw new Error(`unexpected require ${name}`)
    },
    AbortController,
    URL,
    crypto: globalThis.crypto,
    matchMedia: () => mediaQuery,
    localStorage: {
      getItem: key => storageMap.get(key) ?? null,
      setItem: (key, value) => { storageMap.set(key, String(value)) },
      removeItem: key => { storageMap.delete(key) },
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
      documentElement: { dataset: {} },
      body: {
        append() {},
        toggleAttribute(name, force) {
          const on = force === undefined ? !bodyAttrs.has(name) : Boolean(force)
          if (on) bodyAttrs.add(name)
          else bodyAttrs.delete(name)
          return on
        },
        hasAttribute: name => bodyAttrs.has(name),
      },
      createElement: () => ({ style: {}, dataset: {}, remove() {} }),
    },
    navigator: { language: 'en', platform: 'Linux' },
    console: { error() {}, warn() {}, log() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  const readHook = (hook, selector = v => v) => {
    const inst = { fiber: { slots: [], index: 0 } }
    current = inst
    try {
      return hook(selector)
    } finally {
      current = undefined
      for (const cell of inst.fiber.slots) cell?.stop?.()
    }
  }

  const fireColorScheme = (isDark) => {
    mediaQuery.matches = isDark
    for (const fn of Array.from(mediaListeners)) fn({ matches: isDark })
  }

  return { sandbox, exports: mod.exports, readHook, storageMap, fireColorScheme }
}

function createMockBridge() {
  const log = []
  const listeners = new Set()
  const viewsState = new Map()
  let unsubscribed = 0
  const emit = (change) => {
    for (const listener of Array.from(listeners)) listener(change)
  }
  const bridge = {
    log,
    emit,
    get listenerCount() { return listeners.size },
    get unsubscribed() { return unsubscribed },
    forget: async (key) => { log.push(['forget', key]) },
    views: {
      create: async (botId, tabId, url) => {
        log.push(['create', botId, tabId, url])
        viewsState.set(tabId, { botId, tabId, url: url || '', title: '', loading: false, canGoBack: false, canGoForward: false })
      },
      sync: async (botId) => {
        log.push(['sync', botId])
        return [...viewsState.values()].filter(v => v.botId === botId)
      },
      place: async (tabId, rect, visible) => { log.push(['place', tabId, rect, visible]) },
      navigate: async (botId, tabId, url) => {
        log.push(['navigate', botId, tabId, url])
        const next = { botId, tabId, url, title: `Title:${url}`, loading: false, canGoBack: true, canGoForward: false }
        viewsState.set(tabId, next)
        emit({ type: 'updated', ...next })
      },
      command: async (botId, tabId, cmd) => { log.push(['command', botId, tabId, cmd]) },
      focus: async (botId, tabId) => { log.push(['focus', botId, tabId]) },
      read: async (botId, tabId, script) => {
        log.push(['read', botId, tabId, typeof script === 'string' && script.length > 0])
        return { url: viewsState.get(tabId)?.url ?? '', title: viewsState.get(tabId)?.title ?? '', text: 'Page body' }
      },
      close: async (botId, tabId) => {
        log.push(['close', botId, tabId])
        viewsState.delete(tabId)
      },
      hold: async (botId, held) => { log.push(['hold', botId, held]) },
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          unsubscribed += 1
        }
      },
    },
    importSources: async () => [{ id: 'chrome', name: 'Chrome' }],
    importProbe: async source => ({ source, ok: true }),
    importPick: async () => ({ id: 'pick-1' }),
    importPaste: async (text, url) => ({ text, url }),
    importLaunch: async source => ({ launched: source }),
    importLive: async (source, close, reqId) => ({ source, close, reqId }),
    importApply: async (key, pending, options) => ({ key, pending, options }),
    importCancel: async pending => ({ cancelled: pending }),
  }
  return bridge
}

test('conversation history visits secondary Bot parts, Inbox and Agent mode', async () => {
  const { sandbox, exports, readHook } = createHarness()
  let roster = {
    revision: 1, mainBotId: 'chief', mainBotIds: ['chief'], modelsKey: 'models', prefs: {},
    bots: [{
      id: 'chief', name: 'Chief', sessionId: 'chief',
      conversations: [{ id: 'follow-up', botId: 'chief', sessionId: 'part-1' }],
    }],
    rooms: [{ id: 'room', name: 'Team', sessionId: 'room' }],
    agents: [{ id: 'agent', sessions: ['agent-chat'] }],
  }
  sandbox.__testCall = async (endpoint, body) => {
    if (endpoint === 'state') return body?.since === roster.revision
      ? { revision: roster.revision, unchanged: true } : roster
    return {}
  }
  const team = exports.createTeam()
  const availability = () => plain(readHook(team.hooks.useNavigationHistory))
  const stop = team.start()
  try {
    await tick()
    const { actions, snapshots } = team
    actions.openSession('chief')
    await tick()
    assert.deepEqual(availability(), { back: false, forward: false })
    actions.openSession('follow-up')
    assert.equal(snapshots.shown(), 'part-1')
    await tick()
    actions.openInbox()
    await tick()
    actions.openAgentSession('agent-chat')
    await tick()
    assert.deepEqual(availability(), { back: true, forward: false })
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.surface().mode, 'bot')
    assert.equal(snapshots.ui().inbox, true)
    assert.deepEqual(availability(), { back: true, forward: true })
    roster = {
      ...roster, revision: 2, bots: [{
        ...roster.bots[0],
        conversations: [{ id: 'follow-up', botId: 'chief', sessionId: 'part-2', parts: ['part-1', 'part-2'] }],
      }],
    }
    await actions.refreshLocale()
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.shown(), 'part-2')
    assert.equal(snapshots.ui().inbox, false)
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.shown(), 'chief')
    assert.equal(actions.navigateHistory('back'), false)
    assert.deepEqual(availability(), { back: false, forward: true })
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.shown(), 'part-2')
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.ui().inbox, true)
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.shown(), 'agent-chat')
    assert.deepEqual(availability(), { back: true, forward: false })
    assert.equal(actions.navigateHistory('back'), true)
    actions.openSession('room')
    await tick()
    assert.deepEqual(availability(), { back: true, forward: false })
    assert.equal(actions.navigateHistory('forward'), false)
  } finally {
    stop()
  }
})

test('history follows the visible desktop page across modes and skips unregistered panels', async () => {
  const { sandbox, exports, readHook } = createHarness()
  sandbox.__testCall = async endpoint => endpoint === 'state' ? {
    revision: 1, mainBotId: 'chief',
    bots: [{ id: 'chief', name: 'Chief', sessionId: 'chief' }], rooms: [],
    agents: [{ id: 'agent', sessions: ['agent-chat'] }],
  } : {}
  const team = exports.createTeam()
  const { actions, snapshots } = team
  const availability = () => plain(readHook(team.hooks.useNavigationHistory))
  const unregister = exports.slots.register({ name: exports.MAIN_PANEL_SLOT, key: 'sample' }, () => null)
  const unregisterSayHand = exports.slots.register({ name: exports.MAIN_PANEL_SLOT, key: 'sayhand' }, () => null)
  const stop = team.start()
  try {
    await tick()
    actions.openLibrary()
    await tick()
    assert.deepEqual(availability(), { back: true, forward: false })
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.ui().libraryRequest, null)
    assert.equal(snapshots.shown(), 'chief')
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.ui().libraryRequest.mode, 'library')
    await actions.setSurface('agent')
    actions.openAutomations()
    await tick()
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.ui().agentPage, null)
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.surface().mode, 'bot')
    assert.equal(snapshots.ui().libraryRequest.mode, 'library')
    actions.openSidebarPanel('sample')
    await tick()
    assert.equal(availability().forward, false)
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.ui().sidebarPanelId, 'sample')
    actions.openPluginCenter()
    await tick()
    unregister()
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.ui().libraryRequest.mode, 'library')
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.ui().pluginCenterOpen, true)
    actions.openSidebarPanel('sayhand')
    await tick()
    assert.equal(actions.navigateHistory('back'), true)
    assert.equal(snapshots.ui().pluginCenterOpen, true)
    assert.equal(actions.navigateHistory('forward'), true)
    assert.equal(snapshots.ui().sidebarPanelId, 'sayhand')
    assert.equal(snapshots.ui().pluginCenterOpen, false)
  } finally {
    unregisterSayHand()
    unregister()
    stop()
  }
})

test('Flow keeps one native placement per rectangle and detaches for overlays and hidden windows', () => {
  const { exports } = createHarness()
  const calls = []
  let resized
  let mutated
  let scheduled
  let overlay
  const win = Object.assign(new EventTarget(), {
    ResizeObserver: class {
      constructor(callback) { resized = callback }
      observe() {}
      disconnect() { resized = undefined }
    },
    MutationObserver: class {
      constructor(callback) { mutated = callback }
      observe() {}
      disconnect() { mutated = undefined }
    },
    requestAnimationFrame(callback) { scheduled = callback; return 1 },
    cancelAnimationFrame() { scheduled = undefined },
  })
  const ownerDocument = Object.assign(new EventTarget(), {
    defaultView: win, body: {}, querySelectorAll: () => overlay ? [overlay] : [],
  })
  const rect = { x: 230, y: 52, width: 770, height: 600 }
  const element = { ownerDocument, getBoundingClientRect: () => ({
    ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height,
  }) }
  const stop = exports.watchEmbeddedPanel(element, (action, bounds) => calls.push([action, bounds && plain(bounds)]))
  resized()
  assert.deepEqual(calls, [['show', rect]])
  rect.x = 100
  rect.width = 900
  resized()
  assert.deepEqual(calls.at(-1), ['show', rect])
  overlay = { getBoundingClientRect: () => ({ left: 80, top: 60, right: 470, bottom: 182, width: 390, height: 122 }) }
  mutated()
  scheduled()
  resized()
  assert.equal(calls.length, 3)
  assert.equal(calls.at(-1)[0], 'hide')
  overlay = undefined
  mutated()
  scheduled()
  ownerDocument.hidden = true
  ownerDocument.dispatchEvent(new Event('visibilitychange'))
  ownerDocument.hidden = false
  ownerDocument.dispatchEvent(new Event('visibilitychange'))
  mutated()
  stop()
  assert.deepEqual(calls.map(([name]) => name), ['show', 'show', 'hide', 'show', 'hide', 'show', 'hide'])
  assert.equal(scheduled, undefined)
  assert.equal(mutated, undefined)
  assert.equal(resized, undefined)
})

test('createTeam leaves browser actions undefined when no desktop bridge is present', () => {
  const { exports, readHook } = createHarness()
  const team = exports.createTeam()
  assert.equal(team.actions.openBrowser, undefined)
  assert.equal(team.actions.browserNewTab, undefined)
  assert.equal(team.actions.browserPick, undefined)
  assert.equal(team.actions.browserShow, undefined)
  assert.equal(team.actions.browserImport, undefined)
  assert.deepEqual(plain(readHook(team.hooks.useBrowserTabs)), {})
  assert.deepEqual(plain(readHook(team.hooks.useBrowserPages)), {})
  assert.deepEqual(plain(readHook(team.hooks.useBrowserHolds)), {})
})

test('createTeam wires Bot Browser actions, unified right sidebar coexistence, serveBrowserReads, retain, and clean dispose', async () => {
  const { sandbox, exports, readHook } = createHarness()
  const bridge = createMockBridge()
  sandbox.dsBotApp = { browser: bridge }

  let rosterRevision = 1
  let browserEnabled = true
  let botsList = [
    { id: 'b1', name: 'Alpha', sessions: ['b1'] },
    { id: 'b2', name: 'Beta', sessions: ['b2'] },
  ]
  const hostCalls = []
  let waitCount = 0
  let abortedWait = false
  let releaseWait = null

  sandbox.__testCall = async (endpoint, body, signal) => {
    hostCalls.push([endpoint, body])
    if (endpoint === 'state') {
      return {
        revision: rosterRevision,
        modelsKey: 'm1',
        browser: browserEnabled,
        mainBotId: 'b1',
        bots: botsList,
        rooms: [],
        agents: [],
        sideChats: { b1: [{ id: 'sc1', entries: [{ question: 'Side Q' }] }] },
      }
    }
    if (endpoint === 'update-check') return { available: false, phase: 'idle' }
    if (endpoint === 'browser-wait') {
      waitCount += 1
      if (waitCount === 1) {
        return { holds: { b1: { reason: 'login' } }, requests: [{ id: 'req-1', botId: 'b1' }] }
      }
      return new Promise((resolve, reject) => {
        releaseWait = resolve
        signal?.addEventListener('abort', () => {
          abortedWait = true
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    if (endpoint === 'browser-result') return { ok: true }
    if (endpoint === 'browser-takeover' || endpoint === 'browser-stop' || endpoint === 'browser-give-back') return { ok: true }
    return {}
  }

  const team = exports.createTeam()
  // All browser actions must be attached when dsBotApp.browser exists.
  for (const name of [
    'openBrowser', 'browserNewTab', 'browserPick', 'browserEnsure', 'browserCloseTab',
    'browserActivate', 'browserShow', 'browserNavigate', 'browserCommand', 'browserFocus',
    'browserTakeover', 'browserStop', 'browserGiveBack', 'browserImport',
  ]) {
    assert.ok(team.actions[name], `expected action ${name} to be defined`)
  }

  const stop = team.start()
  try {
    await tick()
    await tick()

    // Open Bot b1 with Files + Terminal + Side chat already open in the unified right sidebar.
    team.actions.openSession('b1')
    team.actions.openFiles()
    team.actions.newTerminal()
    team.actions.openSideChat('b1', 'sc1')

    // Opening browser keeps rightPanel (Files + Terminal) and side chat intact.
    team.actions.openBrowser('b1')
    let ui = readHook(team.hooks.useUi)
    assert.equal(ui.details, 'b1')
    assert.equal(ui.view, 'browser')
    assert.equal(ui.side, 'sc1')
    assert.deepEqual(plain(ui.rightPanel.tabs), ['files', 'terminal'], 'openBrowser must preserve workspace tabs')

    let tabs = readHook(team.hooks.useBrowserTabs)
    assert.equal(tabs.b1.ids.length, 1)
    const tab1 = tabs.b1.active

    // Opening a second browser tab and picking back to the first preserves workspace tabs.
    const tab2 = team.actions.browserNewTab('b1')
    assert.ok(tab2 && tab2 !== tab1)
    tabs = readHook(team.hooks.useBrowserTabs)
    assert.deepEqual(plain(tabs.b1.ids), [tab1, tab2])
    assert.equal(tabs.b1.active, tab2)
    assert.deepEqual(plain(readHook(team.hooks.useUi).rightPanel.tabs), ['files', 'terminal'], 'browserNewTab preserves workspace tabs')

    team.actions.browserPick('b1', tab1)
    assert.equal(readHook(team.hooks.useBrowserTabs).b1.active, tab1)
    assert.deepEqual(plain(readHook(team.hooks.useUi).rightPanel.tabs), ['files', 'terminal'], 'browserPick preserves workspace tabs')

    // Navigate, show, command, and focus forward cleanly to bridge.views.
    const box = { left: 600, top: 88, width: 520, height: 640 }
    await team.actions.browserShow(tab1, box)
    assert.equal(await team.actions.browserNavigate(tab1, 'https://example.com'), true)
    await tick()
    const pages = readHook(team.hooks.useBrowserPages)
    assert.equal(pages[tab1].url, 'https://example.com/')
    team.actions.browserCommand(tab1, 'reload')
    team.actions.browserFocus(tab1)
    assert.equal(bridge.log.some(([op, botId, tId, cmd]) => op === 'command' && botId === 'b1' && tId === tab1 && cmd === 'reload'), true)
    assert.equal(bridge.log.some(([op, botId, tId]) => op === 'focus' && botId === 'b1' && tId === tab1), true)

    // serveBrowserReads answered the host request and propagated browserHolds into useBrowserHolds.
    assert.equal(hostCalls.some(([ep]) => ep === 'browser-wait'), true)
    assert.equal(hostCalls.some(([ep, b]) => ep === 'browser-result' && b.id === 'req-1'), true)
    assert.deepEqual(plain(readHook(team.hooks.useBrowserHolds)), { b1: { reason: 'login' } })

    // Takeover / stop / give-back call host endpoints and bridge.views.hold.
    await team.actions.browserTakeover('b1')
    await team.actions.browserStop('b1')
    await team.actions.browserGiveBack('b1', { callId: 'c1', outcome: 'done' })
    assert.equal(bridge.log.some(([op, botId, held]) => op === 'hold' && botId === 'b1' && held === true), true)
    assert.equal(bridge.log.some(([op, botId, held]) => op === 'hold' && botId === 'b1' && held === false), true)
    assert.equal(hostCalls.some(([ep, b]) => ep === 'browser-give-back' && b.botId === 'b1' && b.callId === 'c1'), true)

    // Cookie import bridge wraps single Bot key (`bot:<id>`) and preserves arrays for batch apply.
    assert.deepEqual(plain(await team.actions.browserImport.sources()), [{ id: 'chrome', name: 'Chrome' }])
    assert.deepEqual(
      plain(await team.actions.browserImport.apply('b1', 'pend-1', { domains: ['example.com'] })),
      { key: 'bot:b1', pending: 'pend-1', options: { domains: ['example.com'] } },
    )
    assert.deepEqual(
      plain(await team.actions.browserImport.apply(['b1', 'b2'], 'pend-2', { sites: ['github.com'] })),
      { key: ['bot:b1', 'bot:b2'], pending: 'pend-2', options: { sites: ['github.com'] } },
    )

    // Real team.snapshots.browserTabs() seam: Cmd/Ctrl+R reloads the active tab and
    // Cmd/Ctrl+W closes only the active tab (tab1), keeping the right panel in 'browser' on tab2.
    assert.equal(team.snapshots.browserTabs().b1.active, tab1)
    const reloadsBefore = bridge.log.filter(([op, botId, tId, cmd]) => op === 'command' && botId === 'b1' && tId === tab1 && cmd === 'reload').length
    assert.equal(exports.reloadActiveSurface({
      fromBrowserView: true,
      uiSnap: team.snapshots.ui(),
      rosterSnap: team.snapshots.roster(),
      surfaceMode: team.snapshots.surface().mode,
      browserTabsSnap: team.snapshots.browserTabs(),
      actions: team.actions,
    }), true)
    assert.equal(
      bridge.log.filter(([op, botId, tId, cmd]) => op === 'command' && botId === 'b1' && tId === tab1 && cmd === 'reload').length,
      reloadsBefore + 1,
      'reloadActiveSurface reloads the active Bot browser tab via team.snapshots.browserTabs()',
    )
    assert.equal(exports.closeActiveSurface({
      uiSnap: team.snapshots.ui(),
      rosterSnap: team.snapshots.roster(),
      surfaceMode: team.snapshots.surface().mode,
      browserTabsSnap: team.snapshots.browserTabs(),
      actions: team.actions,
    }), true)
    await tick()
    assert.equal(readHook(team.hooks.useUi).view, 'browser', 'closing one of two browser tabs via closeActiveSurface stays in browser view')
    assert.equal(readHook(team.hooks.useBrowserTabs).b1.active, tab2)

    // Closing the last browser tab while workspace tabs are open falls back to 'workspace'!
    await team.actions.browserCloseTab('b1', tab2)
    ui = readHook(team.hooks.useUi)
    assert.equal(ui.view, 'workspace', 'closing last browser tab falls back to open workspace tabs')
    assert.deepEqual(plain(ui.rightPanel.tabs), ['files', 'terminal'])

    // Reopen browser tab, clear side chat, then close all workspace tabs -> falls back to 'browser'!
    const tab3 = team.actions.browserNewTab('b1')
    team.actions.setRightPanelTab('files')
    // Close side chat reference by reopening panel without side chat:
    team.actions.closePanel()
    team.actions.openFiles()
    team.actions.browserPick('b1', tab3)
    assert.deepEqual(plain(readHook(team.hooks.useUi).rightPanel.tabs), ['files', 'terminal'])
    team.actions.closeWorkspaceTab('terminal')
    team.actions.setRightPanelTab('files')
    team.actions.closeWorkspaceTab('files')
    ui = readHook(team.hooks.useUi)
    assert.equal(ui.rightPanel, null)
    assert.equal(ui.view, 'browser', 'closing last workspace tab falls back to open browser tab when no side chat is active')

    // Closing last browser tab with an active side chat and no workspace falls back to 'side'.
    team.actions.openSideChat('b1', 'sc1')
    team.actions.browserPick('b1', tab3)
    await team.actions.browserCloseTab('b1', tab3)
    ui = readHook(team.hooks.useUi)
    assert.equal(ui.view, 'side', 'closing last browser tab with no workspace falls back to active side chat')

    // Closing last browser tab with neither workspace nor side chat falls back to 'details'.
    team.actions.closePanel()
    const tab4 = team.actions.browserNewTab('b1')
    await team.actions.browserCloseTab('b1', tab4)
    ui = readHook(team.hooks.useUi)
    assert.equal(ui.view, 'details', 'closing last browser tab with no workspace or side chat falls back to details')

    // Roster update removing bot b2 triggers browsers.retain -> bridge.forget('bot:b2').
    team.actions.openBrowser('b2')
    team.actions.openBrowser('b1')
    team.actions.openFiles()
    team.actions.openBrowser('b1')
    botsList = [{ id: 'b1', name: 'Alpha', sessions: ['b1'] }]
    rosterRevision = 2
    await team.actions.refreshLocale()
    await tick()
    assert.equal(bridge.log.some(([op, key]) => op === 'forget' && key === 'bot:b2'), true, 'deleted bot storage is forgotten via retain')

    // When roster disables browser (`browser: false`) while on browser view, falls back to workspace if open.
    browserEnabled = false
    rosterRevision = 3
    await team.actions.refreshLocale()
    await tick()
    ui = readHook(team.hooks.useUi)
    assert.equal(ui.view, 'workspace', 'disabling browser falls back from browser view to workspace when tabs are open')

    // Re-enable browser, drop workspace, then disable browser -> falls back to details.
    browserEnabled = true
    rosterRevision = 4
    await team.actions.refreshLocale()
    team.actions.closeWorkspaceTab('files')
    assert.equal(readHook(team.hooks.useUi).view, 'browser')
    browserEnabled = false
    rosterRevision = 5
    await team.actions.refreshLocale()
    assert.equal(readHook(team.hooks.useUi).view, 'details', 'disabling browser falls back to details when no workspace is open')
  } finally {
    stop()
    releaseWait?.({})
  }

  // Cleanup disposed browsers and unsubscribed bridge view listener.
  assert.equal(bridge.listenerCount, 0, 'dispose unsubscribes bridge.views listener')
  assert.equal(bridge.unsubscribed >= 1, true)
  assert.equal(abortedWait, true, 'dispose aborts in-flight serveBrowserReads poll')
})

test('createTeam prefers dshDesktop protocol v1 browser bridge over dsBotApp.browser', () => {
  const { sandbox, exports } = createHarness()
  const dshBridge = createMockBridge()
  const appBridge = createMockBridge()
  sandbox.dshDesktop = { protocolVersion: 1, browser: dshBridge }
  sandbox.dsBotApp = { browser: appBridge }

  const team = exports.createTeam()
  assert.equal(dshBridge.listenerCount, 1, 'dshDesktop protocol v1 bridge is bound')
  assert.equal(appBridge.listenerCount, 0, 'dsBotApp bridge is untouched when dshDesktop v1 is present')
  assert.ok(team.actions.openBrowser)
})

test('matchGlobalShortcut passes Ctrl combos through to focused .xterm on non-Mac while keeping macOS Cmd shortcuts intact', () => {
  const { sandbox, exports } = createHarness()
  const { matchGlobalShortcut } = exports
  const xtermTarget = { closest: selector => (selector === '.xterm' ? { className: 'xterm' } : null) }
  const chatTarget = { closest: () => null }

  // Non-Mac inside `.xterm`: Ctrl+<key> passes through to PTY (returns null).
  for (const [key, code] of [
    ['k', 'KeyK'],
    [',', 'Comma'],
    ['n', 'KeyN'],
    ['\\', 'Backslash'],
    ['/', 'Slash'],
    ['c', 'KeyC'],
    ['d', 'KeyD'],
    ['l', 'KeyL'],
    ['r', 'KeyR'],
  ]) {
    assert.equal(
      matchGlobalShortcut({ ctrlKey: true, key, code, target: xtermTarget }, { mac: false }),
      null,
      `non-Mac Ctrl+${key} inside .xterm must pass through`,
    )
  }

  // Synthetic window event (target without `.closest`) while document.activeElement is inside `.xterm`.
  sandbox.document.activeElement = xtermTarget
  try {
    assert.equal(matchGlobalShortcut({ ctrlKey: true, key: 'k', code: 'KeyK', target: {} }, { mac: false }), null)
  } finally {
    sandbox.document.activeElement = null
  }

  // Non-Mac outside `.xterm`: Ctrl global shortcuts still fire normally.
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: 'k', code: 'KeyK', target: chatTarget }, { mac: false }), 'palette')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: ',', code: 'Comma', target: chatTarget }, { mac: false }), 'settings')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: 'n', code: 'KeyN', target: chatTarget }, { mac: false }), 'new-chat')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: '\\', code: 'Backslash', target: chatTarget }, { mac: false }), 'sidebar')
  assert.equal(matchGlobalShortcut({ ctrlKey: true, key: '/', code: 'Slash', target: chatTarget }, { mac: false }), 'shortcuts')

  // macOS inside `.xterm`: Cmd shortcuts stay intact while Ctrl combos pass through.
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'k', code: 'KeyK', target: xtermTarget }, { mac: true }), 'palette')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: ',', code: 'Comma', target: xtermTarget }, { mac: true }), 'settings')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: 'n', code: 'KeyN', target: xtermTarget }, { mac: true }), 'new-chat')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '\\', code: 'Backslash', target: xtermTarget }, { mac: true }), 'sidebar')
  assert.equal(matchGlobalShortcut({ metaKey: true, key: '/', code: 'Slash', target: xtermTarget }, { mac: true }), 'shortcuts')
  for (const [key, code] of [['c', 'KeyC'], ['d', 'KeyD'], ['l', 'KeyL'], ['r', 'KeyR'], ['k', 'KeyK']]) {
    assert.equal(
      matchGlobalShortcut({ ctrlKey: true, key, code, target: xtermTarget }, { mac: true }),
      null,
      `macOS Ctrl+${key} inside .xterm passes straight to PTY`,
    )
  }
})

test('paintMode syncs data-ds-dark-theme and html[data-ds-theme-source] for Electron nativeTheme', () => {
  const { sandbox, exports, fireColorScheme } = createHarness()
  const { paintMode } = exports

  // Explicit light mode: dark attribute off, themeSource = 'light'.
  paintMode('light')
  assert.equal(sandbox.document.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(sandbox.document.documentElement.dataset.dsThemeSource, 'light')

  // Explicit dark mode: dark attribute on, themeSource = 'dark'.
  paintMode('dark')
  assert.equal(sandbox.document.body.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(sandbox.document.documentElement.dataset.dsThemeSource, 'dark')

  // Undefined follows system preference and marks themeSource = 'system'.
  paintMode(undefined)
  assert.equal(sandbox.document.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(sandbox.document.documentElement.dataset.dsThemeSource, 'system')

  fireColorScheme(true)
  assert.equal(sandbox.document.body.hasAttribute('data-ds-dark-theme'), true)
  assert.equal(sandbox.document.documentElement.dataset.dsThemeSource, 'system')

  fireColorScheme(false)
  assert.equal(sandbox.document.body.hasAttribute('data-ds-dark-theme'), false)
  assert.equal(sandbox.document.documentElement.dataset.dsThemeSource, 'system')

  // Electron material CSS targets MoMo bot's own frame/panel selectors cleanly;
  // preload Mica lookup and CSP allow unified .bt-panel and loopback favicons.
  const materialCss = readFileSync(fileURLToPath(new URL('../src/material.css', import.meta.url)), 'utf8')
  const preloadSrc = readFileSync(fileURLToPath(new URL('../src/preload.cjs', import.meta.url)), 'utf8')
  const indexHtml = readFileSync(fileURLToPath(new URL('../ui/index.html', import.meta.url)), 'utf8')
  assert.match(materialCss, /body:not\(\[data-bt-material="off"\]\):not\(\[data-bt-bg\]\)\s*\.dsb-frame/)
  assert.match(materialCss, /body:not\(\[data-bt-material="off"\]\):not\(\[data-bt-bg\]\)\s*\.dsb-side/)
  assert.match(materialCss, /--bt-leftcol-fill:\s*color-mix\(in srgb,\s*var\(--bt-sidebar\) 88%,\s*transparent\)/)
  assert.match(materialCss, /\.dsb-frame\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--bt-sidebar\) 88%,\s*transparent\)/)
  assert.match(materialCss, /\.dsb-titlebar\s*\{\s*background:\s*transparent/)
  assert.match(materialCss, /html:not\(\[data-fullscreen\]\) body:not\(\[data-bt-material="off"\]\):not\(\[data-bt-bg\]\)\s*\.dsb-main,\s*html:not\(\[data-fullscreen\]\) body:not\(\[data-bt-material="off"\]\):not\(\[data-bt-bg\]\)\s*\.bt-panel/s)
  assert.doesNotMatch(materialCss, /_frame|_sidebarCol|_centerCol|_rightbarCol|\.dsb-rightbar\b/)
  assert.match(preloadSrc, /querySelector\('\.bt-panel, div\[class\*="_rightbarCol"\]'\)/)
  assert.match(indexHtml, /img-src 'self' data: blob: https: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/)
})

test('setSurface clears stale shown in read-only Classic mode, reports errors, closes deleted-bot panel, and scopes stopAgent', async () => {
  const calls = []
  let botsList = [{ id: 'b1', name: 'Alpha', sessionId: 'b1', parts: ['b1'] }]
  let rosterRevision = 1
  let readOnly = 'Another dsh holds this team'
  const bridge = createMockBridge()
  const { sandbox, exports, readHook } = createHarness()
  sandbox.__testCall = async (endpoint, payload, signal) => {
    calls.push([endpoint, payload])
    if (endpoint === 'state') {
      return {
        revision: rosterRevision,
        mainBotId: botsList[0]?.id ?? null,
        mainBotIds: botsList[0] ? [botsList[0].id] : [],
        bots: botsList,
        rooms: [],
        agents: [],
        browser: true,
        readOnly,
        prefs: {},
      }
    }
    if (endpoint === 'add-agent') throw new Error('host refused')
    if (endpoint === 'browser-wait') {
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) { reject(new Error('aborted')); return }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    return {}
  }
  sandbox.dsBotApp = { browser: bridge }

  const team = exports.createTeam()
  const stop = team.start()
  try {
    await tick()
    team.actions.openSession('b1')
    assert.equal(readHook(team.hooks.useShown), 'b1')

    // Read-only switch to Classic Agent with no agents clears shown so Bot chat never leaks into Classic mode.
    await team.actions.setSurface('agent')
    assert.equal(readHook(team.hooks.useSurface).mode, 'agent')
    assert.equal(readHook(team.hooks.useShown), null)

    // Writable switch when add-agent rejects reports error through toast instead of throwing unhandled rejection.
    readOnly = null
    rosterRevision = 2
    await team.actions.refreshLocale()
    await team.actions.setSurface('bot')
    assert.equal(readHook(team.hooks.useShown), 'b1')
    await team.actions.setSurface('agent')
    assert.equal(readHook(team.hooks.useShown), null)
    assert.ok(readHook(team.hooks.useUi).toast, 'failed addAgent surfaces error toast')

    // Deleting a Bot while right panel is open on its details/browser without workspace tabs closes the panel.
    await team.actions.setSurface('bot')
    team.actions.openBrowser('b1')
    assert.equal(readHook(team.hooks.useUi).details, 'b1')
    botsList = []
    rosterRevision = 3
    await team.actions.refreshLocale()
    await tick()
    assert.equal(readHook(team.hooks.useUi).details, null, 'deleted Bot with no workspace closes BotPanel cleanly')

    // Session-scoped stopAgent passes sessionId; unscoped omits it.
    await team.actions.stopAgent('a1', 'cs-2')
    await team.actions.stopAgent('a1')
    const stopCalls = calls.filter(([ep]) => ep === 'stop-agent').map(([, body]) => body)
    assert.deepEqual(plain(stopCalls), [{ agentId: 'a1', sessionId: 'cs-2' }, { agentId: 'a1' }])

    const context = { rootSessionId: 'root', parentSessionId: 'parent', sessionId: 'child' }
    await team.actions.stopSubagent('child', 'parent')
    await team.actions.stopSubagent(context)
    assert.deepEqual(plain(calls.filter(([ep]) => ep.includes('subagent'))), [
      ['stop-subagent', { sessionId: 'child', parentSessionId: 'parent' }],
      ['session-subagent-stop', context],
    ])
  } finally {
    stop()
  }
})

test('createTeam wires desktop computer-use bridge (indicator, cursor long-poll, idle sample, actions) and cleans up on stop', async () => {
  const { sandbox, exports } = createHarness()
  const intervals = []
  sandbox.setInterval = (fn, ms) => {
    const id = intervals.length + 1
    intervals.push({ id, fn, ms, cleared: false })
    return id
  }
  sandbox.clearInterval = (id) => {
    const entry = intervals.find(item => item.id === id)
    if (entry) entry.cleared = true
  }

  const indicatorCalls = []
  const cursorCalls = []
  let actionListener = null
  let actionOffCalled = false
  let cursorPolls = 0
  let cursorAborted = false
  const hostCalls = []

  sandbox.dsBotApp = {
    computer: payload => indicatorCalls.push(plain(payload)),
    computerCursor: event => cursorCalls.push(plain(event)),
    idleSeconds: async () => 12,
    onComputerAction: (fn) => {
      actionListener = fn
      return () => { actionOffCalled = true }
    },
  }

  sandbox.__testCall = async (endpoint, body, signal) => {
    hostCalls.push([endpoint, body])
    if (endpoint === 'state') {
      return {
        revision: 1,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [{ id: 'b1', name: 'Alpha', color: '#4d6bfe', sessions: ['b1'] }],
        rooms: [],
        agents: [],
        computer: { enabled: true, foreground: true },
        computerLive: {
          leases: [{ botId: 'b1', kind: 'foreground' }],
          bots: { b1: { waitingFor: 'user-idle' } },
        },
      }
    }
    if (endpoint === 'computer-cursor-wait') {
      cursorPolls += 1
      if (cursorPolls === 1) {
        return {
          now: 10000,
          events: [
            { seq: 1, t: 6000, botId: 'b1', x: 10, y: 20, mode: 'point' }, // stale (>3s), ignored
            { seq: 2, t: 9500, botId: 'b1', x: 120, y: 240, mode: 'point', ripple: true },
          ],
        }
      }
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) { cursorAborted = true; reject(new Error('aborted')); return }
        signal?.addEventListener('abort', () => { cursorAborted = true; reject(new Error('aborted')) }, { once: true })
      })
    }
    return {}
  }

  const team = exports.createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()

    // Indicator receives resolved Bot name & color (even after roster arrives right after computerLive).
    const lastIndicator = indicatorCalls.at(-1)
    assert.ok(lastIndicator)
    assert.equal(lastIndicator.rows.length, 2)
    assert.equal(lastIndicator.rows[0].botId, 'b1')
    assert.equal(lastIndicator.rows[0].name, 'Alpha')
    assert.equal(lastIndicator.rows[1].waiting, true)
    assert.ok(lastIndicator.labels.stop && lastIndicator.labels.stopAll && lastIndicator.labels.letGo)

    // Cursor long-poll skips stale (>3s) events and forwards fresh events with Bot color.
    assert.equal(cursorCalls.length, 1)
    assert.equal(cursorCalls[0].seq, 2)
    assert.equal(cursorCalls[0].x, 120)
    assert.equal(cursorCalls[0].y, 240)
    assert.ok(cursorCalls[0].color)

    // Idle-time sampler fires on the 2s interval and reports to computer-user-active.
    const idleInterval = intervals.find(item => item.ms === 2000 && !item.cleared)
    assert.ok(idleInterval, 'idle interval must be armed when computer.enabled is true')
    idleInterval.fn()
    await tick()
    assert.equal(
      hostCalls.some(([ep, body]) => ep === 'computer-user-active' && body?.idleSeconds === 12),
      true,
      'idle sample is posted to computer-user-active',
    )

    // Tray / floating indicator actions route to computer-stop / computer-allow-foreground.
    assert.equal(typeof actionListener, 'function')
    actionListener({ kind: 'stop', botId: 'b1' })
    actionListener({ kind: 'stopall', botId: null })
    actionListener({ kind: 'letgo', botId: 'b1' })
    await tick()
    assert.equal(hostCalls.some(([ep, body]) => ep === 'computer-stop' && body?.botId === 'b1'), true)
    assert.equal(hostCalls.some(([ep, body]) => ep === 'computer-stop' && body?.all === true), true)
    assert.equal(hostCalls.some(([ep, body]) => ep === 'computer-allow-foreground' && body?.botId === 'b1'), true)
  } finally {
    stop()
  }

  assert.equal(actionOffCalled, true, 'onComputerAction listener is unsubscribed on stop')
  assert.equal(cursorAborted, true, 'in-flight computer-cursor-wait poll is aborted on stop')
  assert.equal(intervals.filter(item => item.ms === 2000).every(item => item.cleared), true, 'idle interval is cleared on stop')
})

test('approval notifications reveal their conversation when shared settings cover the retained chat', async () => {
  const { sandbox, exports } = createHarness()
  const notices = []
  function Notification(title, options) {
    const note = { title, ...options, close() { note.closed = true } }
    notices.push(note)
    return note
  }
  Notification.permission = 'granted'
  sandbox.Notification = Notification
  sandbox.document.visibilityState = 'visible'
  sandbox.document.hasFocus = () => true
  sandbox.window.focus = () => {}
  let approvals = []
  let revision = 1
  sandbox.__testCall = async endpoint => endpoint === 'state' ? {
    revision,
    modelsKey: 'approval-settings',
    mainBotId: 'b1',
    bots: [{ id: 'b1', name: 'Writer' }], rooms: [], agents: [],
    work: { bots: {}, approvals },
  } : {}
  const team = exports.createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()
    team.actions.openSession('b1')
    team.actions.openSettings('capabilities')
    approvals = [{ id: 'approval-1', botId: 'b1', sessionId: 'b1', tool: 'bash', at: Date.now() + 1 }]
    revision += 1
    await team.actions.refreshLocale()
    assert.equal(notices.length, 1, 'an approval hidden by settings still needs an OS notification')
    notices[0].onclick()
    assert.equal(team.snapshots.ui().settings, null, 'the notification must reveal the approval instead of leaving settings over it')
    assert.equal(team.snapshots.shown(), 'b1')
    assert.equal(notices[0].closed, true)
  } finally {
    stop()
  }
})

test('createTeam wires host speech service, switches back from Classic mode on Bot openSession, and avoids duplicate NotificationWatcher', async () => {
  const { sandbox, exports, readHook } = createHarness()
  const hostCalls = []
  let speechOn = true
  let revision = 1

  sandbox.__testCall = async (endpoint, body) => {
    hostCalls.push([endpoint, body])
    if (endpoint === 'state') {
      return {
        revision,
        modelsKey: 'm1',
        mainBotId: 'b1',
        bots: [{ id: 'b1', name: 'Alpha', sessions: ['b1'] }],
        rooms: [],
        agents: [{ id: 'a1', name: 'Agent', sessions: ['cs-1'] }],
        speech: speechOn,
      }
    }
    if (endpoint === 'speech-catalog') {
      return {
        providers: [{ id: 'sensevoice-local', preparation: { phase: 'unprepared' } }, { id: 'deepseek-asr' }],
        selection: { providerId: 'sensevoice-local', language: 'auto' },
        maxAudioBytes: 4 * 1024 * 1024,
        maxDurationSeconds: 120,
      }
    }
    if (endpoint === 'speech-configure') return { providerId: body.providerId, language: body.language }
    if (endpoint === 'speech-prepare') return true
    if (endpoint === 'speech-transcribe') return { text: 'hello voice' }
    return {}
  }

  const team = exports.createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()

    // Speech remote is exposed when host reports `speech: true`, while hasPluginMic stays false so desktop Dictate stays visible.
    const speech = team.actions.speech()
    assert.ok(speech, 'actions.speech() must return a client when host speech service is active')
    assert.equal(team.actions.hasPluginMic(), false)
    const cat = await speech.catalog()
    assert.equal(cat.ok, true)
    assert.equal(cat.value.selection.providerId, 'sensevoice-local')
    const cfg = await speech.configure({ providerId: 'deepseek-asr', language: 'auto' })
    assert.equal(cfg.ok, true)
    assert.equal(cfg.value.providerId, 'deepseek-asr')
    const tx = await speech.transcribe({ audioBase64: 'AAAA', providerId: 'deepseek-asr' })
    assert.equal(tx.ok, true)
    assert.equal(tx.value.text, 'hello voice')

    const setup = team.actions.voiceSetup('sensevoice-local')
    assert.equal(typeof setup?.prepare, 'function')
    assert.equal(await setup.prepare(), true)
    assert.equal(hostCalls.some(([ep, b]) => ep === 'speech-prepare' && b?.providerId === 'sensevoice-local'), true)

    // When speech turns off on host, actions.speech() returns undefined and voiceSetup returns null.
    speechOn = false
    revision = 2
    await team.actions.refreshLocale()
    assert.equal(team.actions.speech(), undefined)
    assert.equal(team.actions.voiceSetup('sensevoice-local'), null)

    // Clicking a Bot OS notification (actions.openSession(botId)) while in Classic mode switches surface back to 'bot'.
    await team.actions.setSurface('agent')
    assert.equal(readHook(team.hooks.useSurface).mode, 'agent')
    team.actions.openSession('b1')
    assert.equal(readHook(team.hooks.useSurface).mode, 'bot')
    assert.equal(readHook(team.hooks.useShown), 'b1')
  } finally {
    stop()
  }

  // Overlays already mounts NotificationWatcher; App must not mount a second copy.
  const appSrc = readFileSync(fileURLToPath(new URL('../ui/src/app.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(appSrc, /\bNotificationWatcher\b/)
})

test('desktop destinations replace the library even when the current session stays the same', async () => {
  const { sandbox, exports } = createHarness()
  let revision = 1
  let mainPart = 'chief'
  sandbox.__testCall = async endpoint => endpoint === 'state' ? {
    revision, mainBotId: 'chief',
    bots: [{ id: 'chief', name: 'Chief', sessionId: mainPart,
      conversations: [{ id: 'drafts', botId: 'chief', sessionId: 'draft-session' }] }],
    rooms: [{ id: 'room', name: 'Group', members: ['chief'] }],
    agents: [{ id: 'agent', sessions: ['agent-session'] }],
  } : {}
  const { actions, snapshots } = exports.createTeam()
  const library = () => snapshots.ui().libraryRequest
  await actions.refreshLocale()
  actions.openSession('chief')
  actions.openInbox()
  assert.equal(actions.openLibrary(), true)
  assert.equal(snapshots.ui().inbox, false)
  assert.equal(library().mode, 'library')

  mainPart = 'chief-next'
  revision += 1
  await actions.refreshLocale()
  assert.equal(snapshots.shown(), 'chief-next')
  assert.equal(library().mode, 'library', 'background rollover keeps the library open')
  actions.openConversation('chief', 'chief')
  assert.equal(snapshots.shown(), 'chief-next')
  assert.equal(library(), null, 'reselecting the same Bot conversation reveals its chat')

  actions.openNewChat('new')
  actions.openLibrary()
  assert.equal(snapshots.ui().newChat, null, 'opening the library also replaces the new chat pane')

  for (const [name, navigate] of [
    ['search result', () => actions.openConversationHit({ botId: 'chief', conversationId: 'drafts' })],
    ['group', () => actions.openSession('room')],
    ['inbox', actions.openInbox],
    ['search', actions.openPalette],
    ['settings', () => actions.openPlugins()],
    ['new chat', () => actions.openNewChat('new')],
    ['Agent mode', () => actions.setSurface('agent')],
    ['current Agent conversation', () => actions.openAgentSession('agent-session')],
  ]) {
    actions.openLibrary()
    await navigate()
    assert.equal(library(), null, name)
  }
  assert.equal(snapshots.shown(), 'agent-session')
})

test('an earlier library reference cannot close a newer page', async () => {
  const { exports } = createHarness()
  const { actions, snapshots } = exports.createTeam()
  actions.openSession('current')
  assert.equal(actions.openLibrary({ sessionId: 'other' }), false)
  assert.equal(actions.openLibrary({ sessionId: 'current' }), true)
  const picker = snapshots.ui().libraryRequest
  assert.equal(picker.mode, 'reference')
  actions.openLibrary()
  actions.closeLibrary(picker)
  assert.equal(snapshots.ui().libraryRequest.mode, 'library')
  actions.closeLibrary()
  assert.equal(snapshots.ui().libraryRequest, null)
})

test('Agent session flags retain host order, serialize unread navigation, and respect ownership and read-only mode', async () => {
  const { sandbox, exports } = createHarness()
  const frames = []
  sandbox.requestAnimationFrame = callback => frames.push(callback)
  const paint = async () => {
    for (const frame of frames.splice(0)) frame()
    await tick()
  }
  let revision = 1
  let readOnly
  let pinnedSessionIds = ['second', 'first']
  let unreadSessionIds = ['second']
  const readingStates = () => unreadSessionIds.map(sessionId => ({ sessionId, completedTurn: 0, readTurn: 0, manualUnread: true }))
  const writes = []
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'state') return { revision, readOnly, bots: [], rooms: [], agents: [{ id: 'agent', sessions: ['first', 'second'] }] }
    if (endpoint === 'engine-classic-sessions') return {
      sessions: ['first', 'second'].map(id => ({ id, title: id, updatedAt: 1 })),
      workspaces: [{ id: 'workspace', name: 'Workspace' }],
      pinnedSessionIds: [...pinnedSessionIds], unreadSessionIds: [...unreadSessionIds],
      sessionPinAvailable: true, sessionUnreadAvailable: true, sessionReadStates: readingStates(),
    }
    if (endpoint !== 'agent-session-pin' && endpoint !== 'agent-session-unread') return {}
    writes.push([endpoint, payload])
    if (endpoint === 'agent-session-pin') {
      pinnedSessionIds = pinnedSessionIds.filter(id => id !== payload.sessionId)
      if (payload.pinned) pinnedSessionIds.unshift(payload.sessionId)
      return { pinnedSessionIds: [...pinnedSessionIds] }
    }
    if (endpoint === 'agent-session-unread') {
      unreadSessionIds = unreadSessionIds.filter(id => id !== payload.sessionId)
      if (payload.unread) unreadSessionIds.push(payload.sessionId)
      return { unreadSessionIds: [...unreadSessionIds], sessionReadStates: readingStates() }
    }
    return {}
  }
  const { actions, snapshots, start } = exports.createTeam()
  const stop = start()
  await actions.refreshClassicSessions()
  assert.equal(snapshots.sessions().byId.second.pinOrder, 0)
  assert.equal(snapshots.sessions().byId.first.pinOrder, 1)
  assert.equal(snapshots.sessions().byId.second.unread, true)
  actions.openSession('first')
  const beforeTurn = snapshots.sessions()
  actions.noteTurnFacts('first', {
    turns: new Map([[1, { turn: 1, status: 'closed' }]]),
    closingReplies: new Map([[1, 'Completed reply']]),
  })
  const afterTurn = snapshots.sessions()
  assert.equal(afterTurn.byId.first.projectionValues.turnOutline[0].response, 'Completed reply')
  for (const key of ['workspaces', 'pinnedSessionIds', 'unreadSessionIds', 'sessionPinAvailable', 'sessionUnreadAvailable', 'sessionReadStates']) {
    assert.equal(afterTurn[key], beforeTurn[key], key)
  }
  await actions.setAgentSessionPinned('second', false)
  assert.deepEqual(plain(snapshots.sessions().pinnedSessionIds), ['first'])
  assert.equal(snapshots.sessions().byId.second.pinOrder, undefined)
  assert.equal(snapshots.sessions().byId.first.pinOrder, 0)

  const marking = actions.markAgentSessionUnread('first')
  actions.openSession('second')
  actions.openSession('first')
  actions.noteAgentSessionView('first', 0)
  await marking
  await paint()
  assert.deepEqual(plain(writes.filter(([name]) => name === 'agent-session-unread')), [
    ['agent-session-unread', { sessionId: 'first', unread: true }],
    ['agent-session-unread', { sessionId: 'first', unread: false, throughTurn: 0, preserveManual: false }],
  ])
  assert.equal(snapshots.sessions().byId.first.unread, false)
  assert.equal(snapshots.shown(), 'first')
  const previousWrites = writes.length
  await actions.setAgentSessionPinned('foreign', true)
  await actions.markAgentSessionUnread('foreign')
  assert.equal(writes.length, previousWrites)

  readOnly = 'Read-only team'
  revision += 1
  await actions.refreshClassicSessions()
  await actions.setAgentSessionPinned('first', false)
  await actions.markAgentSessionUnread('first')
  actions.openAgentSession('second')
  actions.noteAgentSessionView('second', 0)
  await paint()
  assert.equal(writes.length, previousWrites)
  stop()
})

test('Agent reading waits for a visible loaded turn and preserves a manual reminder on the current session', async () => {
  const { sandbox, exports } = createHarness()
  const frames = []
  sandbox.requestAnimationFrame = callback => frames.push(callback)
  const paint = async () => {
    for (const frame of frames.splice(0)) frame()
    await tick()
  }
  let focused = false
  sandbox.document.hasFocus = () => focused
  const state = { sessionId: 'first', completedTurn: 2, readTurn: 1, manualUnread: true }
  const reading = () => ({
    unreadSessionIds: state.manualUnread || state.readTurn < state.completedTurn ? ['first'] : [],
    sessionReadStates: [{ ...state }],
  })
  const writes = []
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'state') return { revision: 1, bots: [], rooms: [], agents: [{ id: 'agent', sessions: ['first'] }] }
    if (endpoint === 'engine-classic-sessions') return { sessions: [{ id: 'first', title: 'First' }], sessionUnreadAvailable: true, ...reading() }
    if (endpoint === 'agent-session-unread') {
      writes.push(payload)
      if (payload.unread) state.manualUnread = true
      else {
        state.readTurn = payload.throughTurn
        if (!payload.preserveManual) state.manualUnread = false
      }
      return reading()
    }
    return {}
  }
  const { actions, snapshots, start } = exports.createTeam()
  await actions.setSurface('agent')
  const stop = start()
  await actions.refreshClassicSessions()
  assert.equal(snapshots.shown(), 'first')
  await paint()
  assert.equal(writes.length, 0)
  focused = true
  actions.noteAgentSessionView('first', 1)
  await paint()
  assert.equal(writes.length, 0)
  actions.setChatCovered(true)
  actions.noteAgentSessionView('first', 2)
  await paint()
  assert.equal(writes.length, 0)
  actions.setChatCovered(false)
  await paint()
  assert.deepEqual(plain(writes), [{ sessionId: 'first', unread: false, throughTurn: 2, preserveManual: false }])
  assert.equal(snapshots.sessions().byId.first.unread, false)

  await actions.markAgentSessionUnread('first')
  await paint()
  assert.equal(writes.length, 2)
  assert.equal(snapshots.sessions().byId.first.unread, true)
  state.completedTurn = 3
  await actions.refreshClassicSessions()
  actions.noteAgentSessionView('first', 3)
  await paint()
  assert.deepEqual(plain(writes.at(-1)), { sessionId: 'first', unread: false, throughTurn: 3, preserveManual: true })
  assert.equal(state.readTurn, 3)
  assert.equal(snapshots.sessions().byId.first.unread, true)
  stop()
})

test('late Agent metadata cannot overwrite a completed pin operation', async () => {
  const { sandbox, exports } = createHarness()
  let pinnedSessionIds = []
  let delayNextRead = false
  let resolveOldRead
  const metadata = () => ({ sessions: [{ id: 'first', title: 'First', updatedAt: 1 }], pinnedSessionIds: [...pinnedSessionIds], unreadSessionIds: [], sessionPinAvailable: true })
  sandbox.__testCall = async (endpoint, payload) => {
    if (endpoint === 'state') return { revision: 1, bots: [], rooms: [], agents: [{ id: 'agent', sessions: ['first'] }] }
    if (endpoint === 'engine-classic-sessions') {
      const snapshot = metadata()
      if (!delayNextRead) return snapshot
      delayNextRead = false
      return new Promise(resolve => { resolveOldRead = () => resolve(snapshot) })
    }
    if (endpoint === 'agent-session-pin') {
      pinnedSessionIds = payload.pinned ? ['first'] : []
      return { pinnedSessionIds: [...pinnedSessionIds] }
    }
    return {}
  }
  const { actions, snapshots } = exports.createTeam()
  await actions.refreshClassicSessions()
  delayNextRead = true
  const oldRead = actions.refreshClassicSessions()
  await tick()
  assert.equal(typeof resolveOldRead, 'function')
  await actions.setAgentSessionPinned('first', true)
  resolveOldRead()
  await oldRead
  assert.equal(snapshots.sessions().byId.first.pinned, true)
  assert.deepEqual(plain(snapshots.sessions().pinnedSessionIds), ['first'])
})

test('Agent application actions keep the requested row as the workspace target', async () => {
  const { sandbox, exports } = createHarness()
  const calls = []
  sandbox.window.dsBotApp = { openInApp: {
    list: async target => { calls.push(['list', target]); return { apps: [{ id: 'editor', name: 'Editor' }], defaultId: 'editor' } },
    open: async (appId, target) => { calls.push(['open', appId, target]); return { ok: true } },
  } }
  sandbox.__testCall = async endpoint => endpoint === 'state'
    ? { revision: 1, bots: [], rooms: [], agents: [{ id: 'agent', sessions: ['first', 'second'] }] }
    : {}
  const { actions, snapshots } = exports.createTeam()
  await actions.refreshClassicSessions()
  actions.openAgentSession('first')
  const listed = await actions.listAgentSessionApps('second')
  assert.equal(listed.apps[0].id, 'editor')
  await actions.openAgentSessionInApp('second', 'editor')
  assert.deepEqual(plain(calls), [
    ['list', { sessionId: 'second', path: '' }],
    ['open', 'editor', { sessionId: 'second', path: '' }],
  ])
  assert.equal(snapshots.shown(), 'first')
  assert.equal(await actions.listAgentSessionApps('foreign'), null)
  await actions.openAgentSessionInApp('foreign', 'editor')
  assert.equal(calls.length, 2)
  sandbox.window.dsBotApp.openInApp.open = async () => { throw new Error('Editor unavailable') }
  await assert.rejects(actions.openAgentSessionInApp('second', 'editor'), /Editor unavailable/)
})

test('Agent workspace folds survive sidebar, surface and settings navigation until explicitly changed', async () => {
  const { sandbox, exports, readHook } = createHarness()
  sandbox.__testCall = async endpoint => endpoint === 'state'
    ? { revision: 1, bots: [], rooms: [], agents: [{ id: 'agent', sessions: ['chat'] }] }
    : {}
  const { actions, hooks } = exports.createTeam()
  const collapsedWorkspaces = () => {
    const folds = readHook(hooks.useUi, state => state.agentWorkspaceFolds)
    return Object.keys(folds).filter(id => folds[id]).sort()
  }
  await actions.refreshLocale()
  await actions.setSurface('agent')
  assert.equal(readHook(hooks.useShown), 'chat')
  assert.deepEqual(collapsedWorkspaces(), [])
  for (const id of ['alpha', 'beta', '']) actions.setAgentWorkspaceCollapsed(id, true)

  actions.toggleLeftHidden()
  assert.equal(readHook(hooks.useLayout).pref, 'hidden')
  actions.toggleLeftHidden()
  assert.equal(readHook(hooks.useLayout).pref, 'open')
  await actions.setSurface('bot')
  assert.equal(readHook(hooks.useSurface).mode, 'bot')
  await actions.setSurface('agent')
  assert.equal(readHook(hooks.useSurface).mode, 'agent')
  actions.openSettings('general')
  assert.equal(readHook(hooks.useUi).settings.page, 'general')
  actions.closeSettings()
  assert.equal(readHook(hooks.useUi).settings, null)
  assert.deepEqual(collapsedWorkspaces(), ['', 'alpha', 'beta'])

  actions.setAgentWorkspaceCollapsed('alpha', false)
  assert.deepEqual(collapsedWorkspaces(), ['', 'beta'])
})

test('the conversation sidebar persists its width and collapses independently of navigation', () => {
  const { sandbox, exports, readHook } = createHarness()
  const team = exports.createTeam()
  assert.equal(readHook(team.hooks.useLayout).pref, 'open')
  assert.equal(readHook(team.hooks.useLayout).wide, true)
  assert.equal(readHook(team.hooks.useLayout).width, 280)

  // Toggling from open collapses completely to 'hidden' (0px), never to 'rail'.
  team.actions.toggleLeftHidden()
  assert.equal(readHook(team.hooks.useLayout).pref, 'hidden')
  assert.equal(readHook(team.hooks.useLayout).wide, false)
  team.actions.toggleSidebar()
  assert.equal(readHook(team.hooks.useLayout).pref, 'open')
  assert.equal(readHook(team.hooks.useLayout).wide, true)

  // Dragging to rail remembers 'rail' as shown; toggling hides completely and restores 'rail'.
  team.actions.setSidebarPref('rail')
  assert.equal(readHook(team.hooks.useLayout).pref, 'rail')
  team.actions.toggleLeftHidden()
  assert.equal(readHook(team.hooks.useLayout).pref, 'hidden')
  team.actions.toggleLeftHidden()
  assert.equal(readHook(team.hooks.useLayout).pref, 'rail')

  // Width clamps to [264, 420] and persists via localStorage.
  team.actions.setSidebarWidth(700)
  assert.equal(readHook(team.hooks.useLayout).width, 420)
  team.actions.setSidebarWidth(120)
  assert.equal(readHook(team.hooks.useLayout).width, 264)
  team.actions.setSidebarWidth(340)
  assert.equal(readHook(team.hooks.useLayout).width, 340)
  assert.equal(readHook(team.hooks.useLayout).pref, 'rail')
  const persisted = JSON.parse(sandbox.localStorage.getItem('ds-bot:sidebar'))
  assert.deepEqual(persisted, { pref: 'rail', shown: 'rail', width: 340 })

  // A fresh team reloads the persisted sidebar state.
  const reloaded = exports.createTeam()
  assert.equal(readHook(reloaded.hooks.useLayout).pref, 'rail')
  assert.equal(readHook(reloaded.hooks.useLayout).width, 340)

  // Opening Files sets panelYield; toggling the left sidebar clears panelYield (clearPanelYieldOnToggle)
  // so the user's explicit sidebar toggle is never stuck yielded, and closing the panel also clears it.
  team.actions.openFiles()
  assert.equal(readHook(team.hooks.useUi).panelYield, true)
  team.actions.toggleLeftHidden()
  assert.equal(readHook(team.hooks.useLayout).pref, 'hidden')
  assert.equal(readHook(team.hooks.useUi).panelYield, false)
  team.actions.toggleLeftHidden()
  assert.equal(readHook(team.hooks.useLayout).pref, 'rail')
  assert.equal(readHook(team.hooks.useUi).panelYield, false)
  team.actions.openFiles()
  assert.equal(readHook(team.hooks.useUi).panelYield, true)
  team.actions.closePanel()
  assert.equal(readHook(team.hooks.useUi).panelYield, false)

  // The tool strip always has a track. The portalled Bot list reserves space
  // outside the grid, while the collapsed Agent list's track is zero-width.
  const appSrc = readFileSync(fileURLToPath(new URL('../ui/src/app.js', import.meta.url)), 'utf8')
  const appearanceSrc = readFileSync(new URL('../ui/src/desktop-appearance.js', import.meta.url), 'utf8')
  const appCss = readFileSync(fileURLToPath(new URL('../ui/src/app.css', import.meta.url)), 'utf8')
  const macosCss = readFileSync(fileURLToPath(new URL('../src/macos.css', import.meta.url)), 'utf8')
  const materialCss = readFileSync(fileURLToPath(new URL('../src/material.css', import.meta.url)), 'utf8')
  assert.doesNotMatch(appSrc, /\bdsb-side-host\b/)
  assert.doesNotMatch(appSrc, /\bdata-mac-titlebar\b/)
  assert.match(appSrc, /useTheme\(prefs, chat, actions, registryVersion\)/)
  assert.match(appearanceSrc, /document\.body\.dataset\.btOs\s*=\s*'macos'/)
  assert.match(appCss, /grid-template-columns:\s*var\(--dsb-tool-w\)\s+var\(--dsb-list-w\)\s+minmax\(0,1fr\)/)
  assert.match(appCss, /\.dsb-frame\[data-surface=bot\],\s*\.dsb-frame\[data-collapsed\]\{--dsb-list-w:0px\}/)
  assert.match(appCss, /@media \(min-width:769px\)\{html\[data-windows-titlebar\] \.dsb-classic-collapse\{display:none\}\}/)
  assert.match(materialCss, /\.bt-leftcol:not\(\[data-left="drawer"\]\)/)
  assert.doesNotMatch(macosCss, /\.bt-title-toggle|\.bt-leftcol/)
})

test('App keeps drawer focus and routes Agent transcripts without duplicate header feedback', async (t) => {
  const appStubs = {
    'mouse-navigation-lazy.js': 'export const attachLazyMouseNavigation = () => () => {}',
    'classic-session-data.js': 'export const createClassicSessionData = () => null',
    'right-plugin-bridge.js': 'export const syncPluginSideApps = () => () => {}',
    'library-page-model.js': 'export const librarySourceTarget = () => null',
    'overlays-shell.js': 'export const useOverlaysChunkFailed = () => false',
    'todo-island.js': 'export const TodoIslandPod = () => null; export const hasActiveTodos = () => false',
    'classic-goal-island.js': 'export const ClassicGoalIslandPod = () => null',
    'activity-row.js': 'export const ActivityIndicator = () => null',
    'characters.js': 'export const maskOf = () => ""',
    'error-boundary.js': 'export const ChatErrorBoundary = ({ children }) => children; export const CardErrorBoundary = ({ children }) => children',
    'enter-key.js': 'export const sendsOnEnter = () => true; export const isImeComposing = () => false',
    'feedback.js': 'export const ErrorToast = () => null',
    'header.js': 'export const InlineCleanHistory = () => null; export const HeaderPill = () => null; export const ConnectionIslandPod = () => null',
    'island.js': 'export const DynamicIsland = () => null',
    'i18n.js': `export const t = (s, vars = {}) => s.replaceAll('{count}', vars.count); export const language = () => "en"`,
    'icons.js': `
      export const ChevronLeftIcon = () => null
      export const ChevronRightIcon = () => null
      export const ArchiveIcon = () => null
      export const BlocksIcon = () => null
      export const ListCheckIcon = () => null
      export const PlugIcon = () => null
      export const PuzzleIcon = () => null
      export const ClockIcon = () => null
      export const HomeIcon = () => null
      export const MicIcon = () => null
      export const SlidersIcon = () => null
      export const DiffIcon = () => null
      export const FileIcon = () => null
      export const FolderIcon = () => null
      export const SearchIcon = () => null
      export const SideIcon = () => null
      export const TerminalIcon = () => null
      export const SidebarIcon = () => ({ type: 'svg', props: { children: [] } })
    `,
    'inbox-summary.js': 'export const InboxIcon = () => null',
    'inks.js': 'export const inkText = () => ""; export const paintCss = () => ""',
    'learning-card.js': 'export const PendingLearning = () => null',
    'mark.js': 'export const lookOf = () => ({ color: "blue", icon: "", image: "" })',
    'model-menu.js': 'export const DeepSeekSignIn = () => null',
    'motion.js': 'export const SPRING_SLIDE = { duration: 300, easing: "ease" }; export const useLinger = (v) => [v, false]',
    'overlays.js': 'export const Overlays = () => null; export const coversConversation = ui => ui.inbox === true',
    'reload-recovery.js': 'export const ReloadConfirmHost = () => null',
    'overlay-hooks.js': 'export const ESCAPE_PRIORITY = { DRAWER: 10 }; export const useEscape = (fn, active) => { globalThis.__testEscape = active ? fn : null }; export const useCloseLayer = () => {}; export const closeTopCloseLayer = () => false; export const useInert = () => {}',
    'sidebar.js': 'export const AccountLauncher = () => null; export const BotReturn = () => null; export const YouAvatar = () => null; export const TeamSidebar = (props) => ({ type: "team-sidebar", props })',
    'styles.js': 'export const installStyles = () => {}',
    'style-install.js': 'export const installStyles = () => {}',
    'text.js': 'export const MENTION_ORIGIN = "https://bot.mention.invalid/"; export const currentPart = x => x?.sessionId ?? x?.id ?? ""',
    'themes.js': 'export const allThemes = () => ({ deepseek: {} }); export const effectsOf = () => "full"; export const flatWidthOf = () => 100; export const layoutOf = () => "bubbles"; export const themeCss = () => ""; export const themesOf = () => ({}); export const widthOf = () => 100',
    'appearance.js': 'export const appearanceCss = () => ""; export const backgroundShown = () => false; export const effectiveBackground = () => undefined; export const onSafeAppearance = () => () => {}; export const pictureUrl = () => ""; export const safeAppearance = () => false; export const setPinnedPicture = () => {}; export const watchSafeAppearance = () => () => {}',
    'computer.js': 'export const ComputerIndicator = () => null',
    'api.js': 'export const call = async () => ({})',
    'shared-appearance.js': 'export const readAppearance = value => value ?? {}',
    'mode.js': 'export const paintMode = () => {}',
    'chat.js': 'export const Chat = () => null',
    'classic-sidebar.js': 'export const AgentEmptyHero = () => null; export const ClassicHeader = () => null; export const ClassicSidebar = (props) => ({ type: "classic-sidebar", props })',
    'engine-settings-bridge.js': 'export const useDshSettingsBridge = () => ({})',
    'locale.js': 'export const getAppLocale = () => ({ subscribe: () => () => {} })',
    'plugin-center.js': 'export const PluginCenterPage = () => null',
    'copy.js': 'export const workflowText = value => value',
    'plugin-runtime.js': 'export const pluginRuntime = {}; export const usePluginPage = () => {}',
    'right-panel.js': 'export const WorkspacePaneBody = () => null; export const buildWorkspaceTabs = () => []; export const buildWorkspacePluginMenuItems = () => []',
    'right-panel-tabs.js': 'export const buildWorkspaceTabs = () => []; export const buildWorkspacePluginMenuItems = () => []',
    'retryable-lazy.js': `
      import { Chat } from './chat.js'
      import { LibraryPage } from './library-page.js'
      import { PluginCenterPage } from './plugin-center.js'
      export const createChunkLoader = fn => fn
      export const createRetryableLazy = (_load, loadExport) => loadExport({ Chat, LibraryPage, PluginCenterPage }) ?? (() => null)
    `,
    'shortcuts.js': 'export const ShortcutsDialog = () => null; export const isMacPlatform = () => false; export const matchGlobalShortcut = (...args) => globalThis.__testMatchShortcut?.(...args) ?? null; export const resolveActiveModal = () => null; export const setLiveShortcutContext = () => {}',
    'session-history.js': 'export const attachMouseNavigation = () => () => {}',
    'shortcuts-model.js': 'export const resolveMouseShortcutEvent = () => ({ bound: false }); export const SHORTCUT_BY_ID = {}; export const isCommandAvailable = () => false; export const isShortcutRecording = () => false; export const shortcutsStore = { getSnapshot: () => ({}), subscribe: () => () => {} }; export const visibleClassicSessions = () => []; export const visibleSidebarTargets = () => globalThis.__testSidebarTargets ?? []',
    'sidebar-slots.js': 'export const useSidebarPanel = (_registry, id) => globalThis.__testSidebarPanels?.get(id); export const SidebarFooterActions = () => null; export const SidebarMainPanel = () => null; export const SidebarSlotRows = () => null',
    'slots.js': `
      export const RIGHT_PANE_TAB_SLOT = "rp"
      export const MAIN_PANEL_SLOT = "main"
      export function SlotEntryView() {}
      export const ShellOverlayHost = () => null
      export const SlotErrorBoundary = ({ children }) => children
      export const slots = {
        register(entry, component) {
          globalThis.__testSidebarPanels.set(entry.key, { ...entry, component })
          return () => globalThis.__testSidebarPanels.delete(entry.key)
        },
      }
      export const useSlotEntries = () => []
    `,
    'team.js': 'export const createTeam = () => globalThis.__testTeam',
    'agent-automations.js': 'export const AgentAutomationsPage = () => null',
    'agent-summary.js': 'export const AgentSummaryDock = () => null',
    'library-page.js': 'export const LibraryPage = () => null',
    'agent-summary-button.js': 'export const AgentSummaryButton = () => null',
    'agent-session-mode.js': 'export const AgentSessionMode = () => null',
    'agent-subagents-model.js': 'export const useAgentSubagents = () => null',
    'agent-workspace-dialog.js': 'export const AgentWorkspaceDialog = () => null',
    'native-agent-controls.js': 'export const AgentPermissions = () => null',
    'ui-recovery.js': 'export const uiRecovery = { takeTarget: () => null }',
    'overlay-boundary.js': 'export const OverlayBoundary = ({ children }) => children',
    'window-title.js': 'export const conversationTitleOf = () => ""; export const useWindowTitle = () => {}',
  }
  const { outputFiles: appBundle } = await build({
    entryPoints: [fileURLToPath(new URL('../ui/src/app.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    plugins: [{
      name: 'app-narrow-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\.?\/.+\.js$/ }, (args) => {
          if (args.path.endsWith('/app.js')) return null
          const base = args.path.split('/').pop()
          const key = args.path.includes('shared/appearance.js') ? 'shared-appearance.js' : base
          if (key in appStubs) return { path: key, namespace: 'app-narrow-stub' }
          return null
        })
        bundler.onLoad({ filter: /.*/, namespace: 'app-narrow-stub' }, args => ({ contents: appStubs[args.path], loader: 'js' }))
      },
    }],
  })

  const slots = []
  let idx = 0
  let pendingEffects = []
  let pendingLayout = []
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  class StubComponent {
    constructor(props) { this.props = props; this.state = {} }
  }
  const react = {
    Component: StubComponent,
    Fragment: Symbol('Fragment'),
    Suspense: ({ children }) => children,
    lazy: () => () => null,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next) => {
        slots[i] = typeof next === 'function' ? next(slots[i]) : next
      }]
    },
    useId: () => 'summary-id',
    useRef: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useMemo: (make, deps) => {
      const i = idx++
      const cell = slots[i]
      if (!cell || !sameDeps(cell.deps, deps)) slots[i] = { value: make(), deps }
      return slots[i].value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingEffects.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
    useLayoutEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingLayout.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
  }

  let surfaceMode = 'bot'
  let shownId = 'chat-1'
  let appRoster = { ready: true, readOnly: false, browser: false, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} }
  const sessionHooks = new Map()
  const sessionHook = (id) => {
    if (!sessionHooks.has(id)) sessionHooks.set(id, selector => selector({ id }))
    return sessionHooks.get(id)
  }
  let settingsOpens = 0
  let settings = null
  let inboxOpens = 0
  let inbox = false
  let sidebarPref = 'open'
  let chatCovered = false
  let libraryRequest = null
  let pluginCenterOpen = false
  let sidebarPanelId = null
  let agentPage = null
  const team = {
    start: () => () => {},
    sessionHook,
    chat: { on: () => () => {} },
    snapshots: {
      ui: () => ({ inbox, libraryRequest, pluginCenterOpen, sidebarPanelId, agentPage, settings }),
      roster: () => ({ bots: [], rooms: [], agents: [], byId: {}, roomsById: {} }),
      sessions: () => ({ byId: {}, ids: [] }),
      status: () => new Map(),
      shown: () => shownId,
      surface: () => ({ mode: surfaceMode }),
    },
    hooks: {
      useLayout: selector => selector({ pref: sidebarPref, width: 280 }),
      useSurface: selector => selector({ mode: surfaceMode }),
      useShown: selector => selector(shownId),
      useUi: selector => selector(team.snapshots.ui()),
      useRoster: selector => selector(appRoster),
      useRegistry: selector => selector(0),
      useSessions: selector => selector({ byId: {}, ids: [] }),
      useSessionStatus: selector => selector(new Map()),
      useLive: selector => selector({}),
      useWork: selector => selector({}),
      usePrefs: selector => selector({}),
      useConnection: selector => selector({ status: 'connected' }),
      useNavigationHistory: selector => selector({ back: false, forward: false }),
    },
    actions: {
      setChatCovered(covered) { chatCovered = covered },
      closePanel() {},
      closeAgentWorkspace() {},
      setSidebarPref(pref) { sidebarPref = pref },
      setSidebarWidth() {},
      setLeftDrawer() {},
      toggleLeftHidden() { sidebarPref = sidebarPref === 'hidden' ? 'open' : 'hidden' },
      setSurface(mode) { surfaceMode = mode; libraryRequest = null; inbox = false },
      openSidebarPanel(id) { sidebarPanelId = id; inbox = false; libraryRequest = null; pluginCenterOpen = false; agentPage = null },
      closeSidebarPanel() { sidebarPanelId = null },
      openAutomations() { agentPage = 'automations'; libraryRequest = null; pluginCenterOpen = false; sidebarPanelId = null },
      closeAgentPage() { agentPage = null },
      openLibrary(request) { libraryRequest = request ? { ...request, mode: 'reference' } : { mode: 'library' }; inbox = false; pluginCenterOpen = false; sidebarPanelId = null; agentPage = null; return true },
      closeLibrary() { libraryRequest = null },
      openPluginCenter() { pluginCenterOpen = true; libraryRequest = null; inbox = false; sidebarPanelId = null; agentPage = null },
      closePluginCenter() { pluginCenterOpen = false },
      openSession(id) { shownId = id },
      openAgent() {},
      openInbox() { inboxOpens += 1; inbox = true; libraryRequest = null; pluginCenterOpen = false; sidebarPanelId = null },
      closeInbox() { inbox = false },
      openSettings() { settingsOpens += 1 },
      selectPanel() {},
      openNewChat() {},
      openPalette() {},
      openAgentSession() {},
      isAgentSession() { return false },
      refreshAgentSideChats: async () => [],
      newAgentSession() {},
      addAgent() {},
      closeShortcuts() {},
      openShortcuts() {},
      reconnectFeed() {},
      refreshLocale() {},
      refreshClassicSessions() {},
      startPresetCreator() {},
    },
  }

  const winListeners = new Map()
  const winEvents = []
  const win = {
    innerWidth: 600,
    dispatchEvent(event) {
      winEvents.push(event.type)
      for (const listener of winListeners.get(event.type) ?? []) listener(event)
      return true
    },
    addEventListener: (k, fn) => {
      const list = winListeners.get(k) ?? []
      list.push(fn)
      winListeners.set(k, list)
    },
    removeEventListener: (k, fn) => {
      const list = winListeners.get(k)
      if (!list) return
      const at = list.indexOf(fn)
      if (at !== -1) list.splice(at, 1)
    },
  }
  const docListeners = new Map()
  const doc = {
    dispatchEvent(event) {
      for (const listener of docListeners.get(event.type) ?? []) listener(event)
      return true
    },
    documentElement: { hasAttribute: () => false, dataset: {}, style: { setProperty() {} } },
    body: { dataset: {}, toggleAttribute() {}, style: { setProperty() {}, removeProperty() {} } },
    activeElement: null,
    head: { append() {} },
    createElement: () => ({ textContent: '', remove() {} }),
    addEventListener: (k, fn) => {
      const list = docListeners.get(k) ?? []
      list.push(fn)
      docListeners.set(k, list)
    },
    removeEventListener: (k, fn) => {
      const list = docListeners.get(k)
      if (!list) return
      const at = list.indexOf(fn)
      if (at !== -1) list.splice(at, 1)
    },
    querySelector: () => null,
  }
  doc.activeElement = doc.body
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    window: win,
    document: doc,
    Event,
    navigator: { platform: 'MacIntel', userAgent: 'Mac' },
    __testTeam: team,
    __testSidebarPanels: new Map(),
    __testEscape: null,
    __testMatchShortcut: null,
  }
  runInNewContext(appBundle[0].text, sandbox)
  const { App } = mod.exports

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    const children = node.props?.children
    if (children !== undefined) findAll(children, pred, out)
    return out
  }

  let focusCalls = 0
  const render = () => {
    let tree
    for (let pass = 0; pass < 4; pass += 1) {
      idx = 0
      pendingEffects = []
      pendingLayout = []
      tree = App()
      const menuBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0]
      // Attach ref before layout effects run, matching React's commit phase.
      if (menuBtn?.props?.ref) {
        menuBtn.props.ref.current = { focus() { focusCalls += 1 } }
      }
      const layout = pendingLayout
      const effects = pendingEffects
      pendingLayout = []
      pendingEffects = []
      for (const fn of layout) fn()
      for (const fn of effects) fn()
      if (layout.length === 0 && effects.length === 0) break
    }
    return tree
  }

  // 1. Narrow closed: mobile menu button is mounted, scrim is absent.
  let tree = render()
  const appearanceEvents = () => winEvents.filter(type => type === 'ds-bot:appearance-changed').length
  assert.equal(appearanceEvents(), 1)
  tree = render()
  assert.equal(appearanceEvents(), 1, 'unchanged appearance should produce no extra native updates')
  const initialRoster = appRoster
  appRoster = { ...appRoster, prefs: { appearance: { css: '.dsb-titlebar { color: rgb(100, 150, 200) }' } } }
  tree = render()
  assert.equal(appearanceEvents(), 2, 'constructed stylesheet changes should notify the native caption bridge')
  appRoster = initialRoster
  tree = render()
  assert.equal(appearanceEvents(), 3, 'removing the user stylesheet should restore the native caption ink')
  const rail = () => {
    const entry = findAll(tree, n => n.type?.name === 'NavigationRail')[0]
    return entry.type(entry.props)
  }
  const railTools = () => Array.from(rail().props.children.filter(Boolean), node => (
    typeof node.type === 'function' ? node.type(node.props) : node
  ))
  const tool = id => railTools().find(node => node.props['data-tool'] === id)
  const pressTool = (id) => {
    tool(id).props.onClick()
    tree = render()
  }
  let menuBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')
  assert.equal(menuBtn.length, 1)
  assert.equal(menuBtn[0].props['aria-expanded'], false)
  assert.equal(findAll(tree, n => n.props?.className === 'dsb-drawer-scrim').length, 0)
  assert.equal(focusCalls, 0)

  // 2. Open drawer: mobile menu button unmounts so it cannot bleed through or trap tab focus.
  menuBtn[0].props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 0)
  let scrim = findAll(tree, n => n.props?.className === 'dsb-drawer-scrim')
  assert.equal(scrim.length, 1)

  // 3. Dismiss via scrim click: button remounts and restores keyboard focus.
  scrim[0].props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 1)

  // 4. Re-open and dismiss via Escape: button remounts and restores focus.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  assert.equal(typeof sandbox.__testEscape, 'function')
  sandbox.__testEscape()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 2)

  // 5. Re-open and dismiss via Bot drawer collapse button (toggleLeftHidden): restores focus.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  const sidebarNode = findAll(tree, n => n.type?.name === 'TeamSidebar')[0]
  sidebarNode.props.actions.toggleLeftHidden()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 3)

  // 6. Re-open and open Settings: closes drawer without stealing focus back to .dsb-mobile-menu.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  findAll(tree, n => n.type?.name === 'TeamSidebar')[0].props.actions.openSettings()
  tree = render()
  assert.equal(settingsOpens, 1)
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 3)

  // 7. Re-open and pick a Bot row (mirrors TeamSidebar.navigate: openSession + setLeftDrawer(false)
  // in the same event): closes drawer and switches chat without stealing focus to .dsb-mobile-menu.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  const rowSidebar = findAll(tree, n => n.type?.name === 'TeamSidebar')[0]
  rowSidebar.props.actions.openSession('chat-2')
  rowSidebar.props.actions.setLeftDrawer(false)
  tree = render()
  assert.equal(shownId, 'chat-2')
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 3)

  // 7b. Re-open and pick Inbox from the tool strip. This closes the drawer
  // without stealing focus back to the drawer toggle.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  pressTool('inbox')
  assert.equal(inboxOpens, 1)
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 3)
  pressTool('conversations')

  await t.test('MoMo Go opens from the narrow Bot drawer and yields to settings and Inbox', () => {
    const panel = () => findAll(tree, n => n.type?.name === 'SlotEntryView')[0]
    const previousSession = shownId
    findAll(tree, n => n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
    tree = render()
    pressTool('sayhand')
    assert.equal(tool('sayhand').props['aria-label'], 'MoMo Go')
    assert.equal(tool('sayhand').props['aria-current'], 'page')
    assert.equal(panel().props.entry.key, 'sayhand')
    assert.equal(panel().props.owner.covered, false)
    assert.equal(chatCovered, true)
    assert.equal(findAll(tree, n => n.props?.className === 'dsb-drawer-scrim' || n.props?.className === 'dsb-mobile-menu').length, 0)
    settings = 'general'
    tree = render()
    assert.equal(panel().props.owner.covered, true)
    settings = null
    tree = render()
    assert.equal(panel().props.owner.covered, false)
    pressTool('inbox')
    assert.equal(panel(), undefined)
    pressTool('conversations')
    assert.equal(chatCovered, false)
    assert.equal(shownId, previousSession)
  })

  // 7c. Re-open and dismiss via drag-to-rail (`setLeftDrawer(false)` then `setSidebarPref('rail')`
  // in the same event): second dismiss preserves the pending focus restore.
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  const dragSidebar = findAll(tree, n => n.type?.name === 'TeamSidebar')[0]
  dragSidebar.props.actions.setLeftDrawer(false)
  dragSidebar.props.actions.setSidebarPref('rail')
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 4)

  // 8. Classic mode narrow drawer: collapse from a focused control inside .dsb-side restores focus to .dsb-mobile-menu.
  surfaceMode = 'agent'
  tree = render()
  findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu')[0].props.onClick()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 0)
  doc.activeElement = { closest: sel => sel.includes('.dsb-side') }
  findAll(tree, n => n.type?.name === 'ClassicSidebar')[0].props.actions.toggleSidebar()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 5)

  // 8b. Toggling the narrow drawer twice via the global sidebar shortcut while the composer
  // holds focus must keep focus in the composer (never steal it to .dsb-mobile-menu).
  surfaceMode = 'bot'
  tree = render()
  const composerEl = { closest: () => null }
  doc.activeElement = composerEl
  sandbox.__testMatchShortcut = () => 'sidebar'
  const fireKey = () => {
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn({ defaultPrevented: false, preventDefault() {}, stopPropagation() {}, target: composerEl })
    }
  }
  fireKey()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 0)
  fireKey()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 1)
  assert.equal(focusCalls, 5)
  sandbox.__testMatchShortcut = null
  doc.activeElement = doc.body

  // 9. Wide viewport: .dsb-mobile-menu is never mounted.
  win.innerWidth = 1280
  for (const fn of [...(winListeners.get('resize') ?? [])]) fn()
  tree = render()
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-mobile-menu').length, 0)

  sandbox.__testSidebarPanels.set('sample', { key: 'sample' })
  const panelNode = () => findAll(tree, n => n.type?.name === 'SidebarMainPanel')[0]
  const chatSeat = () => findAll(tree, n => n.props?.className === 'dsb-conversation-seat')[0]
  const botSidebar = () => findAll(tree, n => n.type?.name === 'TeamSidebar')[0]
  const classicSidebar = () => findAll(tree, n => n.type?.name === 'ClassicSidebar')[0]
  assert.equal(botSidebar().props.renderFooterActions(false).props.wide, false)
  const botSidebarSlots = () => botSidebar().props.renderPluginRows(true)
  assert.equal(botSidebarSlots().type.name, 'SidebarSlotRows')
  botSidebarSlots().props.onSelectPanel('sample')
  tree = render()
  assert.equal(panelNode().props.entry.key, 'sample')
  assert.equal(chatSeat().props.hidden, true)
  assert.equal(chatCovered, true)
  panelNode().props.onClose()
  tree = render()
  assert.equal(panelNode(), undefined)
  assert.equal(chatSeat().props.hidden, false)
  assert.equal(chatCovered, false)

  const focusFrames = []
  let composerFocuses = 0
  sandbox.requestAnimationFrame = fn => focusFrames.push(fn)
  doc.querySelector = selector => selector === '[data-bt-composer-input]' && !chatSeat().props.hidden
    ? { focus() { composerFocuses += 1 } }
    : null
  sandbox.__testSidebarTargets = [{ id: shownId, kind: 'bot' }]
  for (const shortcut of ['focus-composer', 'switch-bot-1']) {
    botSidebarSlots().props.onSelectPanel('sample')
    tree = render()
    assert.equal(chatSeat().props.hidden, true)
    sandbox.__testMatchShortcut = () => shortcut
    fireKey()
    tree = render()
    assert.equal(chatSeat().props.hidden, false, shortcut)
    assert.equal(focusFrames.length, 1)
    focusFrames.shift()()
  }
  assert.equal(composerFocuses, 2)
  sandbox.__testMatchShortcut = null

  await t.test('the tool strip stays visible and follows the active destination in both modes', () => {
    const section = className => findAll(tree, node => node.props?.className === className)[0]
    const libraryPanel = () => findAll(tree, node => node.type?.name === 'LibraryPage')[0]
    const selected = () => railTools()
      .filter(node => node.props['aria-current'] === 'page')
      .map(node => node.props['data-tool'])
    const toolIds = () => railTools().map(node => node.props['data-tool'])
    const previousSession = shownId

    appRoster = { ...appRoster, inbox: { count: 2 } }
    tree = render()
    assert.deepEqual(toolIds(), ['conversations', 'sayhand', 'inbox', 'plugins', 'library', 'settings'])
    assert.deepEqual(selected(), ['conversations'])
    assert.equal(tool('inbox').props['aria-label'], 'Inbox, 2 waiting for you')
    assert.equal(findAll(tool('inbox'), node => node.props?.className === 'dsb-nav-pending').length, 1)
    assert.equal(findAll(tool('settings'), node => node.type?.name === 'AccountLauncher').length, 1)
    assert.equal(botSidebar().props.externalNavigation, true)
    assert.equal(botSidebar().props.wide, true)
    botSidebar().props.actions.toggleLeftHidden()
    tree = render()
    assert.equal(botSidebar().props.wide, false)
    assert.equal(botSidebar().props.useSidebarPref(pref => pref), 'hidden')
    assert.deepEqual(toolIds(), ['conversations', 'sayhand', 'inbox', 'plugins', 'library', 'settings'])

    pressTool('inbox')
    assert.deepEqual(selected(), ['inbox'])
    assert.ok(section('dsb-inbox-page'))
    assert.equal(findAll(tree, node => node.type === 'main')[0].props['aria-hidden'], undefined)
    assert.equal(chatSeat().props.hidden, true)
    pressTool('library')
    assert.deepEqual(selected(), ['library'])
    assert.equal(section('dsb-inbox-page'), undefined)
    assert.equal(libraryPanel().props.active, true)
    assert.equal(botSidebar().props.showChatSelection, false)
    assert.equal(chatCovered, true)
    pressTool('plugins')
    assert.deepEqual(selected(), ['plugins'])
    assert.equal(libraryPanel().props.active, false)
    assert.equal(chatSeat().props.hidden, true)
    assert.equal(botSidebar().props.navigation.type.name, 'PluginCenterNav')
    const pluginPage = () => findAll(tree, node => node.type?.name === 'PluginCenterPage')[0]
    assert.equal(pluginPage().props.surfaceMode, 'bot')
    assert.equal(pluginPage().props.compact, true)
    pressTool('inbox')
    assert.equal(pluginPage(), undefined)
    assert.deepEqual(selected(), ['inbox'])
    assert.equal(libraryPanel().props.active, false)
    pressTool('conversations')
    assert.deepEqual(selected(), ['conversations'])
    assert.equal(chatSeat().props.hidden, false)
    assert.equal(shownId, previousSession)

    team.actions.openLibrary({ sessionId: shownId })
    tree = render()
    assert.deepEqual(selected(), [], 'the attachment picker does not select the Library destination')
    pressTool('library')
    assert.deepEqual(selected(), ['library'])
    team.actions.setSurface('agent')
    tree = render()
    assert.deepEqual(toolIds(), ['conversations', 'sayhand', 'automations', 'plugins', 'library', 'settings'])
    assert.deepEqual(selected(), ['conversations'])
    assert.equal(libraryPanel().props.active, false, 'mode changes leave the Library mounted and inactive')
    assert.equal(chatSeat().props.hidden, false)
    assert.equal(section('dsb-side').props.inert, true)

    pressTool('automations')
    assert.deepEqual(selected(), ['automations'])
    assert.ok(section('dsb-agent-page'))
    assert.equal(chatSeat().props.hidden, true)
    assert.equal(classicSidebar().props.showChatSelection, false)
    pressTool('plugins')
    assert.deepEqual(selected(), ['plugins'])
    assert.equal(section('dsb-agent-page'), undefined)
    assert.equal(pluginPage().props.surfaceMode, 'agent')
    assert.equal(pluginPage().props.currentSessionId, previousSession)
    pressTool('library')
    assert.equal(pluginPage(), undefined)
    assert.deepEqual(selected(), ['library'])
    assert.equal(section('dsb-agent-page'), undefined)
    pressTool('automations')
    assert.deepEqual(selected(), ['automations'])
    assert.equal(libraryPanel().props.active, false)
    pressTool('conversations')
    assert.deepEqual(selected(), ['conversations'])
    assert.equal(chatSeat().props.hidden, false)
    assert.equal(shownId, previousSession)
    pressTool('library')
    libraryPanel().props.onClose()
    tree = render()
    assert.deepEqual(selected(), ['conversations'])
    assert.equal(libraryPanel().props.active, false)
    assert.equal(chatSeat().props.hidden, false)
    classicSidebar().props.actions.toggleSidebar()
    tree = render()
    assert.equal(section('dsb-side').props.inert, undefined)
    sandbox.dsBotApp = { applicationMenu() {} }
    const titlebar = () => findAll(tree, node => node.type?.name === 'DesktopTitlebar')[0]
    pressTool('sayhand')
    assert.deepEqual(selected(), ['sayhand'])
    assert.equal(titlebar().props.sidebarDisabled, true)
    assert.equal(findAll(titlebar(), node => node.type?.name === 'HistoryButtons').length, 1)
    assert.equal(section('dsb-side').props.inert, true)
    assert.equal(chatSeat().props.hidden, true)
    pressTool('automations')
    assert.deepEqual(selected(), ['automations'])
    assert.equal(titlebar().props.sidebarDisabled, false)
    assert.equal(section('dsb-side').props.inert, undefined)
    pressTool('sayhand')
    assert.equal(section('dsb-agent-page'), undefined)
    pressTool('conversations')
    assert.equal(chatSeat().props.hidden, false)
    assert.equal(shownId, previousSession)
    delete sandbox.dsBotApp
  })

  await t.test('the Flow rail entry tracks enablement and disabling an open canvas returns to the same chat', async () => {
    const previousSession = shownId
    let publish
    let initial
    sandbox.dsBotApp = { flow: {
      onStatus(listener) { publish = listener; return () => { publish = null } },
      status: () => new Promise(resolve => { initial = resolve }),
    } }
    tree = render()
    assert.equal(tool('momo-flow'), undefined)
    publish({ installed: true, enabled: true, state: 'stopped' })
    initial({ installed: false, enabled: false, state: 'uninstalled' })
    await tick()
    tree = render()
    assert.deepEqual(railTools().map(node => node.props['data-tool']), ['conversations', 'sayhand', 'automations', 'plugins', 'library', 'momo-flow', 'settings'])
    pressTool('momo-flow')
    const panel = () => findAll(tree, n => n.type?.name === 'SlotEntryView')[0]
    assert.equal(panel().props.entry.key, 'momo-flow')
    assert.equal(panel().props.owner.covered, false)
    assert.equal(chatSeat().props.hidden, true)
    assert.equal(tool('momo-flow').props['aria-current'], 'page')
    pressTool('plugins')
    assert.equal(panel(), undefined)
    surfaceMode = 'bot'
    tree = render()
    assert.equal(tool('momo-flow').props['aria-label'], 'MoMo Flow')
    pressTool('momo-flow')
    publish({ installed: true, enabled: false, state: 'disabled' })
    tree = render()
    assert.equal(tool('momo-flow'), undefined)
    assert.equal(panel(), undefined)
    assert.equal(chatSeat().props.hidden, false)
    assert.equal(shownId, previousSession)
    publish({ installed: true, enabled: true, state: 'stopped' })
    tree = render()
    assert.equal(tool('momo-flow').props['aria-current'], undefined)
    publish({ installed: false, enabled: false, state: 'uninstalled' })
    tree = render()
    assert.equal(tool('momo-flow'), undefined)
    delete sandbox.dsBotApp
    tree = render()
    assert.equal(publish, null)
  })

  surfaceMode = 'agent'
  tree = render()
  assert.equal(findAll(tree, n => n.type?.name === 'SidebarFooterActions')[0].props.wide, true)
  assert.equal(classicSidebar().props.pluginRows.type.name, 'SidebarSlotRows')
  classicSidebar().props.pluginRows.props.onSelectPanel('sample')
  tree = render()
  assert.equal(panelNode().props.entry.key, 'sample')
  sandbox.__testSidebarPanels.delete('sample')
  tree = render()
  assert.equal(panelNode(), undefined)
  assert.equal(chatCovered, false)

  const feedback = () => findAll(tree, n => n.type?.name === 'ActivityIndicator')
  assert.equal(feedback().length, 0, 'Bot mode keeps its existing HeaderPill-owned feedback')
  const agent = { id: 'default', name: 'MoMo agent', sessions: ['agent-one', 'agent-two'] }
  appRoster = { ...appRoster, agents: [agent], agentsById: { default: agent }, agentOf: { 'agent-one': 'default', 'agent-two': 'default' } }
  shownId = 'agent-one'
  tree = render()
  assert.equal(feedback().length, 0, 'Agent activity belongs to the transcript, so the header must not mount a duplicate')
  const currentChat = () => findAll(tree, n => n.type?.name === 'Chat')[0]
  const currentHeader = () => findAll(tree, n => n.type?.name === 'ClassicHeader')[0]
  assert.equal(currentChat().props.sessionId, 'agent-one')
  assert.equal(currentChat().props.classic, true)
  assert.equal(currentChat().props.team, team)
  assert.equal(currentHeader().props.sessionId, 'agent-one')

  const parentChat = currentChat()
  parentChat.props.onViewingSubagentChange(true)
  tree = render()
  assert.equal(feedback().length, 0, 'opening a child transcript must not restore parent activity in the header')
  assert.equal(currentChat().props.sessionId, 'agent-one', 'Chat retains the parent identity while its own viewer selects the child')
  parentChat.props.onViewingSubagentChange(false)
  tree = render()
  assert.equal(feedback().length, 0)

  appRoster = { ...appRoster, readOnly: true }
  tree = render()
  assert.equal(feedback().length, 0)
  assert.equal(currentChat().props.team, team, 'read-only transcripts still receive the team that owns their viewed-session status')
  assert.equal(currentHeader().props.readOnly, true)
  appRoster = { ...appRoster, readOnly: false }
  shownId = 'agent-two'
  tree = render()
  assert.equal(feedback().length, 0)
  assert.equal(currentChat().props.sessionId, 'agent-two', 'switching sessions routes the transcript to the destination')
  assert.equal(currentHeader().props.sessionId, 'agent-two')
  assert.equal(currentHeader().props.readOnly, false)

  shownId = 'chat-1'
  surfaceMode = 'bot'
  tree = render()
  assert.equal(feedback().length, 0, 'returning to a Bot leaves no duplicate Agent indicator')
  const botPill = findAll(tree, n => n.type?.name === 'HeaderPill')[0]
  assert.equal(botPill.props.sessionId, 'chat-1')
  assert.equal(botPill.props.useSession, sessionHook('chat-1'), 'Bot mode retains its existing HeaderPill-owned feedback')
})
