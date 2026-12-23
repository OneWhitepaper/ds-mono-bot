#!/usr/bin/env node
// Cross-platform source launcher for MoMo bot (Windows, macOS, Linux).
//
//   node scripts/start.mjs [--data-root <dir>] [--prepare-only] [--dev]
//
// Run from any shell with Node.js.
// Node builtins only: it runs before any dependency is installed.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const REQUIRE_NODE = "Node.js 24.22.3 or newer 24.x, or 26.13.1 or later"
const STAMP = 'node_modules/.source-launcher.json'
const ELECTRON_REQUIRED = 'node_modules/electron/package.json'
const PLUGIN_REQUIRED = 'node_modules/esbuild/package.json'
const LINK_REQUIRED = 'node_modules/@noble/curves/package.json'
const NPM_CI = ['ci', '--include=dev', '--no-fund', '--no-audit']
const MANIFESTS = ['package.json', 'package-lock.json', '.npmrc']
// Plugin files (its package.json `files` list) that need a relaunch, plus the manifest itself.
const RESTART_FILES = new Set([
  'ds-bot/plugin.js', 'ds-bot/index.js', 'ds-bot/web-search.js', 'ds-bot/web-fetch.js', 'ds-bot/code-mode.js',
  'ds-bot/cordis.patch.yml', 'ds-bot/package.json',
])
const RESTART_DIRS = [
  'ds-bot/src/host/', 'ds-bot/src/shared/', 'ds-bot/src/deep-view/', 'ds-bot/src/office/', 'app/src/', 'app/engine/',
]
// Written by `npm run build` in ds-bot; not a host change.
const GENERATED = new Set(['ds-bot/src/shared/release-notes-generated.js'])
// Changes to local package dependencies require an app npm ci.
const LOCAL_PACKAGES = ['ds-bot', 'app/engine']

const log = (message) => console.log(`[momo-bot] ${message}`)
const warn = (message) => console.warn(`[momo-bot] ${message}`)
const toPosix = (path) => path.split(sep).join('/')
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

const USAGE = `Usage: node scripts/start.mjs [options]

Options:
  --data-root <dir>   Persistent data root (default: <repo>/.ds-bot-local; a relative path resolves against the repository root)
  --prepare-only      Install dependencies, build the plugin and the app window and verify Electron, then exit
  --dev               Rebuild the app window on save (Ctrl+R in the MoMo bot window loads it); quit MoMo bot from the tray after a host change to restart it; Ctrl+C stops the launcher
  --help              Show this help
`

export function parseLauncherArgs(argv, repo = REPO_ROOT) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      'data-root': { type: 'string' },
      'prepare-only': { type: 'boolean', default: false },
      dev: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  return {
    dataRoot: resolve(repo, values['data-root'] ?? '.ds-bot-local'),
    prepareOnly: values['prepare-only'],
    dev: values.dev,
    help: values.help,
  }
}

export function checkNodeVersion(version = process.versions.node) {
  const parts = String(version).split('.').map(Number)
  if (parts.length < 3 || parts.some(Number.isNaN)) throw new Error(`Cannot read the Node.js version '${version}'.`)
  const [major, minor, patch] = parts
  if ((major === 24 && (minor > 22 || minor === 22 && patch >= 3))
      || (major === 26 && (minor > 13 || minor === 13 && patch >= 1)) || major > 26) return
  throw new Error(`${REQUIRE_NODE} is required (found ${version}).`)
}

const isDirectory = (path) => {
  try { return statSync(path).isDirectory() } catch { return false }
}

// cmd.exe, which npm runs through on Windows, hangs silently when TEMP or TMP names a missing directory.
export function checkTempDirs(env = process.env, platform = process.platform, isDirectoryAt = isDirectory) {
  if (platform !== 'win32') return
  for (const name of ['TEMP', 'TMP']) {
    const value = env[name]
    if (value === undefined || value === '') continue
    let ok = false
    try { ok = Boolean(isDirectoryAt(value)) } catch { ok = false }
    if (!ok) throw new Error(`${name} does not point to an existing directory: '${value}'. Fix ${name} or open a new terminal.`)
  }
}

