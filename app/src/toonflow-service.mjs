// Desktop bridge for the embedded MoMo Flow service.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { posix, resolve } from 'node:path'
import express from 'express'
import { writeAtomic } from '@toonflow/file'
import { setRuntimeHost } from '@toonflow/server/platform'

const credential = process.env.MOMO_FLOW_SESSION
const desktopOrigin = process.env.MOMO_FLOW_DESKTOP_ORIGIN
const parentPid = Number(process.env.MOMO_FLOW_PARENT_PID)
const port = Number(process.env.MOMO_FLOW_PORT)
const dataDirectory = process.env.TOONFLOW_DATA_DIR
delete process.env.MOMO_FLOW_SESSION
delete process.env.MOMO_FLOW_DESKTOP_ORIGIN
delete process.env.MOMO_FLOW_PARENT_PID
delete process.env.MOMO_FLOW_PORT
if (!credential || !desktopOrigin || !dataDirectory) throw new Error('MoMo Flow requires its desktop host.')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MoMo Flow port.')

setRuntimeHost('desktop')
const root = resolve(import.meta.dirname, '../..')
const { version, revision } = JSON.parse(await readFile(resolve(root, 'upstream.json'), 'utf8'))

async function native(method, ...args) {
  const response = await fetch(desktopOrigin, {
    method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
    body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(300_000), redirect: 'error',
  })
  if (!response.ok) throw new Error('MoMo Flow desktop action failed.')
  return (await response.json()).value
}

const requests = new AsyncLocalStorage()
function deferNative(method, ...args) {
  const state = requests.getStore()
  if (!state) throw new Error('MoMo Flow desktop action requires an application request.')
  // Upstream's clipboard and shell methods are synchronous. Complete their native
  // work before sending the upstream response so failures remain visible.
  const pending = native(method, ...args)
  pending.catch(() => {})
  state.pending.push(pending)
}

const saves = new Map()
const localInfo = { version, channel: 'stable', hash: revision, baseUrl: '' }
const desktop = {
  openUrl: url => deferNative('openUrl', url),
  showNotification: options => native('showNotification', options),
  showItemInFolder: path => deferNative('reveal', path, false),
  openPath(path) { deferNative('reveal', path, true); return true },
  readClipboardText: () => requests.getStore()?.clipboard?.text ?? null,
  readClipboardImage() {
    const image = requests.getStore()?.clipboard?.image
    return image ? new Uint8Array(Buffer.from(image, 'base64')) : null
  },
  writeClipboardText: text => deferNative('writeClipboardText', text),
  writeClipboardImage: bytes => deferNative('writeClipboardImage', Buffer.from(bytes).toString('base64')),
  selectDirectory: () => native('selectDirectory'),
  selectProviderFile: () => native('selectProviderFile'),
  async selectSaveFile(fileName) {
    const path = await native('selectSaveFile', fileName)
    if (!path) return null
    const now = Date.now()
    for (const [token, entry] of saves) if (entry.expires <= now) saves.delete(token)
    const token = randomUUID()
    saves.set(token, { path, expires: now + 1_800_000 })
    return token
  },
  async saveFile(token, bytes) {
    const entry = saves.get(token)
    saves.delete(token)
    if (!entry || entry.expires <= Date.now()) throw new Error('Choose the save location again.')
    await writeAtomic(entry.path, bytes)
    return true
  },
  ready: () => Promise.resolve(),
  openDevTools: () => deferNative('openDevTools'),
  async relaunch() {
    // Let the settings endpoint acknowledge the request before the host restarts Bun.
    setTimeout(relaunch, 100)
  },
  updater: {
    getLocalInfo: async () => localInfo,
    // Plugin updates ship with the host application.
    updateInfo: () => ({ version, hash: revision, updateAvailable: false, updateReady: false }),
    checkForUpdate: async () => ({}),
  },
}

// createApp selects the correct settings store before any runtime imports it.
const { createApp } = await import('@toonflow/server/app')
const app = await createApp({
  webRoot: resolve(root, 'build/web'), appVersion: version, dataDirectory,
  toolsRoot: resolve(root, 'build/tools'), nodesRoot: resolve(root, 'build/nodes'),
  extRoot: resolve(root, 'build/ext'), skillsRoot: resolve(root, 'build/skills'),
  pluginRevision: revision,
})
const { closeBrowsers } = await import('@toonflow/server/browser')
const { initializeMcpRuntime, stopMcpRuntime } = await import('@toonflow/server/mcp')
const { startAutomations, stopAutomations } = await import('@toonflow/server/agent/automations')
const { startMobileLinkRuntime, stopMobileLinkRuntime, suspendMobileLinkRuntime, getMobileLinkStatus } =
  await import('@toonflow/server/mobileLink')
const { createRemoteConnection } = await import('@toonflow/server/remoteConnection')
const { languageRequest, translateMessage } = await import('@toonflow/server/i18n')

