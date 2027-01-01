import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostPort } from './host-port.mjs'
import { resolveLocale } from './locale-match.mjs'
import { withinRoot } from './open-in-app.mjs'
import { ownedProcess, prepareProcessHome } from './owned-process.mjs'
import { createToonflowDesktop } from './toonflow-desktop.mjs'

const sessionHeader = 'x-momo-flow-session'
const executable = process.platform === 'win32' ? 'bun.exe' : 'bun'
const preload = fileURLToPath(new URL('./momo-flow-preload.cjs', import.meta.url))
const entry = 'build/server/momo-host.js'
const required = [executable, entry, 'upstream.json', 'build/web/index.html', 'build/tools', 'build/nodes', 'build/ext',
  'build/panel', 'build/mcp/stdio.js', 'build/skills', 'build/multiTenant/installed.json']

// Flow looks for an installed Edge or Chrome in these machine-wide Windows folders.
export function programFolders(parent = process.env) {
  return Object.fromEntries(['ProgramFiles', 'ProgramFiles(x86)'].filter(key => parent[key]).map(key => [key, parent[key]]))
}

// Flow has its own home folder. Canvas import needs these to connect to the user's Chrome or Edge on request.
export async function browserFolders(options) {
  const { userDataRoots } = await import('./browser-sources.mjs')
  const { chrome, edge } = await userDataRoots(options)
  return [...chrome, ...edge]
}

async function launchService(root, runtime, signal, invokeDesktop, distributionOrigin) {
  const env = await prepareProcessHome(join(root, 'home'))
  const port = await hostPort(join(root, 'port.json'))
  const credential = randomBytes(32).toString('hex')
  signal.throwIfAborted()
  const ready = new AbortController()
  let endpoint
  const desktop = await createToonflowDesktop({
    credential,
    invoke(method, ...args) {
      if (method !== 'listening') return invokeDesktop(method, ...args)
      const [bound, mode, adminPath] = args
      if (endpoint || !Number.isInteger(bound) || bound < 1 || bound > 65535 ||
          !['local', 'remote', 'multiTenant'].includes(mode) || (mode === 'local' && bound !== port) ||
          (mode === 'multiTenant' && !/^\/[a-f0-9]{32}$/.test(adminPath))) throw new Error('Invalid MoMo Flow listener.')
      endpoint = { origin: 'http://127.0.0.1:' + bound, mode, adminPath }
      ready.abort()
    },
  })
  const child = ownedProcess(join(runtime, executable), ['--no-env-file', join(runtime, entry)], {
    cwd: runtime,
    env: {
      ...env,
      ...programFolders(),
      PATH: [runtime, process.env.PATH || env.PATH].join(delimiter),
      NODE_ENV: 'production',
      MOMO_DISTRIBUTION_ORIGIN: distributionOrigin,
      TOONFLOW_DATA_DIR: join(root, 'data'),
      MOMO_FLOW_PORT: String(port),
      MOMO_FLOW_PARENT_PID: String(process.pid),
      MOMO_FLOW_SESSION: credential,
      MOMO_FLOW_DESKTOP_ORIGIN: desktop.origin,
      MOMO_FLOW_BROWSERS: JSON.stringify(await browserFolders()),
    },
  })
  const ended = new AbortController()
  void child.finished.then(async () => { ended.abort(); await desktop.close() })
  const waiting = AbortSignal.any([signal, ended.signal, AbortSignal.timeout(90_000), ready.signal])
  try {
    if (!waiting.aborted) await once(waiting, 'abort')
    if (!endpoint) waiting.throwIfAborted()
    return { ...child, ...endpoint, credential }
  } catch (error) {
    await child.stop()
    throw error
  }
}

function panelBounds(rect, window) {
  const zoom = window.webContents.getZoomFactor()
  const [width, height] = window.getContentSize()
  const x = Math.max(0, Math.round(rect.x * zoom))
  const y = Math.max(0, Math.round(rect.y * zoom))
  const right = Math.min(width, Math.round((rect.x + rect.width) * zoom))
  const bottom = Math.min(height, Math.round((rect.y + rect.height) * zoom))
  if (right <= x || bottom <= y) return
  return { x, y, width: right - x, height: bottom - y }
}

