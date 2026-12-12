import { createHash } from 'node:crypto'
import { expandSecretValue, resolveMcpPresetCommand } from './catalog.js'
import { encodeUrlComponent } from '../secrets.js'
import { envNullificationOverlay, sanitizePluginEnv } from './env.js'
import { refreshUserPathDirs, transportPathEnv, userPathDirs } from './user-path.js'

// DSH `@deepseek-ai/dsh-mcp-client` requires `serverName` to match `/^[A-Za-z0-9_-]{1,32}$/`.
export function mcpServerNameOf(pluginId) {
  const raw = String(pluginId ?? '').replace(/^mcp:/, '')
  const slug = raw.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'custom'
  const candidate = `dsbp-${slug}`
  if (candidate.length <= 32) return candidate
  const hash = createHash('sha256').update(String(pluginId)).digest('hex').slice(0, 6)
  return `dsbp-${slug.slice(0, 20)}-${hash}`
}

export function createMcpConfigResolver(rt) {
  // Issue #2406: before any stdio MCP launch config is computed, the login-shell
  // PATH probe must have settled — its entries feed the augmented child PATH, which
  // is part of the mount config hash. Resolving before it settles would hash a
  // half-built PATH and remount every MCP plugin a second time once it lands.
  // The probe is one-shot and never throws. It runs only for stdio plugins — a
  // streamable-http transport never spawns a shell, so it must not pay for (or be
  // delayed by) shell probes either (review round 1).
  // When a custom `mcpLoginShellProbe` is injected on `rt.config`, cache its result
  // per runtime instance and feed the resolved dirs into `resolveMcpPresetCommand`
  // so they actually enter `env.PATH` and `configHash` without polluting global state.
  let customLoginPathDirs = null
  let customLoginPathInflight = null

  async function ensureCustomLoginPathDirs(probe) {
    if (customLoginPathDirs !== null) return customLoginPathDirs
    customLoginPathInflight ??= refreshUserPathDirs({ probe })
      .then(dirs => (Array.isArray(dirs) ? dirs : []))
      .catch(() => [])
      .then((dirs) => {
        customLoginPathDirs = dirs
        return dirs
      })
      .finally(() => { customLoginPathInflight = null })
    return customLoginPathInflight
  }

  async function resolveMcpRuntimeConfigReady(pluginId, mcp) {
    let extraPathDirs
    if (mcp?.transport !== 'streamable-http') {
      const probe = typeof rt.config.mcpLoginShellProbe === 'function' ? rt.config.mcpLoginShellProbe : undefined
      if (probe) {
        const loginDirs = await ensureCustomLoginPathDirs(probe)
        extraPathDirs = userPathDirs({ loginDirs })
      } else {
        await refreshUserPathDirs().catch(() => {})
      }
    }
    return resolveMcpRuntimeConfig(pluginId, mcp, { extraPathDirs })
  }

  function resolveMcpRuntimeConfig(pluginId, mcp, { extraPathDirs } = {}) {
    const serverName = mcpServerNameOf(pluginId)
    const secretOf = name => rt.secretValue?.(name)
    if (mcp.transport === 'streamable-http') {
      const headers = {}
      for (const [k, v] of Object.entries(mcp.headers ?? {})) {
        headers[k] = expandSecretValue(String(v), secretOf)
      }
      const url = String(mcp.url).replace(/\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g, (_m, name) => {
        const resolved = secretOf(name)
        if (typeof resolved !== 'string') {
          throw new Error(`Missing secret "${name}" referenced in MCP URL. Add it in Settings → Tools → Secrets.`)
        }
        return encodeUrlComponent(resolved)
      })
      return { transport: 'streamable-http', serverName, url, headers, failOnStartupError: true }
    }
    const effectiveExtraPathDirs = extraPathDirs
      ?? (customLoginPathDirs !== null ? userPathDirs({ loginDirs: customLoginPathDirs }) : undefined)
    const { command, args, env: runnerEnv } = resolveMcpPresetCommand(mcp, {
      probe: rt.config.mcpCommandProbe,
      ...(rt.config.mcpPackageManager !== undefined ? { packageManager: rt.config.mcpPackageManager } : {}),
      ...(effectiveExtraPathDirs !== undefined ? { extraPathDirs: effectiveExtraPathDirs } : {}),
    })
    const expandedArgs = args.map(arg => expandSecretValue(String(arg), secretOf))
    // The package-manager runner env is host-level ambient configuration and passes
    // the same strict allowlist every plugin child environment passes; the manifest's
    // own `env` entries are deliberate user configuration (secret references already
    // expanded above) and are applied verbatim on top.
    const declaredEnv = {}
    for (const [k, v] of Object.entries(mcp.env ?? {})) {
      declaredEnv[k] = expandSecretValue(String(v), secretOf)
    }
    // Layer order is the security contract: the nullification overlay first (empties
    // capability variables the parent carries, because `dsh-mcp-client` merges this
    // config env OVER its name-scrubbed copy of the parent environment — empty, not
    // absent; see env.js for the exact boundary), then the allowlisted runner env,
    // then the manifest's own declared entries verbatim on top: a deliberate user
    // declaration can still consciously re-enable one of these variables.
    const env = transportPathEnv({
      ...envNullificationOverlay(),
      ...sanitizePluginEnv(runnerEnv ?? {}, declaredEnv),
    })
    return { transport: 'stdio', serverName, command, args: expandedArgs, env, failOnStartupError: true }
  }

  return resolveMcpRuntimeConfigReady
}