async function localRequest(req, res, next) {
  try {
    const state = { pending: [] }
    if (req.method === 'POST' && req.path === '/api/desktop/clipboard/read' && req.get('x-toonflow-desktop') === '1') {
      state.clipboard = await native('readClipboard')
    }
    const json = res.json.bind(res)
    res.json = body => {
      if (!state.pending.length) return json(body)
      void Promise.all(state.pending.splice(0)).then(() => json(body), next)
      return res
    }
    requests.run(state, () => app(req, res, next))
  } catch (error) { next(error) }
}

// Match the desktop client's native routes when displaying a paired device.
const remotePosts = new Set([
  '/api/desktop/ready', '/api/desktop/devtools', '/api/desktop/clipboard/read', '/api/desktop/clipboard/write',
  '/api/desktop/notification', '/api/desktop/selectSaveFile', '/api/desktop/saveFile',
  '/api/desktop/providerFile/select', '/api/desktop/providerFile/read',
])
let switching = false
let server
let connection
let origin
const multiTenant = app.locals.multiTenant

function validateTarget(source) {
  const target = new URL(source)
  const sharing = getMobileLinkStatus(app)
  if (sharing.hubEnabled) {
    throw Object.assign(new Error(translateMessage('请先在设置 → 设备互联中关闭“允许其他设备连接”')), { status: 409 })
  }
  const loopback = /^(127\.|localhost$|\[::1\]$)/.test(target.hostname)
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  if ([...sharing.addresses, sharing.publicUrl, origin, desktopOrigin].includes(target.origin) ||
      (loopback && [sharing.port, server.address().port, Number(new URL(desktopOrigin).port)].includes(targetPort))) {
    throw new Error(translateMessage('不能连接当前设备自己的服务地址'))
  }
}

function authorizeGuest(req, res, next) {
  const source = req.get('origin')
  const referer = req.get('referer')
  if ('http://' + req.get('host') !== origin || (source !== undefined && source !== origin)
      || (referer !== undefined && !referer.startsWith(origin + '/'))) return void res.sendStatus(403)
  const protocol = !connection.remote && (req.path === '/mcp' || req.path === '/mcp/' || req.path.startsWith('/a2a/'))
  if (!protocol && req.get('x-momo-flow-session') !== credential) return void res.sendStatus(403)
  delete req.headers['x-momo-flow-session']
  if (switching || stopping) return void res.sendStatus(409)
  res.set({ 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store' })
  if (req.method === 'GET' && req.path === '/') {
    const target = new URL(req.originalUrl, origin)
    target.searchParams.set('desktop', '1')
    target.searchParams.delete('mobile')
    if (connection.remote) target.searchParams.set('remote', '1')
    else target.searchParams.delete('remote')
    if (target.pathname + target.search !== req.originalUrl) return void res.redirect(target.pathname + target.search)
  }
  next()
}

async function startGateway() {
  app.locals.desktop = desktop
  connection = await createRemoteConnection(dataDirectory, {
    deviceName: 'MoMo Flow ' + hostname(), appVersion: version, validateTarget,
    async onChange() {
      suspendMobileLinkRuntime(app)
      await stopMcpRuntime()
      switching = true
    },
    restart: relaunch,
  })
  const gateway = express()
  gateway.disable('x-powered-by')
  gateway.use(languageRequest, authorizeGuest)
  gateway.use('/api/connection', connection.router)
  if (connection.remote) {
    suspendMobileLinkRuntime(app)
    gateway.use((req, res, next) => {
      if ((req.method === 'POST' && remotePosts.has(req.path)) ||
          (req.method === 'GET' && req.path === '/api/desktop/update')) return next()
      const path = posix.normalize(decodeURIComponent(req.path).replaceAll('\\', '/')).toLowerCase()
      if (path === '/api/desktop' || path.startsWith('/api/desktop/')) {
        return void res.status(403).json({ message: translateMessage('请先断开设备连接，再管理本机功能') })
      }
      connection.proxy(req, res, next)
    })
  }
  gateway.use(localRequest)
  server = gateway.listen(connection.remote ? 0 : port, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  if (!connection.remote) {
    await initializeMcpRuntime(app, origin, resolve(root, 'build/mcp/stdio.js'), process.execPath, { 'x-momo-flow-session': credential })
    // A saved sharing port can be busy. The settings page must still be reachable.
    await startMobileLinkRuntime(app).catch(() => {})
    startAutomations()
  }
}

let stopping = false
function relaunch() {
  void shutdown(99)
}
async function shutdown(code = 0) {
  if (stopping) return
  stopping = true
  connection?.stop()
  server.close()
  stopMobileLinkRuntime(app)
  await Promise.allSettled([stopAutomations(), closeBrowsers(), stopMcpRuntime(), multiTenant.close?.()])
  process.exit(code)
}
if (multiTenant.enabled) {
  // Only Toonflow's own setup wizard can enable the shared site and set its port.
  server = app.listen(multiTenant.port)
  await once(server, 'listening')
} else {
  await startGateway()
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
const mode = multiTenant.enabled ? 'multiTenant' : connection.remote ? 'remote' : 'local'
await native('listening', server.address().port, mode, multiTenant.adminPath)
if (Number.isSafeInteger(parentPid) && parentPid > 0) {
  setInterval(() => {
    try { process.kill(parentPid, 0) } catch (error) { if (error.code === 'ESRCH') void shutdown() }
  }, 3000).unref()
}