// Hash of the listed files (paths relative to `root`), each line "<posix path> <sha256 of file>",
// sorted by path. Paths keep their case so the value is the same on every platform.
export function sourceHash(root, relativePaths) {
  const lines = relativePaths.map((rel) => {
    const posix = String(rel).replace(/\\/g, '/')
    return `${posix} ${sha256(readFileSync(resolve(root, posix)))}`
  })
  lines.sort((a, b) => {
    const left = a.slice(0, a.indexOf(' '))
    const right = b.slice(0, b.indexOf(' '))
    return left < right ? -1 : left > right ? 1 : 0
  })
  return sha256(lines.join('\n'))
}

export function readStamp(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeStamp(dir, value) {
  const path = join(dir, STAMP)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

// The Electron binary: node_modules/electron/dist/<contents of path.txt>; null without path.txt.
export function electronBinaryPath(appDir) {
  try {
    const name = readFileSync(join(appDir, 'node_modules/electron/path.txt'), 'utf8').trim()
    return name ? join(appDir, 'node_modules/electron/dist', name) : null
  } catch {
    return null
  }
}

export function electronReady(appDir) {
  const binary = electronBinaryPath(appDir)
  if (!binary || !existsSync(binary)) return false
  try {
    const electronDir = join(appDir, 'node_modules/electron')
    const wanted = JSON.parse(readFileSync(join(electronDir, 'package.json'), 'utf8')).version
    const have = readFileSync(join(electronDir, 'dist/version'), 'utf8').trim().replace(/^v/, '')
    return Boolean(wanted) && have === wanted
  } catch {
    return false
  }
}

export function launchEnv(baseEnv, dataRoot) {
  const env = { ...baseEnv }
  env.DS_BOT_HOME = join(dataRoot, 'data')
  env.DS_BOT_WORKSPACE = join(dataRoot, 'workspace')
  env.DS_BOT_SHELL_DATA = join(dataRoot, 'shell')
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function resolvedLocation(location) {
  const absolute = resolve(location)
  const parent = dirname(absolute)
  if (existsSync(absolute) || parent === absolute) return canonicalPath(absolute)
  return join(resolvedLocation(parent), basename(absolute))
}

export function checkDataFolders(env, protectedRoot = join(homedir(), '.dsh')) {
  const protectedRoots = [protectedRoot, env.DSH_HOME].filter(Boolean).map(resolvedLocation)
  for (const dir of [env.DS_BOT_HOME, env.DS_BOT_WORKSPACE, env.DS_BOT_SHELL_DATA]) {
    const target = resolvedLocation(dir)
    for (const root of protectedRoots) {
      const path = relative(root, target)
      if (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)) {
        throw new Error('Choose a source-launcher data directory outside your DeepSeek Harness data.')
      }
    }
  }
}

export function needsRuntime(platform) {
  return platform === 'linux'
}

export function isRestartPath(repoRelativePosixPath) {
  const path = String(repoRelativePosixPath).replace(/\\/g, '/')
  if (path === '' || path.startsWith('/') || path.split('/').includes('node_modules')) return false
  if (GENERATED.has(path)) return false
  if (RESTART_FILES.has(path)) return true
  return RESTART_DIRS.some((dir) => path.startsWith(dir))
}

// Directories --dev watches: the restart directories (recursive) and ds-bot/ for the root
// files in RESTART_FILES (non-recursive). A recursive watch of the whole repository would
// add an inotify watch for every directory, node_modules trees included.
export function watchTargets(repo = REPO_ROOT) {
  const targets = []
  for (const dir of RESTART_DIRS) {
    const path = join(repo, ...dir.split('/').filter(Boolean))
    try {
      if (statSync(path).isDirectory()) targets.push({ dir: path, recursive: true })
    } catch { /* absent in this checkout */ }
  }
  const dsBot = join(repo, 'ds-bot')
  try {
    if (statSync(dsBot).isDirectory()) targets.push({ dir: dsBot, recursive: false })
  } catch { /* absent */ }
  return targets
}

// Vite 8 build() with build.watch returns its rolldown watcher at once, before the first
// bundle is written (and while emptyOutDir may have just cleared the output directory).
// Resolves on the first BUNDLE_END or END, rejects on the first ERROR; ignores later events.
export function waitFirstBuild(watcher) {
  return new Promise((resolveBuild, rejectBuild) => {
    const onEvent = (event) => {
      if (event?.code === 'BUNDLE_END' || event?.code === 'END') {
        watcher.off?.('event', onEvent)
        resolveBuild(event)
      } else if (event?.code === 'ERROR') {
        watcher.off?.('event', onEvent)
        rejectBuild(event.error instanceof Error ? event.error : new Error(String(event.error ?? 'UI build failed')))
      }
    }
    watcher.on('event', onEvent)
  })
}

// npm runs through a shell on Windows: Node refuses to spawn npm.cmd otherwise. The arguments
// are fixed literals joined into the command, so nothing reaches the shell unescaped.
const npmCommand = (args) => {
  const line = ['npm', ...args].join(' ')
  return process.platform === 'win32' ? [line, []] : ['npm', args]
}

const runNpm = (args, cwd, { env = process.env, capture = false } = {}) => {
  const [command, commandArgs] = npmCommand(args)
  const result = spawnSync(command, commandArgs, {
    cwd,
    env,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: capture ? 'utf8' : undefined,
    shell: process.platform === 'win32',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed (exit ${result.status})`)
  return result.stdout ?? ''
}

const present = (dir, names) => names.filter((name) => existsSync(join(dir, name)))

function installIfChanged(dir, label, requiredFile, hash) {
  const stamp = readStamp(dir)
  if (stamp.deps === hash && existsSync(join(dir, requiredFile))) {
    log(`Dependencies ready: ${label}`)
    return
  }
  log(`Installing dependencies: ${label}`)
  runNpm(NPM_CI, dir)
  if (!existsSync(join(dir, requiredFile))) throw new Error(`Installation is incomplete: ${join(dir, requiredFile)}`)
  writeStamp(dir, { ...stamp, deps: hash })
}

// Workspaces labeled Low Mandatory Level pass that label onto extracted binaries and DLLs;
// Windows then starts electron.exe at Low Integrity (failing user32.dll delay-load with
// ERROR_DLL_INIT_FAILED) and blocks sandboxed renderer/GPU processes from loading sibling
// DLLs such as ffmpeg.dll with ERROR_ACCESS_DENIED. Best effort: failures only warn.
function ensureMediumIntegrity(dir) {
  let ok = false
  try {
    const result = spawnSync('icacls', [dir, '/setintegritylevel', 'Medium', '/T', '/Q'], { stdio: 'ignore' })
    ok = !result.error && result.status === 0
  } catch {
    ok = false
  }
  if (!ok) warn(`Could not set Medium integrity level on ${dir}; Electron may fail to start under Low Mandatory Level.`)
}

function ensureElectron(appDir) {
  if (electronReady(appDir)) return
  const electronDir = join(appDir, 'node_modules/electron')
  rmSync(join(electronDir, 'path.txt'), { force: true })
  if (!existsSync(join(electronDir, 'install.js'))) throw new Error(`Electron is not installed in ${electronDir}; run the launcher again.`)
  log('Downloading the Electron runtime...')
  const result = spawnSync(process.execPath, [join(electronDir, 'install.js')], { cwd: appDir, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Electron download failed (exit ${result.status})`)
  if (!electronReady(appDir)) throw new Error('Electron executable is still missing.')
}

function prepare({ dataRoot }) {
  checkNodeVersion(process.versions.node)
  checkTempDirs(process.env, process.platform)
  const env = launchEnv(process.env, dataRoot)
  checkDataFolders(env)
  log(`Node.js ${process.versions.node}`)
  const dsBotDir = join(REPO_ROOT, 'ds-bot')
  const linkDir = join(REPO_ROOT, 'link')
  const appDir = join(REPO_ROOT, 'app')

  installIfChanged(dsBotDir, 'ds-bot', PLUGIN_REQUIRED, sourceHash(dsBotDir, present(dsBotDir, MANIFESTS)))
  installIfChanged(linkDir, 'link', LINK_REQUIRED, sourceHash(linkDir, present(linkDir, MANIFESTS)))

  log('Building the plugin from this checkout...')
  runNpm(['run', 'build'], dsBotDir)

  const depsHash = sourceHash(appDir, [
    ...present(appDir, MANIFESTS),
    ...LOCAL_PACKAGES.map((dir) => toPosix(relative(appDir, join(REPO_ROOT, dir, 'package.json')))),
  ])
  installIfChanged(appDir, 'app', ELECTRON_REQUIRED, depsHash)
  const refresh = spawnSync(process.execPath, ['scripts/check-local-plugin.mjs', '--refresh'], {
    cwd: appDir,
    stdio: 'inherit',
  })
  if (refresh.error) throw refresh.error
  if (refresh.status !== 0) throw new Error('The desktop plugin could not be refreshed.')
  ensureElectron(appDir)
  if (process.platform === 'win32') ensureMediumIntegrity(join(appDir, 'node_modules/electron/dist'))
  // mandatory on Linux (the Host runs this Node so sharp's libvips stays out of Electron);
  // on Windows and macOS the payload is optional for source runs, so it is not fetched here.
  if (needsRuntime(process.platform)) runNpm(['run', 'runtime'], appDir, { env })
  for (const name of ['DS_BOT_HOME', 'DS_BOT_WORKSPACE', 'DS_BOT_SHELL_DATA']) mkdirSync(env[name], { recursive: true })
  log(`Persistent data: ${dataRoot}`)
  return env
}

// Vite is ESM; its entry is exports["."].import in node_modules/vite/package.json.
async function loadVite(appDir) {
  const manifest = JSON.parse(readFileSync(join(appDir, 'node_modules/vite/package.json'), 'utf8'))
  const dot = manifest.exports?.['.']
  const entry = (typeof dot === 'string' ? dot : dot?.import ?? dot?.default) ?? manifest.module ?? manifest.main
  return import(pathToFileURL(join(appDir, 'node_modules/vite', entry)).href)
}

// How long after prepare() returns to ignore watcher events: its own writes (plugin build,
// copy sync) and the file system's delayed notifications must not look like a host change.
const PREPARE_SETTLE_MS = 1000
// Windows Ctrl+C is already delivered to the console group. child.kill() there is
// TerminateProcess, so give Electron this long to leave on its own before a fallback kill.
export const DEV_STOP_GRACE_MS = 1500

// restartPending clears in settle() itself. A timer that cleared it later would still see
// the flag set if Electron crashed inside the ignore window (and would relaunch forever),
// and a late timer would wipe a real change that arrived as the window ended.
export function createHostRestart({ now = Date.now, settleMs = PREPARE_SETTLE_MS } = {}) {
  let restartPending = false
  let ignoreUntil = 0
  return {
    settle() {
      restartPending = false
      ignoreUntil = now() + settleMs
    },
    // true only for the change that first requests a restart.
    note(at = now()) {
      if (at < ignoreUntil) return false
      const first = !restartPending
      restartPending = true
      return first
    },
    get pending() { return restartPending },
  }
}

function childHasExited(child) {
  return child == null || child.exitCode !== null || child.signalCode !== null
}

function onceChildDone(child) {
  if (childHasExited(child)) return Promise.resolve()
  return new Promise((resolveDone) => {
    const done = () => resolveDone()
    child.once('exit', done)
    child.once('error', done)
  })
}

// Resolves only after `child` has exited. `graceful` waits `graceMs` before kill so a
// Windows Ctrl+C can let Electron shut the Host down; other stops kill immediately.
export async function finishChild(child, { graceful = false, graceMs = DEV_STOP_GRACE_MS, kill } = {}) {
  if (childHasExited(child)) return
  const exited = onceChildDone(child)
  const stop = kill ?? ((proc) => proc.kill())
  if (!graceful) {
    try { stop(child) } catch { /* already gone */ }
    await exited
    return
  }
  let timer
  const grace = new Promise((resolveGrace) => { timer = setTimeout(resolveGrace, graceMs) })
  const outcome = await Promise.race([exited.then(() => 'exit'), grace.then(() => 'grace')])
  clearTimeout(timer)
  if (outcome !== 'exit' && !childHasExited(child)) {
    try { stop(child) } catch { /* already gone */ }
  }
  await exited
}

// import.meta.url is the realpath Node loaded; argv keeps the caller's spelling, a
// symlink, or a Windows short path. Compare both after native realpath.
export function canonicalPath(target) {
  try { return realpathSync.native(target) } catch { return resolve(target) }
}

export function invokedDirectly(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  return argv1 !== undefined && canonicalPath(argv1) === canonicalPath(fileURLToPath(moduleUrl))
}

function defaultArmWatchers(onEvent) {
  const fileWatchers = []
  for (const target of watchTargets(REPO_ROOT)) {
    const watcher = watch(target.dir, { recursive: target.recursive }, (_event, filename) => onEvent(target.dir, filename))
    watcher.on('error', (error) => warn(`File watcher error: ${error.message}`))
    fileWatchers.push(watcher)
  }
  return fileWatchers
}

// build() resolves with the watcher before the first bundle exists; wait for it.
// emptyOutDir stays off: emptying ui/dist on every rebuild would leave a starting or
// reloading window without index.html; stale hashed assets go at the next normal build.
async function defaultStartUi(appDir, holdServer) {
  const { build } = await loadVite(appDir)
  // The config resolves its root against process.cwd(); the app directory is where it lives.
  process.chdir(appDir)
  const built = await build({ configFile: join(appDir, 'vite.config.js'), build: { watch: {}, emptyOutDir: false }, logLevel: 'warn' })
  holdServer(built)
  await waitFirstBuild(built)
  log('UI built. Saves in app/ui/src and ds-bot/src/client rebuild it; press Ctrl+R in the MoMo bot window to load it.')
  built.on('event', (event) => {
    if (event?.code === 'ERROR') warn(`UI build failed: ${event.error?.message ?? event.error}`)
    else if (event?.code === 'BUNDLE_END' || event?.code === 'END') log('UI rebuilt; press Ctrl+R in the MoMo bot window.')
  })
  return built
}

// --dev: Vite watches the window build (app/ui/src and ds-bot/src/client), Electron runs
// directly, and file watchers over the restart paths flag host changes. The restart happens
// on Electron exit, never while it runs: the live Host could otherwise import a mix of old
// and new files. Watchers are created once and survive restarts.
export async function runDev({ dataRoot }, hooks = {}) {
  const prepareRun = hooks.prepare ?? (() => prepare({ dataRoot }))
  const armWatchers = hooks.armWatchers ?? defaultArmWatchers
  const signals = hooks.signals ?? process
  const platform = hooks.platform ?? process.platform
  const resolveBinary = hooks.resolveBinary ?? (() => electronBinaryPath(join(REPO_ROOT, 'app')))
  const spawnApp = hooks.spawnApp ?? ((binary, appDir, env) => spawn(binary, ['.'], { cwd: appDir, env: { ...env }, stdio: 'inherit' }))
  const graceMs = hooks.graceMs ?? DEV_STOP_GRACE_MS
  const kill = hooks.kill
  const hostRestart = hooks.hostRestart ?? createHostRestart({ now: hooks.now, settleMs: hooks.settleMs })
  const appDir = join(REPO_ROOT, 'app')
  let env = prepareRun()
  if (hooks.prepare === undefined) runNpm(['run', 'build:computer-helper'], appDir, { env })

  let stopping = false
  let stopCode = 0
  let child = null
  let server = null
  let uiSettled = false
  let stopResolve
  const stopped = new Promise((resolveStop) => { stopResolve = resolveStop })
  let fileWatchers = []
  let closing = null

  // Take the handles out synchronously, then drain passes until one finds nothing.
  // startUi can resolve after a stop request already ran the first close: a cached
  // settled `closing` promise would hand that old result to the finally below and
  // leave the late UI watcher alive for ever. Every pass closes the current handles
  // and any that arrived while it awaited, concurrent callers await the same
  // in-flight promise, and `closing` is cleared when the drain ends so the next
  // call sees a server that landed afterwards. Setting `server = null` before
  // closing it keeps two passes from closing the same handle twice.
  const closeWatchers = () => {
    if (closing !== null) return closing
    let done = false
    const task = (async () => {
      try {
        for (;;) {
          const current = fileWatchers.splice(0)
          // Close the UI server only once startUi has settled: closing the watcher
          // while waitFirstBuild is still awaiting its first event would leave that
          // promise pending for ever. A stop during startUi closes the file
          // watchers now; this loop picks the server up after startUi returns.
          const ui = uiSettled ? server : null
          if (uiSettled) server = null
          if (current.length === 0 && ui === null) break
          for (const watcher of current) {
            try { watcher.close() } catch { /* already closed */ }
          }
          try { await ui?.close() } catch { /* already closed */ }
        }
      } finally {
        done = true
        closing = null
      }
    })()
    // An empty drain (or a close that throws before its first await) settles
    // synchronously, so `finally` already cleared `closing` before this assignment
    // runs. Writing that fulfilled promise back would poison `closing` for ever and
    // a later server would never be closed. Keep only a still-pending task.
    if (!done) closing = task
    return task
  }
  // stopped resolves only after the child has exited, so runDev cannot return while Electron
  // is still flushing .ds-bot-local. Listeners come off in finally, including when prepare() throws.
  const requestStop = (code, graceful) => {
    if (stopping) return
    stopping = true
    stopCode = code
    void finishChild(child, { graceful, graceMs, kill })
      .catch(() => {})
      .then(() => closeWatchers())
      .catch(() => {})
      .then(() => stopResolve(stopCode))
  }
  const onSigint = () => requestStop(0, platform === 'win32')
  const onSigterm = () => requestStop(0, false)
  signals.once('SIGINT', onSigint)
  signals.once('SIGTERM', onSigterm)

  const onWatchEvent = (base, filename) => {
    if (!filename) return
    const path = toPosix(relative(REPO_ROOT, join(base, String(filename))))
    if (!isRestartPath(path)) return
    if (hostRestart.note()) {
      log('Host code changed. Quit MoMo bot from the tray to restart with it; the launcher reopens it. Press Ctrl+C here to stop.')
    }
  }

  try {
    fileWatchers = armWatchers(onWatchEvent)
    hostRestart.settle()
    const startUi = hooks.startUi ?? ((dir) => defaultStartUi(dir, (next) => { server = next }))
    let ui
    try {
      ui = await startUi(appDir)
    } catch (error) {
      // A signal can arrive while the first UI build runs. Once a stop is
      // requested, a failed build must not turn the clean stop into an error
      // exit: the finally below still unbinds signals and closes whatever the
      // build installed before failing.
      if (!stopping) throw error
    } finally {
      uiSettled = true
    }
    if (ui !== undefined) server = ui

    for (;;) {
      if (stopping) break
      const binary = resolveBinary()
      if (!binary) throw new Error('Electron is not installed; run the launcher with --prepare-only first.')
      log('MoMo bot is running. Quit it from the tray to reopen it after preparing changes; Ctrl+C here stops the launcher.')
      const exit = await Promise.race([new Promise((resolveExit) => {
        child = spawnApp(binary, appDir, env)
        child.on('error', (error) => {
          warn(error.message)
          resolveExit(1)
        })
        child.on('exit', (code, signal) => resolveExit(signal ? 1 : code ?? 0))
      }), stopped])
      if (stopping) break
      child = null
      if (!hostRestart.pending) return exit
      log('Restarting MoMo bot after host changes...')
      env = { ...prepareRun() }
      hostRestart.settle()
    }
    return stopCode
  } finally {
    signals.off('SIGINT', onSigint)
    signals.off('SIGTERM', onSigterm)
    await closeWatchers()
  }
}

export async function main(argv = process.argv.slice(2), hooks = {}) {
  const args = parseLauncherArgs(argv)
  if (args.help) {
    console.log(USAGE)
    return
  }
  const prepareRun = hooks.prepare ?? (() => prepare(args))
  const run = hooks.runNpm ?? runNpm
  const dev = hooks.runDev ?? runDev
  if (args.dev && !args.prepareOnly) {
    process.exitCode = await dev(args, hooks)
    return
  }
  const env = prepareRun()
  if (args.prepareOnly) {
    // npm start's prestart builds the window, and --dev builds it in runDev. This path exits
    // before either, so the window build has to happen here or app/ui/dist stays missing.
    log('Building the app window...')
    run(['run', 'build'], join(REPO_ROOT, 'app'), { env })
    log('Ready. Run the launcher again to open MoMo bot.')
    return
  }
  log('Starting MoMo bot. Configure model providers in Settings; quit from the tray to stop.')
  run(['start'], join(REPO_ROOT, 'app'), { env })
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(`[momo-bot] ${error?.message ?? error}`)
    process.exit(1)
  })
}
