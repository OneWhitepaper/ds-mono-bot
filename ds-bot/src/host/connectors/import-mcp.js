import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join, resolve } from 'node:path'

const table = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim() !== '' ? value : undefined

function sources() {
  const home = homedir()
  const platform_ = platform()
  const configHome = platform_ === 'darwin' ? join(home, 'Library', 'Application Support')
    : platform_ === 'win32' ? (process.env.APPDATA ?? join(home, 'AppData', 'Roaming')) : join(home, '.config')
  const toolHome = text(process.env.HOME) ?? text(process.env.USERPROFILE) ?? home
  return [
    { id: 'claude', file: join(configHome, 'Claude', 'claude_desktop_config.json'), select: json => json?.mcpServers },
    { id: 'cursor', file: join(home, '.cursor', 'mcp.json'), select: json => json?.mcpServers },
    { id: 'vscode', file: join(configHome, 'Code', 'User', 'mcp.json'), select: json => json?.servers },
    { id: 'kimi-code', file: resolve(text(process.env.KIMI_CODE_HOME) ?? join(home, '.kimi-code'), 'mcp.json'), select: json => json?.mcpServers, normalize: kimiServer },
    { id: 'zcode', file: resolve(toolHome, '.zcode', 'cli', 'config.json'), select: json => json?.mcp?.servers, normalize: zcodeServer },
    { id: 'antigravity', file: resolve(toolHome, '.gemini', 'config', 'mcp_config.json'), select: json => json?.mcpServers, normalize: antigravityServer },
  ]
}

function commandServer(spec, disabled) {
  const command = text(spec.command)
  const args = spec.args ?? []
  if (command === undefined || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return
  const cwd = text(spec.cwd)
  return { disabled, command, args, ...(cwd ? { cwd } : {}) }
}

function remoteServer(url, disabled) {
  if (text(url) === undefined) return
  let parsed
  try { parsed = new URL(url) } catch { return }
  if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) return
  return { disabled, url }
}

function kimiServer(spec) {
  const transport = spec.transport ?? (typeof spec.command === 'string' ? 'stdio' : 'http')
  const disabled = spec.enabled === false
  if (transport === 'http') return remoteServer(spec.url, disabled)
  if (transport === 'stdio' && (spec.executor ?? 'local') === 'local' && (spec.environment_id ?? 'local') === 'local') {
    return commandServer(spec, disabled)
  }
}

function zcodeServer(spec) {
  const type = spec.type ?? (typeof spec.command === 'string' ? 'stdio' : 'http')
  const disabled = spec.enabled === false || spec.enable === false
  if (type === 'stdio') return commandServer(spec, disabled)
  if (['http', 'remote', 'streamableHttp'].includes(type)) return remoteServer(spec.url, disabled)
}

function antigravityServer(spec) {
  const disabled = spec.disabled === true
  return typeof spec.command === 'string'
    ? commandServer(spec, disabled)
    : remoteServer(spec.url ?? spec.serverUrl, disabled)
}

export async function readMcpImports() {
  const files = await Promise.all(sources().map(async ({ id, file, select, normalize }) => {
    let servers
    try { servers = select(JSON.parse(await readFile(file, 'utf8'))) } catch { return [] }
    if (!table(servers)) return []
    const found = []
    for (const [name, row] of Object.entries(servers)) {
      if (!table(row)) continue
      const spec = normalize ? normalize(row) : row
      if (!spec || (typeof spec.url !== 'string' && typeof spec.serverUrl !== 'string' && typeof spec.command !== 'string')) continue
      found.push({ source: id, name, spec, omitUrlFromPreview: Boolean(normalize) })
    }
    return found
  }))
  return files.flat()
}
