import { constants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const MAX_DIRECTORY_ENTRIES = 128
const MAX_LOCK_BYTES = 4096

function portLockDirectory(platform, home, env) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Comfy Desktop', 'port-locks')
  if (platform === 'win32' && isAbsolute(env.APPDATA || '')) return join(env.APPDATA, 'Comfy Desktop', 'port-locks')
  if (platform === 'linux') {
    const stateHome = isAbsolute(env.XDG_STATE_HOME || '') ? env.XDG_STATE_HOME : join(home, '.local', 'state')
    return join(stateHome, 'comfyui-desktop-2', 'port-locks')
  }
  return null
}

function isProcessAlive(pid) {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function readLockPid(path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > MAX_LOCK_BYTES) return null
    const buffer = Buffer.alloc(MAX_LOCK_BYTES + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) return null
    const pid = JSON.parse(buffer.toString('utf8', 0, bytesRead))?.pid
    return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : null
  } catch {
    return null
  } finally {
    await file?.close().catch(() => {})
  }
}

export async function comfyDesktopAddresses({
  platform = process.platform, home = homedir(), env = process.env, pidIsAlive = isProcessAlive,
} = {}) {
  const directory = portLockDirectory(platform, home, env)
  if (!directory) return []
  const ports = new Set()
  try {
    // Desktop writes the assigned port to its runtime directory when each build starts.
    if (!(await lstat(directory)).isDirectory()) return []
    let count = 0
    for await (const entry of await opendir(directory)) {
      if (++count > MAX_DIRECTORY_ENTRIES) break
      if (!entry.isFile()) continue
      const match = /^port-([1-9][0-9]{0,4})\.json$/.exec(entry.name)
      if (!match) continue
      const port = Number(match[1])
      if (port > 65535) continue
      const pid = await readLockPid(join(directory, entry.name))
      if (pid !== null && pidIsAlive(pid)) ports.add(port)
    }
  } catch {
    return []
  }
  return [...ports].sort((a, b) => a - b).map(port => `http://127.0.0.1:${port}`)
}