async function readFolders(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function accountBalance(quota, billing, locale) {
  if (!Number.isFinite(quota)) return '—'
  const language = resolveLocale(locale)
  const { quotaPerUnit, exchangeRate, currency, currencySymbol } = billing ?? {}
  const rate = exchangeRate ?? (currency === 'USD' ? 1 : undefined)
  const amount = quota / quotaPerUnit * rate
  const options = { maximumFractionDigits: 6 }
  if (Number.isFinite(amount) && quotaPerUnit > 0 && rate > 0) {
    if (/^[A-Z]{3}$/.test(currency)) return amount.toLocaleString(language, { ...options, style: 'currency', currency })
    if (currency === 'CUSTOM' && currencySymbol) return currencySymbol + amount.toLocaleString(language, options)
  }
  const units = language === 'zh' ? '额度单位' : language === 'zh-TW' ? '額度單位' : 'quota units'
  return quota.toLocaleString(language) + ' ' + units
}

export function createFlowHost({
  root, runtime, window, WebContentsView, partition, openExternal, configureSession,
  account, cloudIdentity, locale, onOpenAccount,
  onStatus, launch = launchService, prepare, component, distributionOrigin, shell, dialog, clipboard, nativeImage, Notification,
}) {
  const marker = join(root, 'installed')
  const disabled = join(root, 'disabled')
  const foldersFile = join(root, 'folders.json')
  let picking = false
  let installed = !component?.status().removed && (existsSync(marker) || component?.isBundled() === true)
  let enabled = installed && !existsSync(disabled)
  const idle = () => installed ? (enabled ? 'stopped' : 'disabled') : 'uninstalled'
  let status = { installed, enabled, state: idle() }
  let service
  let view
  let attached
  let placement
  let opening = new AbortController()
  let closed = false
  let queue = Promise.resolve()
  let invalidating = false
  let refreshing
  let signInFromFlow = false
  const unsubscribe = account?.subscribe(({ state }) => {
    // Revocation starts before the account store clears its current identity.
    invalidating = state === 'invalidating'
    sendAccount()
  })

  function accountSnapshot() {
    const { state, issuer, account: user, billing } = account.status()
    if (invalidating || user?.id !== cloudIdentity?.id || (user && issuer !== cloudIdentity?.issuer)) return { state: 'signed-out' }
    if (state !== 'connected') return { state }
    if (!user) return { state: 'signed-out' }
    return { state, displayName: user.displayName, username: user.username, balance: accountBalance(user.quota, billing, locale) }
  }

  function accountPage(contents, frame) {
    return !closed && service?.mode === 'local' && contents === view?.webContents && !contents.isDestroyed()
      && frame && frame === contents.mainFrame && frame.url.split('#')[0] === service.origin + '/?desktop=1'
  }

  function sendAccount() {
    if (!account || !visible() || service?.mode !== 'local') return
    const contents = view.webContents
    try {
      const frame = contents.mainFrame
      if (accountPage(contents, frame)) frame.send('flow:account-changed', accountSnapshot())
    } catch { /* The guest can disappear independently of the account update. */ }
  }

  function installAccount(contents) {
    contents.ipc.handle('flow:account', async (event, action) => {
      const frame = event.senderFrame
      const trusted = () => event.sender === contents && accountPage(contents, frame)
      if (action === 'open') {
        if (!visible() || !trusted() || !onOpenAccount?.()) return false
        signInFromFlow = !cloudIdentity
        return true
      }
      // Vue requests its initial snapshot while loadURL is still pending.
      if (!trusted() || (!visible() && !placement)) return { state: 'signed-out' }
      const current = accountSnapshot()
      if (action === 'get') return current
      if (action !== 'refresh' || !visible() || !cloudIdentity ||
          !['connected', 'expired', 'unavailable'].includes(current.state)) return current
      refreshing ??= account.refresh().then(() => true, () => false).finally(() => { refreshing = undefined })
      const refreshed = await refreshing
      if (!visible() || !trusted()) return { state: 'signed-out' }
      const next = accountSnapshot()
      // A network failure can leave the manager connected with a cached balance.
      return !refreshed && next.state === 'connected' ? { state: 'unavailable' } : next
    })
  }

  function publish(state, error) {
    status = { installed, enabled, state, ...(error && { error }) }
    onStatus(status)
  }

  function hide() {
    placement = undefined
    if (attached && !attached.isDestroyed()) {
      attached.contentView.removeChildView(view)
      if (!view.webContents.isDestroyed() && view.webContents.isFocused()) attached.webContents.focus()
    }
    attached = undefined
    return status
  }

  function disposeView() {
    signInFromFlow = false
    hide()
    const contents = view?.webContents
    view = undefined
    if (contents && !contents.isDestroyed()) {
      contents.session.webRequest.onBeforeSendHeaders(null)
      contents.close()
    }
  }

  function failedView(contents) {
    if (contents !== view?.webContents) return
    disposeView()
    publish('error', 'view')
  }

  function visible() {
    return !closed && attached && view && !view.webContents.isDestroyed()
  }

  async function pickFolder() {
    if (!visible() || picking) return null
    picking = true
    try {
      const contents = view.webContents
      const { canceled, filePaths } = await dialog.showOpenDialog(attached, {
        defaultPath: homedir(), properties: ['openDirectory', 'createDirectory'],
      })
      if (canceled || !filePaths[0] || !visible() || view.webContents !== contents) return null
      const folder = await realpath(filePaths[0])
      if (!(await stat(folder)).isDirectory()) throw new Error('Choose a folder.')
      const folders = await readFolders(foldersFile)
      if (!folders.includes(folder)) {
        const temporary = foldersFile + '.tmp'
        await writeFile(temporary, JSON.stringify([...folders, folder]), { mode: 0o600 })
        await rename(temporary, foldersFile)
      }
      return folder
    } finally {
      picking = false
    }
  }

  async function reveal(path, open) {
    if (!visible() || typeof path !== 'string' || !isAbsolute(path)) throw new Error('Invalid project path.')
    const target = await realpath(path)
    const managed = join(await realpath(root), 'data', 'workspaces')
    const folders = await readFolders(foldersFile)
    if (![managed, ...folders].some(folder => withinRoot(target, folder))) throw new Error('Choose the project folder first.')
    if (!visible()) return
    if (!open) return shell.showItemInFolder(target)
    if (!(await stat(target)).isDirectory() || await shell.openPath(target)) throw new Error('Cannot open the folder.')
  }

  async function invokeDesktop(method, ...args) {
    if (!visible()) throw new Error('Open MoMo Flow first.')
    if (method === 'selectDirectory') return pickFolder()
    if (method === 'reveal') return reveal(...args)
    if (method === 'openDevTools') return view.webContents.openDevTools({ mode: 'detach' })
    if (method === 'openUrl') {
      const url = URL.parse(args[0])
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid URL.')
      return openExternal(url.href)
    }
    if (method === 'selectProviderFile') {
      const { canceled, filePaths } = await dialog.showOpenDialog(attached, {
        defaultPath: homedir(), properties: ['openFile'], filters: [{ name: 'TypeScript', extensions: ['ts'] }],
      })
      return canceled ? null : filePaths[0] ?? null
    }
    if (method === 'selectSaveFile') {
      const name = args[0]
      if (typeof name !== 'string' || !name || name.length > 240 || /[\\/:*?"<>|\u0000-\u001f]/.test(name)) throw new Error('Invalid file name.')
      const { canceled, filePath } = await dialog.showSaveDialog(attached, { defaultPath: name })
      return canceled ? null : filePath ?? null
    }
    if (method === 'readClipboard') {
      const image = clipboard.readImage()
      return { text: clipboard.readText(), image: image.isEmpty() ? null : image.toPNG().toString('base64') }
    }
    if (method === 'writeClipboardText' && typeof args[0] === 'string') return clipboard.writeText(args[0])
    if (method === 'writeClipboardImage' && typeof args[0] === 'string') {
      const image = nativeImage.createFromBuffer(Buffer.from(args[0], 'base64'))
      if (image.isEmpty()) throw new Error('Invalid clipboard image.')
      return clipboard.writeImage(image)
    }
    if (method === 'showNotification') {
      const options = args[0]
      if (typeof options?.title !== 'string' || options.title.length > 300 || (options.body && typeof options.body !== 'string')) throw new Error('Invalid notification.')
      const title = options.title.replace(/^Toonflow\b/i, 'MoMo Flow')
      new Notification({ title, body: options.body, silent: options.silent === true }).show()
      return
    }
    throw new Error('Unsupported MoMo Flow desktop action.')
  }

  function installDesktopActions(contents, local) {
    const active = event => visible() && contents === view?.webContents
      && event.sender === contents && event.senderFrame === contents.mainFrame && local(contents.mainFrame.url)
    contents.ipc.handle('flow:window-control', (event, action) => {
      if (!active(event)) return
      if (action === 'minimize') attached.minimize()
      else if (action === 'toggleMaximize') {
        if (attached.isMaximized()) attached.unmaximize()
        else attached.maximize()
      } else if (action === 'close') attached.close()
      return { maximized: attached?.isMaximized() === true, fullScreen: attached?.isFullScreen() === true }
    })
  }

  async function createView(signal) {
    const { origin, mode, adminPath } = service
    const tenant = mode === 'multiTenant'
    const remote = mode === 'remote'
    const withAccount = mode === 'local' && Boolean(account)
    const guestPartition = remote ? 'toonflow-device-' + randomUUID() : tenant ? partition + '-site' : partition
    view = new WebContentsView({
      webPreferences: { partition: guestPartition, preload: tenant ? undefined : preload,
        additionalArguments: withAccount ? ['--momo-flow-origin=' + origin] : [],
        contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
    })
    const contents = view.webContents
    const local = url => url?.startsWith(origin + '/') && URL.parse(url)?.origin === origin
    if (!tenant) installDesktopActions(contents, local)
    if (withAccount) installAccount(contents)
    contents.on('render-process-gone', () => failedView(contents))
    contents.on('will-attach-webview', event => event.preventDefault())
    function openLink(url) {
      const target = URL.parse(url)
      if (target && ['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) openExternal(target.href)
    }
    contents.on('will-navigate', (event, url) => {
      const target = event.url ?? url
      if (local(target)) return
      event.preventDefault()
      openLink(target)
    })
    contents.on('will-redirect', (event, url) => {
      if (event.isMainFrame && !local(event.url ?? url)) event.preventDefault()
    })
    contents.setWindowOpenHandler(({ url }) => {
      if (local(url)) contents.downloadURL(url)
      else openLink(url)
      return { action: 'deny' }
    })
    await configureSession(contents.session, () => origin,
      () => visible() && view.webContents === contents ? contents : undefined, mode)
    signal.throwIfAborted()
    // Never pass the local session credential through a URL, preload or redirect.
    contents.session.webRequest.onBeforeSendHeaders((details, reply) => {
      const headers = details.requestHeaders
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === sessionHeader) delete headers[name]
      }
      if (!tenant && service && contents === view?.webContents && local(details.url) && details.webContentsId === contents.id) {
        headers[sessionHeader] = service.credential
      }
      reply({ requestHeaders: headers })
    })
    const abort = () => { if (!contents.isDestroyed()) contents.stop() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const path = tenant ? adminPath : remote ? '/?desktop=1&remote=1' : '/?desktop=1'
      await contents.loadURL(origin + path)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  function place() {
    const owner = window()
    if (!placement || !owner || owner.isDestroyed() || !view) return
    const bounds = panelBounds(placement, owner)
    if (!bounds) return hide()
    view.setBounds(bounds)
    if (!attached) {
      // Configuring a server or retrying login can publish signed-out while
      // account settings are open. End the request when the guest returns.
      if (signInFromFlow && account.status().state !== 'authorizing') signInFromFlow = false
      owner.contentView.addChildView(view)
      attached = owner
      view.webContents.focus()
      sendAccount()
    }
  }

  async function stop() {
    disposeView()
    const current = service
    service = undefined
    await current?.stop()
  }

  async function prepareRuntime(signal) {
    if (!component) return prepare?.(signal)
    // A download can also belong to the component manager. Stop waiting for it
    // when Flow stops without cancelling that manager's job.
    const listener = new AbortController()
    try {
      const stopped = once(signal, 'abort', { signal: listener.signal }).then(() => signal.throwIfAborted())
      runtime = await Promise.race([component.ensure(), stopped])
    } finally {
      listener.abort()
    }
  }

  async function run(action, signal) {
    if (action === 'enable') {
      if (!installed || enabled) return
      await rm(disabled, { force: true })
      enabled = true
      publish(idle())
      return
    }
    if (action === 'uninstall' || action === 'disable' || action === 'stop') {
      if (action === 'disable') {
        if (!enabled) return
        await mkdir(root, { recursive: true, mode: 0o700 })
        await writeFile(disabled, '', { mode: 0o600 })
        enabled = false
      }
      await stop()
      if (action === 'uninstall') {
        try {
          await component?.remove()
          await rm(marker, { force: true })
          installed = enabled = false
        } finally {
          if (component?.status().removed) installed = enabled = false
        }
      }
      publish(idle())
      return
    }
    if (action === 'install') {
      if (installed && status.state !== 'error' && (!component || component.directory())) return
      publish('installing')
      if (service) await stop()
      if (!installed) await rm(disabled, { force: true })
    } else if (!enabled || (action === 'show' && !placement)) return
    if (!service) {
      if (action !== 'install') publish('starting')
      try {
        signal.throwIfAborted()
        await prepareRuntime(signal)
        signal.throwIfAborted()
      } catch (error) {
        if (signal.aborted || ['paused', 'cancelled'].includes(error.code)) return publish(idle())
        return publish('error', 'runtime')
      }
      if (!required.every(name => existsSync(join(runtime, name)))) return publish('error', 'runtime')
      if (action === 'install') {
        await mkdir(join(root, 'data'), { recursive: true, mode: 0o700 })
        signal.throwIfAborted()
        await writeFile(marker, '', { mode: 0o600 })
        if (!installed) enabled = true
        installed = true
        publish(idle())
        return
      }
      let current
      try {
        current = await launch(root, runtime, signal, invokeDesktop, distributionOrigin)
      } catch (error) {
        if (!signal.aborted) await component?.rollback()
        throw error
      }
      service = current
      await component?.confirm()
      void current.finished.then(result => {
        if (current !== service) return
        const rect = placement
        service = undefined
        disposeView()
        if (result?.code === 99 && !closed && enabled) {
          void dispatch(rect ? 'show' : 'start', rect)
          return
        }
        publish('error', 'stopped')
      })
    }
    signal.throwIfAborted()
    if (action === 'show' && placement) {
      try {
        if (!view) await createView(signal)
        signal.throwIfAborted()
        place()
      } catch {
        disposeView()
        if (service && !signal.aborted) publish('error', 'view')
        return
      }
    }
    if (service && status.state !== 'running') publish('running')
  }

  function dispatch(action, rect) {
    if (action === 'status' || closed) return Promise.resolve(status)
    if (action === 'hide') return Promise.resolve(hide())
    const starts = ['show', 'start', 'install'].includes(action)
    const stops = ['stop', 'disable', 'uninstall'].includes(action)
    if (!starts && !stops && action !== 'enable') throw new Error('Invalid Flow action.')
    if (action === 'show') {
      if (!enabled) return Promise.resolve(status)
      if (![rect?.x, rect?.y, rect?.width, rect?.height].every(Number.isFinite) || rect.width < 1 || rect.height < 1) {
        return Promise.resolve(hide())
      }
      placement = rect
    }
    if (stops) {
      hide()
      opening.abort()
      opening = new AbortController()
      if (action === 'uninstall') void component?.interrupt('cancelled').catch(() => {})
    }
    // Placement may change during startup. Only attach at the most recent visible rectangle.
    const { signal } = opening
    queue = queue.then(async () => {
      if (closed || (starts && signal.aborted)) return status
      try {
        await run(action, signal)
      } catch {
        if (!starts || !signal.aborted) publish('error', ['show', 'start', 'stop'].includes(action) ? 'startup' : 'install')
      }
      return status
    })
    return queue
  }

  return {
    dispatch, hide,
    async enableAfterSignIn(target) {
      // A previous uninstall leaves the profile directory in place. Only carry
      // the user's choice into a new profile when they sign in from Flow.
      if (!signInFromFlow || closed || !enabled) return
      signInFromFlow = false
      if (existsSync(target)) return
      await mkdir(join(target, 'data'), { recursive: true, mode: 0o700 })
      await writeFile(join(target, 'installed'), '', { flag: 'wx', mode: 0o600 })
    },
    async close() {
      closed = true
      unsubscribe?.()
      opening.abort()
      hide()
      await queue
      await stop()
    },
  }
}
