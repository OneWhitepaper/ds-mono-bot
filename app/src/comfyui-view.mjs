import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { applyEditorAppearance, editorAppearance } from './comfyui-appearance.mjs'
import { comfyCanvas } from './comfyui-canvas.mjs'
import { applyEditorHeader, editorHeaderLayout } from './comfyui-header.mjs'

const EDITOR_UNAVAILABLE = 'Could not open the ComfyUI editor.'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]'])
const EDITOR_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen'])
const EDITOR_MENU_KEYS = new Set(['KeyW', 'KeyR', 'KeyZ'])
const EDITOR_PRELOAD = fileURLToPath(new URL('./comfyui-preload.cjs', import.meta.url))
const UNSAFE_WORKFLOW_PATH_PART = /[\\/:<>|"*?\u0000-\u001f\u007f]|%[0-9a-f]{2}/iu

function originOf(value) {
  try {
    const url = new URL(value)
    return url.username || url.password ? null : url.origin
  } catch { return null }
}

function editorAddress(value, appOrigin) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)
    || url.origin === appOrigin || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid local ComfyUI address.')
  }
  return url
}

function isWorkflowPath(value) {
  return typeof value === 'string' && value.length <= 1000
    && value.startsWith('workflows/') && /\.json$/iu.test(value) && !value.endsWith('/.index.json')
    && value.split('/').every(part => part.length && part.length <= 240
      && part !== '.' && part !== '..' && !UNSAFE_WORKFLOW_PATH_PART.test(part))
}

function canvasEdits(payload) {
  const { revision, changes } = payload ?? {}
  if (typeof revision !== 'string' || !revision || revision.length > 256
    || !Array.isArray(changes) || !changes.length || changes.length > 24) return null
  const edits = []
  for (const change of changes) {
    if (!change || typeof change !== 'object') return null
    const { nodeId, widget, value } = change
    if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 128
      || typeof widget !== 'string' || !widget || widget.length > 128
      || !(typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 8000))) return null
    edits.push({ nodeId, widget, value })
  }
  return { revision, changes: edits }
}

function viewBounds(window, rect) {
  if (!rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]))) return null
  const [width, height] = window.getContentSize()
  const zoom = window.webContents.getZoomFactor()
  const bounded = (value, limit) => Math.max(0, Math.min(limit, Math.round(value * zoom)))
  const x = bounded(rect.x, width)
  const y = bounded(rect.y, height)
  const right = bounded(rect.x + rect.width, width)
  const bottom = bounded(rect.y + rect.height, height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

export async function resolveComfyEditor(window, appOrigin, instanceId, signal) {
  const response = await window.webContents.session.fetch(new URL('/api/momo-comfyui', appOrigin).href, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: appOrigin },
    credentials: 'include',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    body: JSON.stringify({ action: 'editorTarget', instanceId }),
  })
  const reply = await response.json().catch(() => null)
  if (!response.ok || typeof reply?.data?.url !== 'string' || reply.data.instanceId !== instanceId) {
    throw new Error(typeof reply?.error === 'string' ? reply.error : EDITOR_UNAVAILABLE)
  }
  const { origin, href } = editorAddress(reply.data.url, appOrigin)
  return { origin, href, generation: reply.data.generation }
}

export class ComfyEditorView {
  #entry
  #bounds
  #visible = false
  #covered = false
  #revision = 0

  constructor({ window, WebContentsView, appOrigin, profileKey, onError, onOpenAccount, onHandoff, onAgentToggle, openInBrowser, resolveTarget = resolveComfyEditor, platform = process.platform }) {
    this.window = window
    this.WebContentsView = WebContentsView
    this.appOrigin = appOrigin
    this.profileKey = profileKey
    this.onError = onError
    this.onOpenAccount = onOpenAccount
    this.onHandoff = onHandoff
    this.onAgentToggle = onAgentToggle
    this.openInBrowser = openInBrowser
    this.resolveTarget = resolveTarget
    this.platform = platform
  }

