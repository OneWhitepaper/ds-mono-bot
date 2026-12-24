import { execFile, spawn } from 'node:child_process'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { LINK_PATH } from '../../link.js'

const execFileAsync = promisify(execFile)
const FUNNEL_PORTS = new Set([443, 8443, 10000])
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const CONTROL = /\p{Cc}/u
const DEFAULT_SERVE_PORT = 7443
const DEFAULT_SSH_PORT = 22
const DEFAULT_REMOTE_PORT = 8787
const SSH_GATEWAY_PORTS = 'Set GatewayPorts to no or clientspecified on the SSH server'

function port(value, fallback, min = 1) {
  if (value === undefined || value === '') return fallback
  const number = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN
  if (!Number.isInteger(number) || number < min || number > 65535) throw new Error(`Enter a port from ${min} to 65535`)
  return number
}

export function managedTunnelSettings(value) {
  if (value?.mode === 'tailscale') {
    const servePort = port(value.servePort, DEFAULT_SERVE_PORT, 1024)
    if (FUNNEL_PORTS.has(servePort)) throw new Error('Choose a Tailscale Serve port other than 443, 8443, or 10000')
    return { mode: 'tailscale', servePort }
  }
  if (value?.mode !== 'ssh') return undefined
  const target = typeof value.target === 'string' ? value.target.trim() : ''
  const [user, host, extra] = target.includes('@') ? target.split('@') : [undefined, target]
  const address = host?.replace(/^\[([^\]]+)\]$/, '$1')
  if (target.length > 255 || extra !== undefined || (user !== undefined && !/^[a-z0-9_][\w.-]*$/i.test(user))
    || typeof address !== 'string' || (!HOST.test(address) && isIP(address) !== 6) || CONTROL.test(value.target)) {
    throw new Error('Enter an SSH host or user@host')
  }
  const identityFile = typeof value.identityFile === 'string' ? value.identityFile.trim() : ''
  if (identityFile !== '' && (identityFile.length > 512 || CONTROL.test(value.identityFile)
    || (!isAbsolute(identityFile) && !/^~[\\/]/.test(identityFile)))) throw new Error('Enter an absolute SSH identity file path')
  return {
    mode: 'ssh',
    target: user ? `${user}@${address}` : address,
    sshPort: port(value.sshPort, DEFAULT_SSH_PORT),
    identityFile,
    remotePort: port(value.remotePort, DEFAULT_REMOTE_PORT, 1024),
  }
}

// CLI locations follow the upstream phone transport probe. A candidate is used
// only once it answers for the running daemon.
function tailscaleCandidates() {
  if (process.platform === 'darwin') return [
    'tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    join(homedir(), 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale'),
    '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale',
  ]
  if (process.platform === 'win32') return [
    'tailscale.exe',
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'Tailscale', 'tailscale.exe')] : []),
  ]
  return ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']
}

function supportsForegroundIsolation(version) {
  if (typeof version !== 'string') return false
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[a-z0-9.-]+)?$/i.exec(version)
  // Tailscale 1.92 moved exclusive foreground port validation into the daemon.
  return match !== null && (Number(match[1]) > 1 || (match[1] === '1' && Number(match[2]) >= 92))
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function serveLayers(config) {
  if (config === null) return []
  const invalid = () => new Error('Could not verify Tailscale Serve routes')
  if (!record(config) || (config.Foreground != null && !record(config.Foreground))) throw invalid()
  const layers = [config, ...Object.values(config.Foreground ?? {})]
  if (layers.some(layer => !record(layer)
    || ['TCP', 'Web', 'AllowFunnel'].some(key => layer[key] != null && !record(layer[key])))) throw invalid()
  return layers
}

function hasPort(layer, portNumber) {
  return Object.hasOwn(layer.TCP ?? {}, portNumber)
    || [...Object.keys(layer.Web ?? {}), ...Object.keys(layer.AllowFunnel ?? {})].some(host => host.endsWith(`:${portNumber}`))
}

function launchForward(file, args, { signal, match, unsafe, env, failure, spawnFn }) {
  signal.throwIfAborted()
  let child
  try {
    child = spawnFn(file, args, { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    throw new Error(failure)
  }
  const ready = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let ended = false
  let killTimer
  let stopping = false
  const readyTimer = setTimeout(() => ready.reject(new Error(failure)), 20_000)
  readyTimer.unref?.()
  const end = () => {
    if (ended) return
    ended = true
    clearTimeout(readyTimer)
    clearTimeout(killTimer)
    signal.removeEventListener('abort', abort)
    ready.reject(new Error(failure))
    closed.resolve()
  }
  function kill() {
    if (ended || stopping) return
    stopping = true
    try { child.kill() } catch { /* allow the exit handlers to finish */ }
    if (ended) return
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* best effort */ }
      if (ended) return
      killTimer = setTimeout(end, 1_000)
    }, 2_000)
  }
  function abort() {
    ready.reject(signal.reason)
    kill()
  }
  signal.addEventListener('abort', abort, { once: true })
  child.once('error', end)
  child.once('exit', end)
  if (signal.aborted) abort()
  for (const [channel, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (!stream) continue
    let output = ''
    stream.on('data', chunk => {
      output = (output + String(chunk)).slice(-4096)
      if (ended || stopping) return
      const problem = unsafe?.(channel, output)
      if (problem) {
        ready.reject(problem)
        kill()
      } else if (match(channel, output)) {
        clearTimeout(readyTimer)
        ready.resolve()
      }
    })
  }
  return {
    ready: ready.promise,
    closed: closed.promise,
    alive: () => !ended && !stopping && child.exitCode === null && child.signalCode === null,
    async stop() {
      kill()
      await closed.promise
    },
  }
}

