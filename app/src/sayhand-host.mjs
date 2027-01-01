import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ownedProcess, prepareProcessHome } from './owned-process.mjs'
import { createSayHandWindow, hasSayHandInstance } from './sayhand-window.mjs'
import { matchesReleaseFile, sayHandExecutable, sayHandFiles } from './sayhand-release.mjs'

const supported = process.platform === 'win32' && process.arch === 'x64' && Number(release().split('.')[2]) >= 19041

// SayHand keeps mutable settings and prompts beside its executable. Replace only
// release files, leaving the user's edits and SayHand's own migrations to it.
async function provision(runtime, root, prepare, signal, legacyExecutable) {
  if (prepare) await prepare(signal)
  const executable = legacyExecutable ?? await sayHandExecutable(runtime)
  if (!executable) throw new Error('Missing or invalid SayHand build manifest')
  const cwd = join(root, 'app')
  const home = join(root, 'profile')
  const env = await prepareProcessHome(home)
  await mkdir(cwd, { recursive: true })
  await mkdir(env.LOCALAPPDATA, { recursive: true })
  await mkdir(env.APPDATA, { recursive: true })
  for (const name of sayHandFiles) {
    signal.throwIfAborted()
    const target = join(cwd, name)
    if (await matchesReleaseFile(target, name, executable)) continue
    const temporary = join(cwd, '.' + randomUUID())
    try {
      await copyFile(join(runtime, name), temporary)
      if (!await matchesReleaseFile(temporary, name, executable)) throw new Error('Unexpected SayHand release file')
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  return { cwd, env }
}

function validBox(box) {
  return box && [box.x, box.y, box.width, box.height].every(v => Number.isFinite(v) && Math.abs(v) < 100000)
    && box.width > 0 && box.height > 0
}

export function createSayHandHost({
  root, runtime, prepare, component, window, onStatus,
  available = supported, otherInstance = hasSayHandInstance, nativeWindow = createSayHandWindow,
  install = provision, launch = ownedProcess,
}) {
  let status = { state: available ? 'stopped' : 'unsupported', settings: 'closed' }
  let service
  let surface
  let placement
  let timer
  let deadline
  let retryAt
  let dismissPending = false
  let starting
  let stopping
  let closed = false
  let openOnStart = false

  function update(state, settings = 'closed', error) {
    if (status.state === state && status.settings === settings && status.error === error) return
    status = { state, settings, error }
    onStatus(status)
  }

  function dismiss() {
    placement = undefined
    openOnStart = false
    if (status.state === 'starting') {
      if (starting?.background) {
        update('starting')
        return
      }
      void shutdown()
      return
    }
    if (status.settings === 'opening' && status.state === 'running') {
      // WebView2 may still be creating its top-level window when the user leaves.
      dismissPending = true
    } else if (!dismissPending) {
      clearTimeout(timer)
      surface?.dismiss()
    }
    update(status.state, 'closed', status.error)
  }

  function position() {
    clearTimeout(timer)
    if (!surface || status.state !== 'running') return
    if (!dismissPending && status.settings !== 'opening' && status.settings !== 'embedded') return
    const result = surface.place(placement ?? { x: 0, y: 0, width: 0, height: 0 })
    if (dismissPending && (result !== 'waiting' || Date.now() > deadline)) {
      dismissPending = false
      surface.dismiss()
      return
    }
    if (result === 'waiting') {
      if (Date.now() > deadline) return update('running', 'closed', 'webview')
      // An immediate reopen can reach the tray before the former WebView2
      // thread clears OPEN. Repeat once after that thread has drained.
      if (!dismissPending && Date.now() >= retryAt) {
        retryAt = Infinity
        surface.open()
      }
    } else {
      update('running', result)
      if (result !== 'embedded') return
    }
    // The native guide closes itself when finished. Its tray and hotkeys live on.
    timer = setTimeout(position, result === 'waiting' ? 50 : 500)
  }

  function openSettings() {
    if (status.state !== 'running') return
    dismissPending = false
    if (!surface.open()) return update('running', 'closed', 'webview')
    deadline = Date.now() + 15000
    retryAt = Date.now() + 750
    update('running', 'opening')
    position()
  }

  function exited(child, result) {
    if (child !== service) return
    clearTimeout(timer)
    dismissPending = false
    service = undefined
    surface = undefined
    placement = undefined
    if (status.state === 'stopping') return
    // Standby exits quietly if the native account was disconnected since the last launch.
    if (status.state === 'starting' && starting?.background && result.code === 0) update('stopped')
    else if (status.state === 'starting') update('error', 'closed', result.code === 0 ? 'busy' : 'startup')
    else if (result.code === 0) update('stopped')
    else update('error', 'closed', 'exited')
  }

  async function start(signal, background) {
    openOnStart = !background
    update('starting', background ? 'closed' : 'opening')
    try {
      if (otherInstance()) return update('error', 'closed', 'busy')
      if (component) runtime = await component.ensure()
      signal.throwIfAborted()
      const { cwd, env } = await install(runtime, root, prepare, signal, component?.legacyExecutable?.(runtime))
      signal.throwIfAborted()
      if (otherInstance()) return update('error', 'closed', 'busy')
      const child = launch(join(cwd, 'sayhand.exe'), background ? ['--standby'] : [], { cwd, env, windowsHide: false })
      service = child
      void child.finished.then(result => exited(child, result))
      surface = nativeWindow({ pid: child.pid, window })
      const until = Date.now() + 15000
      while (service === child && !surface.ready()) {
        if (Date.now() >= until) throw new Error('SayHand tray timeout')
        await delay(50, undefined, { signal })
      }
      if (signal.aborted) return
      if (service !== child) {
        if (status.state === 'error') await component?.rollback()
        return
      }
      await component?.confirm()
      if (!openOnStart) return update('running')
      update('running', 'opening')
      openSettings()
    } catch (error) {
      if (signal.aborted) return
      if (['paused', 'cancelled'].includes(error.code)) return update('stopped')
      const failure = service ? 'startup' : 'runtime'
      await service?.stop()
      if (failure === 'startup') await component?.rollback()
      update('error', 'closed', failure)
    }
  }

  async function stop() {
    dismissPending = false
    update('stopping')
    starting?.controller.abort()
    dismiss()
    await starting?.done
    const child = service
    if (child) {
      // Let the native engine release held keys and finish its tray loop.
      if (surface?.quit()) await Promise.race([child.finished, delay(5000, undefined, { ref: false })])
      if (service === child) await child.stop()
    }
    update('stopped')
  }

  function shutdown() {
    stopping ??= stop().finally(() => { stopping = undefined })
    return stopping
  }

  function begin(background) {
    const controller = new AbortController()
    const done = start(controller.signal, background).finally(() => { starting = undefined })
    starting = { controller, done, background }
    return done
  }

  async function resumeWake() {
    if (!available || closed || status.state !== 'stopped') return
    if (component?.status().removed) return
    try {
      const settings = await readFile(join(root, 'app', 'settings.toml'), 'utf8')
      const { parse } = await import('smol-toml')
      if (parse(settings)?.audio?.wake_word !== true) return
    } catch {
      // First launch and unreadable settings both require a manual start.
      return
    }
    if (!closed && status.state === 'stopped' && !starting && !stopping) await begin(true)
  }

  async function dispatch(action, payload) {
    if (closed || !available || action === 'status') return status
    if (action === 'stop') await shutdown()
    else if (stopping) return status
    else if (action === 'start') {
      if (service && status.state === 'running') {
        if (status.settings !== 'embedded' && status.settings !== 'opening') openSettings()
      } else if (starting) {
        const standby = starting.background
        openOnStart = true
        await starting.done
        if (standby && openOnStart && status.state === 'stopped' && !closed && !stopping && !starting) await begin(false)
      } else await begin(false)
    } else if (action === 'dismiss') dismiss()
    else if (action === 'hide') {
      placement = undefined
      surface?.hide()
    } else if (action === 'show') {
      const rect = payload
      if (!validBox(rect) || !validBox(rect.clip)) throw new Error('Invalid SayHand viewport')
      placement = rect
      position()
    } else throw new Error('Unknown SayHand command')
    return status
  }

  return { dispatch, resumeWake, dismiss, close() { closed = true; return shutdown() } }
}