  async show({ instanceId, bounds, appearance, accountLabel, handoffLabel, agentLabel, agentOpen } = {}) {
    if (typeof instanceId !== 'string' || !/^[a-z0-9-]{1,64}$/iu.test(instanceId)) throw new Error('Invalid ComfyUI instance.')
    if (this.window.isDestroyed()) return false
    const checked = viewBounds(this.window, bounds)
    if (!checked) { this.hide(); return false }
    if (this.#entry?.id !== instanceId || this.#entry.failed) {
      this.invalidate()
      const entry = { id: instanceId, controller: new AbortController() }
      this.#entry = entry
      entry.ready = this.#load(entry).catch(error => { entry.failed = true; throw error })
    }
    const entry = this.#entry
    const palette = editorAppearance(appearance)
    const key = palette && JSON.stringify(palette)
    if (key) entry.appearanceKey = key
    if (typeof accountLabel === 'string' && accountLabel.trim() && accountLabel.length <= 64) entry.accountLabel = accountLabel
    if (typeof handoffLabel === 'string' && handoffLabel.trim() && handoffLabel.length <= 64) entry.handoffLabel = handoffLabel
    if (typeof agentLabel === 'string' && agentLabel.trim() && agentLabel.length <= 64) entry.agentLabel = agentLabel
    entry.agentOpen = agentOpen === true
    const revision = ++this.#revision
    this.#bounds = checked
    this.#visible = true
    try {
      await entry.ready
    } catch (error) {
      if (this.#entry !== entry || revision !== this.#revision) return false
      this.invalidate()
      throw error
    }
    if (this.#entry !== entry || revision !== this.#revision) return false
    return this.#place()
  }

  async canvas(instanceId, operation, payload) {
    const entry = this.#entry
    if (!this.onAgentToggle || !entry?.loaded || entry.id !== instanceId || !this.#visible || this.#covered
      || !entry.view.getVisible()) {
      return { error: 'unavailable' }
    }
    if (operation !== 'read' && operation !== 'apply') return { error: 'invalid' }
    const input = operation === 'apply' ? canvasEdits(payload) : null
    if (operation === 'apply' && !input) return { error: 'invalid' }
    return this.#canvasOperation(entry, operation, input)
  }

  // Switching to a conversation hides the guest. Only the host may read its tab metadata while hidden.
  async managedWorkflow({ address, generation }) {
    const entry = this.#entry
    if (this.window.isDestroyed()) return null
    if (entry?.id !== 'managed') return { status: 'editor_not_open' }
    if (!entry.loaded) return entry.failed ? null : { status: 'editor_loading' }
    if (!generation || entry.generation !== generation
      || entry.origin !== address) return null
    const result = await this.#canvasOperation(entry, 'overview', null)
    if (result.error || typeof result.name !== 'string' || result.name.length > 120
      || (result.path != null && !isWorkflowPath(result.path))) return null
    return {
      name: result.name, path: result.path, modified: result.modified === true, temporary: result.temporary === true,
      nodeCount: Number.isSafeInteger(result.nodeCount) && result.nodeCount >= 0 ? result.nodeCount : undefined,
    }
  }

  async #canvasOperation(entry, operation, input) {
    const contents = entry.view.webContents
    if (contents.isDestroyed() || originOf(contents.getURL()) !== entry.origin) return { error: 'unavailable' }
    const args = [entry.origin, operation, input].map(value => JSON.stringify(value)).join(',')
    const result = await contents.executeJavaScript(`(${comfyCanvas.toString()})(${args})`).catch(() => null)
    if (entry !== this.#entry || contents.isDestroyed() || originOf(contents.getURL()) !== entry.origin) return { error: 'stale' }
    return result ?? { error: 'unavailable' }
  }

  hide() {
    this.#revision++
    this.#visible = false
    this.#conceal()
  }

  setWindowHidden(hidden) {
    if (hidden) this.#conceal()
    else this.#place()
  }

  cover(covered) {
    this.#covered = covered
    if (covered) this.#conceal()
    else this.#place()
  }

  refreshHeader() {
    if (this.#entry?.loaded) void this.#paint(this.#entry)
  }

  invalidate(instanceId) {
    const entry = this.#entry
    if (!entry || (instanceId !== undefined && entry.id !== instanceId)) return
    this.hide()
    this.#entry = undefined
    entry.controller.abort()
    const view = entry.view
    if (!view) return
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) {
      const contents = view.webContents
      contents.session.setPermissionCheckHandler(() => false)
      contents.session.setPermissionRequestHandler((_source, _permission, reply) => reply(false))
      contents.close()
    }
  }

  #conceal() {
    const view = this.#entry?.view
    if (!view || view.webContents.isDestroyed()) return
    view.setVisible(false)
    if (!this.window.isDestroyed() && view.webContents.isFocused()) this.window.webContents.focus()
  }

  #place() {
    const entry = this.#entry
    if (!this.#visible || !entry?.loaded || this.window.isDestroyed() || entry.view.webContents.isDestroyed()) return false
    entry.view.setBounds(this.#bounds)
    void this.#paint(entry)
    entry.view.setVisible(!this.#covered && this.window.isVisible() && !this.window.isMinimized())
    return true
  }

  #paint(entry, reload = false) {
    if (this.#entry !== entry || !this.#bounds || this.window.isDestroyed()) return
    const contents = entry.view.webContents
    if (contents.isDestroyed() || originOf(contents.getURL()) !== entry.origin) return
    const origin = JSON.stringify(entry.origin)
    const [width] = this.window.getContentSize()
    const header = JSON.stringify({
      ...editorHeaderLayout(this.platform, this.window.isFullScreen?.(), this.#bounds, width),
      accountLabel: this.onOpenAccount ? entry.accountLabel ?? 'MoMo account' : undefined,
      handoffLabel: this.onHandoff ? entry.handoffLabel ?? 'Hand off to MoMo' : undefined,
      agentLabel: this.onAgentToggle ? entry.agentLabel ?? 'Agent' : undefined,
      agentOpen: entry.agentOpen,
    })
    const scripts = []
    if (reload || entry.paintedHeader !== header) {
      scripts.push(`(${applyEditorHeader.toString()})(${header}, ${origin})`)
      entry.paintedHeader = header
    }
    if (entry.appearanceKey && (reload || entry.paintedAppearance !== entry.appearanceKey)) {
      scripts.push(`(${applyEditorAppearance.toString()})(${entry.appearanceKey}, ${origin})`)
      entry.paintedAppearance = entry.appearanceKey
    }
    if (scripts.length) return contents.executeJavaScript(scripts.join(';\n')).catch(() => {})
  }

  async #load(entry) {
    let address
    try {
      address = await this.resolveTarget(this.window, this.appOrigin, entry.id, entry.controller.signal)
      if (this.#entry !== entry || this.window.isDestroyed()) return
      entry.origin = address.origin
      entry.generation = address.generation
      const partitionKey = createHash('sha256').update(this.profileKey).update('\0').update(entry.id).digest('hex')
      const view = new this.WebContentsView({
        webPreferences: {
          partition: 'persist:comfyui-' + partitionKey,
          ...(this.onOpenAccount || this.onHandoff || this.onAgentToggle ? { preload: EDITOR_PRELOAD } : {}),
          sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, navigateOnDragDrop: false,
        },
      })
      entry.view = view
      view.setVisible(false)
      this.window.contentView.addChildView(view)
      const contents = view.webContents
      const onOrigin = value => originOf(value) === address.origin
      const fromActiveEditor = event => this.#entry === entry && entry.loaded && this.#visible && !this.#covered
        && !this.window.isDestroyed() && this.window.isVisible() && !this.window.isMinimized() && this.window.isFocused()
        && view.getVisible() && !contents.isDestroyed()
        && event.sender === contents && event.senderFrame === contents.mainFrame && onOrigin(event.senderFrame?.url)
      if (this.onOpenAccount) {
        contents.ipc.on('ds-bot:comfy-editor-open-account', event => {
          if (fromActiveEditor(event)) this.onOpenAccount(entry.id)
        })
      }
      if (this.onHandoff) {
        contents.ipc.on('ds-bot:comfy-editor-handoff', (event, workflowPath) => {
          if (!fromActiveEditor(event) || (workflowPath !== null && !isWorkflowPath(workflowPath))) return
          this.onHandoff({ instanceId: entry.id, workflowPath })
        })
      }
      if (this.onAgentToggle) {
        contents.ipc.on('ds-bot:comfy-editor-agent', event => {
          if (!fromActiveEditor(event)) return
          if (!entry.agentOpen) this.window.webContents.focus()
          this.onAgentToggle(entry.id)
        })
      }
      const allowPermission = (source, permission, url, details) => this.#entry === entry && source === contents
        && this.#visible && !this.#covered && this.window.isFocused() && contents.isFocused() && details?.isMainFrame === true
        && EDITOR_PERMISSIONS.has(permission) && onOrigin(url)
      contents.session.setPermissionCheckHandler((source, permission, url, details) => allowPermission(source, permission, url, details))
      contents.session.setPermissionRequestHandler((source, permission, reply, details) => {
        reply(allowPermission(source, permission, details?.requestingUrl, details))
      })
      const guard = (event, target) => {
        const url = event.url ?? target
        if (onOrigin(url)) return
        if (event.isMainFrame === false && (url === 'about:blank' || url === 'about:srcdoc')) return
        event.preventDefault()
      }
      contents.on('will-frame-navigate', guard)
      contents.on('will-navigate', guard)
      contents.on('will-redirect', guard)
      contents.on('will-attach-webview', event => event.preventDefault())
      contents.setWindowOpenHandler(({ url, postBody }) => {
        if (!postBody) {
          const targetOrigin = originOf(url)
          if (targetOrigin === address.origin || targetOrigin?.startsWith('https://')) this.openInBrowser?.(url)
        }
        return { action: 'deny' }
      })
      contents.on('before-input-event', (_event, input) => {
        contents.setIgnoreMenuShortcuts(input.meta && EDITOR_MENU_KEYS.has(input.code))
      })
      const lost = (_event, code, _description, _url, isMainFrame) => {
        if (!entry.loaded || this.#entry !== entry || isMainFrame === false || code === -3) return
        const visible = this.#visible
        this.invalidate()
        if (visible) this.onError?.({ instanceId: entry.id, message: EDITOR_UNAVAILABLE })
      }
      contents.on('render-process-gone', lost)
      contents.on('did-fail-load', lost)
      contents.on('did-finish-load', () => {
        if (entry.loaded) void this.#paint(entry, true)
      })
      await contents.loadURL(address.href)
      if (this.#entry === entry) {
        await this.#paint(entry, true)
        entry.loaded = true
      }
    } catch (error) {
      if (address) throw new Error(EDITOR_UNAVAILABLE, { cause: error })
      throw error
    }
  }
}
