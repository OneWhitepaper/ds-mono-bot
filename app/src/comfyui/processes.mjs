import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function processEnvironment(home, parent = process.env, platform = process.platform) {
  const systemRoot = parent.SystemRoot ?? parent.SYSTEMROOT ?? 'C:\\Windows'
  const system = platform === 'win32'
    ? { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: join(systemRoot, 'System32') }
    : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  return {
    ...system,
    ...Object.fromEntries(['LANG', 'LC_ALL', 'LC_CTYPE'].flatMap(key => parent[key] ? [[key, parent[key]]] : [])),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: join(home, 'tmp'),
    TMPDIR: join(home, 'tmp'),
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PIP_CONFIG_FILE: platform === 'win32' ? 'nul' : '/dev/null',
    GIT_PYTHON_REFRESH: 'quiet',
    COMFY_NO_TELEMETRY: '1',
    COMFY_NO_WATCH: '1',
    DO_NOT_TRACK: '1',
  }
}

export async function prepareProcessHome(home) {
  await mkdir(join(home, 'tmp'), { recursive: true, mode: 0o700 })
  return processEnvironment(home)
}

export function ownedProcess(executable, args, { env, cwd, onOutput } = {}) {
  const detached = process.platform !== 'win32'
  const child = spawn(executable, args, { env, cwd, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let exited = false
  const finished = new Promise(resolve => {
    child.once('error', error => { exited = true; resolve({ error }) })
    child.once('close', (code, signal) => { exited = true; resolve({ code, signal }) })
  })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => onOutput?.(chunk.toString()))

  const alive = () => !exited && child.pid !== undefined && child.exitCode === null && child.signalCode === null
  async function stop() {
    if (!alive()) return
    if (detached) {
      try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      await Promise.race([finished, delay(2000, undefined, { ref: false })])
      if (alive()) {
        try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    } else {
      const killer = spawn(join(env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', env })
      await Promise.race([
        new Promise(resolve => { killer.once('error', resolve); killer.once('close', resolve) }),
        delay(3000, undefined, { ref: false }),
      ])
      if (alive()) child.kill('SIGKILL')
    }
    await Promise.race([finished, delay(3000, undefined, { ref: false })])
    if (alive()) throw new Error('The ComfyUI process could not be stopped.')
  }
  return { finished, stop }
}

export async function runProcess(executable, args, { env, cwd, signal, label, timeout = 180_000 } = {}) {
  const cancel = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])])
  cancel.throwIfAborted()
  let tail = ''
  const task = ownedProcess(executable, args, { env, cwd, onOutput(text) { tail = (tail + text).slice(-16384) } })
  const stop = () => void task.stop().catch(() => {})
  cancel.addEventListener('abort', stop, { once: true })
  try {
    const result = await task.finished
    cancel.throwIfAborted()
    if (result.error) throw new Error(`${label} could not start.`, { cause: result.error })
    if (result.code !== 0) throw new Error(`${label} failed (exit ${result.code ?? result.signal}).`)
    return tail
  } finally {
    cancel.removeEventListener('abort', stop)
  }
}