async function startServe(settings, localPort, options) {
  const { execFileFn, signal } = options
  const env = process.platform === 'darwin' ? { ...process.env, TERM: process.env.TERM || 'dumb' } : process.env
  const cliOptions = { env, signal, timeout: 8_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
  let cli
  let daemon
  let unreadable = false
  for (const candidate of tailscaleCandidates()) {
    try {
      const { stdout } = await execFileFn(candidate, ['status', '--json'], cliOptions)
      const status = JSON.parse(stdout)
      if (!record(status) || typeof status.BackendState !== 'string') throw new Error('Invalid status')
      daemon = status
      cli = candidate
      break
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code !== 'ENOENT') unreadable = true
    }
  }
  if (!cli) throw new Error(unreadable ? 'Could not read the Tailscale status' : 'Tailscale CLI is not installed')
  const name = typeof daemon?.Self?.DNSName === 'string' ? daemon.Self.DNSName.replace(/\.$/, '') : ''
  if (daemon?.BackendState !== 'Running' || !HOST.test(name) || !name.toLowerCase().endsWith('.ts.net')) {
    throw new Error('Sign in to Tailscale and enable MagicDNS first')
  }
  if (!supportsForegroundIsolation(daemon.Version)) throw new Error('Update the Tailscale daemon to 1.92 or later')
  if (!Array.isArray(daemon.CertDomains) || !daemon.CertDomains.some(domain => typeof domain === 'string' && domain.toLowerCase() === name.toLowerCase())) {
    throw new Error('Enable HTTPS certificates for this device in Tailscale')
  }
  const readServe = async () => {
    try {
      const { stdout } = await execFileFn(cli, ['serve', 'status', '--json'], cliOptions)
      return JSON.parse(stdout)
    } catch {
      signal.throwIfAborted()
      throw new Error('Could not verify Tailscale Serve routes')
    }
  }
  const { servePort } = settings
  if (serveLayers(await readServe()).some(layer => hasPort(layer, servePort))) {
    throw new Error('That Tailscale Serve port is already in use')
  }
  const host = `${name}:${servePort}`
  const target = `http://127.0.0.1:${localPort}`
  // A foreground Serve session belongs to this child. Never reset or turn off
  // a listener from the global Serve config when the child stops.
  const child = launchForward(cli, ['serve', '--bg=false', `--https=${servePort}`, '--set-path=/', target], {
    ...options, env,
    match: (channel, output) => channel === 'stdout' && output.includes(`https://${host}/`),
    failure: 'Could not start Tailscale Serve',
  })
  try {
    await child.ready
    const config = await readServe()
    const matches = serveLayers(config).filter(layer => hasPort(layer, servePort))
    const route = matches[0]
    if (!child.alive() || matches.length !== 1 || route === config || route.AllowFunnel?.[host]
      || route.Web?.[host]?.Handlers?.['/']?.Proxy !== target) throw new Error('Could not verify the private Tailscale Serve route')
    return { server: `wss://${host}${LINK_PATH}`, child }
  } catch (error) {
    await child.stop()
    throw error
  }
}

function startSsh(settings, localPort, options) {
  // -F none prevents local SSH configuration from extending the forward or
  // detaching it from this process. Authentication still uses keys, known_hosts
  // and ssh-agent through the installed OpenSSH client.
  const args = [
    '-F', 'none', '-N', '-T', '-v', '-p', String(settings.sshPort),
    '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15',
  ]
  if (settings.identityFile) args.push('-i', settings.identityFile)
  args.push('-R', `127.0.0.1:${settings.remotePort}:127.0.0.1:${localPort}`, '--', settings.target)
  return launchForward('ssh', args, {
    ...options,
    match: (channel, output) => channel === 'stderr' && /(?:^|\n)debug1: remote forward success\b/.test(output),
    unsafe: (channel, output) => channel === 'stderr' && output.includes('overridden by server GatewayPorts')
      ? Object.assign(new Error(SSH_GATEWAY_PORTS), { code: 'GATEWAY_PORTS' })
      : undefined,
    failure: 'Could not open the SSH tunnel. Check the host key, SSH authentication, and remote port.',
  })
}

export async function managePhoneTunnel(settings, localPort, {
  signal, onState, execFileFn = execFileAsync, spawnFn = spawn, wait = delay,
}) {
  let retry = 2_000
  while (!signal.aborted) {
    let child
    onState({ status: 'connecting' })
    try {
      let server = settings.server
      if (settings.mode === 'tailscale') ({ server, child } = await startServe(settings, localPort, { signal, execFileFn, spawnFn }))
      else {
        child = startSsh(settings, localPort, { signal, spawnFn })
        await child.ready
      }
      if (!signal.aborted && child.alive()) onState({ status: 'online', server })
      await child.closed
      if (!signal.aborted) onState({ status: 'offline', error: 'The private tunnel disconnected. Trying again…' })
    } catch (error) {
      if (!signal.aborted) onState({ status: 'offline', error: error.message })
      // Serve errors generally need the operator to resolve a port or tailnet
      // setting. Saving settings or re-enabling phone access starts a new check.
      if (settings.mode === 'tailscale' || error.code === 'GATEWAY_PORTS') return
    } finally {
      await child?.stop()
    }
    if (signal.aborted) return
    await wait(retry, undefined, { signal, ref: false }).catch(error => {
      if (!signal.aborted) throw error
    })
    retry = Math.min(retry * 2, 30_000)
  }
}
