import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { isNewer } from '../update-feed-helpers.mjs'
import { sayHandVersion } from '../sayhand-release.mjs'
import { candidates, componentIds, failure, getCatalog, verifyCatalog } from './catalog.mjs'
import { download } from './download.mjs'
import { componentVersion, existingGoFiles, extractComponent, inventory, readJson, removeGoFiles, saveJson } from './files.mjs'

const actions = ['install', 'repair', 'update']
const validDirectory = /^v-[a-f0-9-]{36}$/u
const empty = { state: 'idle', received: 0, total: 0, speed: 0, error: null }

function problem(error) {
  if (error.code === 'ENOSPC') return 'space'
  if (['EPERM', 'EACCES', 'EBUSY', 'EROFS'].includes(error.code)) return 'storage'
  if (error.name === 'TimeoutError') return 'timeout'
  return error.code && /^[a-z]+(-\d{3})?$/u.test(error.code) ? error.code : 'network'
}

export function supportsComponent(id) {
  if (id === 'momo-go') return process.platform === 'win32' && process.arch === 'x64' && Number(release().split('.')[2]) >= 19041
  return id === 'momo-flow' && ['win32', 'darwin', 'linux'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)
}

// Mutable settings and projects stay in the host's account directories. Only
// verified compressed bytes are shared between profiles of the same OS user.
export function createComponentStore({ profile, cache, bundled, config, desktop, fetch, onChange, channel, supported = supportsComponent }) {
  let closed = false
  let checking
  const catalogAbort = new AbortController()
  const components = new Map()
  const snapshot = () => Object.fromEntries([...components].map(([id, item]) => [id, item.status()]))
  const notify = () => { if (!closed) onChange(snapshot()) }

  function component(id) {
    const root = join(profile, 'components', id)
    const current = join(root, 'current.json')
    const pending = join(root, 'pending.json')
    const removed = join(root, 'removed.json')
    const goDirectory = join(profile, 'sayhand', 'native', 'app')
    const available = supported(id)
    let status = { id, available, ...empty, removed: existsSync(removed) }
    let task
    let interrupted
    let legacy
    let builtIn
    let previous
    let active
    let trial = false
    let latest

    function emit(update) {
      status = { ...status, ...update }
      notify()
    }

    function receipt(record) {
      if (!validDirectory.test(record?.dir) || !config?.key) return null
      try {
        const entries = verifyCatalog(config, record.envelope)
        const entry = candidates(entries, { id, desktop, channel: config.nightly ? 'nightly' : 'alpha' })
          .find(row => row.sha256 === record.sha256)
        if (entry) return { dir: record.dir, sha256: record.sha256, envelope: record.envelope, entry, path: join(root, record.dir) }
      } catch { /* Ignore a damaged or untrusted local receipt. */ }
      return null
    }

    function persist(next, backup, testing = false) {
      const record = item => item && { dir: item.dir, sha256: item.sha256, envelope: item.envelope }
      return saveJson(current, { active: record(next), previous: record(backup), trial: testing })
    }

    function describe() {
      const local = active ?? legacy ?? builtIn
      const localVersion = local?.entry.version
      const update = !!latest && !!local && (isNewer(latest.version, localVersion) ||
        (latest.version === localVersion && latest.build > (local.entry.build ?? 0) && latest.tree !== local.entry.tree &&
          !(local.path === goDirectory && latest.goExecutable === local.entry.goExecutable)))
      emit({
        version: localVersion, availableVersion: latest?.version, size: latest?.size,
        disk: (active?.entry.unpacked ?? 0) + (previous?.entry.unpacked ?? 0) || local?.entry.unpacked,
        canUpdate: update, removed: existsSync(removed),
      })
    }

    async function bundledRuntime(signal) {
      const path = bundled[id]
      if (!path) return null
      const version = await componentVersion(id, path)
      if (!version) return null
      // The desktop's code signing can change binaries after the component archive is built.
      const shipped = id === 'momo-flow' && config?.bundledFlow
      const entry = shipped?.version === version ? shipped : { version, ...await inventory(path, signal) }
      return { path, entry }
    }

    async function initialize() {
      if (!available) return
      const wasRemoved = status.removed
      const record = await readJson(current)
      active = wasRemoved ? null : receipt(record?.active)
      trial = !!active && record.trial === true
      previous = wasRemoved ? null : receipt(record?.previous)
      if (!active && previous) {
        active = previous
        previous = null
        await persist(active)
      }
      const state = await readJson(pending)
      if (actions.includes(state?.action)) {
        interrupted = { action: state.action, paused: !!state.paused }
        if (/^[a-f0-9]{64}$/u.test(state.sha256) && Number.isSafeInteger(state.total) && state.total > 0) {
          interrupted.sha256 = state.sha256
          interrupted.total = state.total
        }
      }
      if (!active && id === 'momo-go' && !wasRemoved) {
        const unpacked = await existingGoFiles(goDirectory, config?.goExecutable)
        if (unpacked) legacy = { path: goDirectory, entry: { version: sayHandVersion, unpacked, goExecutable: config.goExecutable } }
      }
      if (!legacy && !wasRemoved) builtIn = await bundledRuntime()
      if (id === 'momo-flow' && builtIn && interrupted?.action === 'install') await interrupt('cancelled')
      if (wasRemoved || (record && (!record.active || active))) await cleanup()
      describe()
      if (interrupted) {
        const total = interrupted.total || 0
        const part = total && await stat(partialFile()).catch(() => null)
        emit({ state: interrupted.paused ? 'paused' : 'waiting', action: interrupted.action,
          received: Math.min(part?.size || 0, total), total })
      }
    }

    function partialFile() {
      return join(cache, interrupted.sha256 + '.tgz.part')
    }

    async function discardPartial() {
      if (interrupted?.sha256) await rm(partialFile(), { force: true })
    }

    async function cleanup() {
      const directories = await readdir(root).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return []
      })
      for (const name of directories) {
        if (!validDirectory.test(name) && !/^stage-[a-zA-Z0-9]+$/u.test(name)) continue
        if (name !== active?.dir && name !== previous?.dir) {
          await rm(join(root, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
        }
      }
    }

    async function localRuntime(signal) {
      while (active) {
        try {
          if ((await inventory(active.path, signal)).tree === active.entry.tree &&
              await componentVersion(id, active.path) === active.entry.version) return active.path
        } catch (error) {
          signal.throwIfAborted()
          if (error.code !== 'ENOENT' && error.code !== 'archive') throw error
        }
        await restorePrevious()
      }
      if (legacy?.path === goDirectory && !await existingGoFiles(goDirectory, legacy.entry.goExecutable)) legacy = null
      if (legacy) return legacy.path
      builtIn = await bundledRuntime(signal)
      return builtIn?.path ?? null
    }

    function select(entries) {
      latest = candidates(entries, { id, desktop, channel: channel() })[0]
      describe()
      return latest
    }

    async function activate(stage, envelope, entry) {
      const dir = 'v-' + randomUUID()
      await rename(stage, join(root, dir))
      const next = { dir, sha256: entry.sha256, envelope }
      const fallback = trial ? previous : active
      try {
        await persist(next, fallback, true)
      } catch (error) {
        await rm(join(root, dir), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
        throw error
      }
      previous = fallback
      active = { ...next, entry, path: join(root, dir) }
      trial = true
      await cleanup().catch(() => {})
      return active.path
    }

    async function install(action, signal) {
      if (action === 'install') {
        const path = await localRuntime(signal)
        if (path) return path
      }
      const { entries, envelope } = await getCatalog(config, fetch, signal)
      const entry = select(entries)
      if (!entry) throw failure('unavailable')
      if (action === 'update' && !status.canUpdate) return directory()
      if (interrupted.sha256 !== entry.sha256) await discardPartial()
      interrupted = { action, paused: false, sha256: entry.sha256, total: entry.size }
      await saveJson(pending, interrupted)
      const archive = await download({ config, entry, cache, fetch, signal, progress: emit, repair: action === 'repair' })
      signal.throwIfAborted()
      emit({ state: 'installing', speed: 0 })
      const stage = await mkdtemp(join(root, 'stage-'))
      try {
        await extractComponent(archive, stage, entry, signal)
        signal.throwIfAborted()
        return await activate(stage, envelope, entry)
      } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      }
    }

    async function run(action, signal) {
      try {
        interrupted = { ...interrupted, action, paused: false }
        await saveJson(pending, interrupted)
        const path = await install(action, signal)
        if (!path) throw failure('unavailable')
        if (existsSync(removed)) await rm(removed, { force: true })
        await rm(pending, { force: true })
        interrupted = null
        describe()
        emit({ ...empty, checkError: null })
        return path
      } catch (error) {
        const reason = signal.aborted ? signal.reason.code : problem(error)
        if (reason === 'paused') {
          interrupted = { ...interrupted, action, paused: true }
          await saveJson(pending, interrupted)
          emit({ state: 'paused', speed: 0 })
        } else if (reason !== 'closing') {
          await rm(pending, { force: true }).catch(() => {})
          if (reason === 'cancelled') {
            await discardPartial().catch(() => {})
            emit(empty)
          } else emit({ state: 'error', error: reason, speed: 0 })
          interrupted = null
        }
        throw failure(reason)
      }
    }

    function ensure(action = 'install') {
      if (closed || !available || !actions.includes(action) || (action !== 'install' && existsSync(removed))) {
        return Promise.reject(failure('unavailable'))
      }
      if (task) return task.done
      if (interrupted?.paused && action === 'install') return Promise.reject(failure('paused'))
      const controller = new AbortController()
      emit({ ...empty, state: 'preparing', action })
      const done = run(action, controller.signal).finally(() => { task = null })
      task = { controller, done }
      return done
    }

    async function interrupt(reason) {
      if (task) {
        task.controller.abort(failure(reason))
        await task.done.catch(() => {})
      }
      if (reason === 'cancelled' && interrupted) {
        await rm(pending, { force: true })
        await discardPartial()
        interrupted = null
        emit(empty)
      }
    }

    async function restorePrevious() {
      await persist(previous)
      active = previous
      previous = null
      trial = false
      describe()
    }

    async function rollback() {
      if (!active || !trial) return false
      await restorePrevious()
      emit({ state: 'error', error: 'startup', action: 'install' })
      return !!(active ?? builtIn)
    }

    const directory = () => active?.path ?? legacy?.path ?? builtIn?.path

    return {
      status: () => status, initialize, select, ensure, interrupt, rollback,
      directory,
      isBundled: () => Boolean(builtIn),
      legacyExecutable: path => path === goDirectory ? legacy?.entry.goExecutable : undefined,
      resumeAction() {
        const action = interrupted?.action ?? status.action ?? 'install'
        if (interrupted) interrupted.paused = false
        return action
      },
      async confirm() {
        if (active && trial) {
          await persist(active, previous)
          trial = false
        }
      },
      async remove() {
        await interrupt('cancelled')
        if (id === 'momo-go') {
          await removeGoFiles(goDirectory, active?.entry.goExecutable ?? config?.goExecutable)
          if (previous?.entry.goExecutable) await removeGoFiles(goDirectory, previous.entry.goExecutable)
        }
        await saveJson(removed, true)
        active = previous = legacy = builtIn = null
        trial = false
        describe()
        await rm(current, { force: true })
        await cleanup()
        emit(empty)
      },
      checkError(error) {
        if (available && !task) emit({ checkError: error && problem(error) })
      },
      initializeError(error) {
        emit({ state: 'error', error: problem(error) })
      },
    }
  }

  for (const id of componentIds) components.set(id, component(id))
  const ready = Promise.all([...components.values()].map(item => item.initialize().catch(item.initializeError)))
  return {
    ready, snapshot,
    get(id) {
      if (!components.has(id)) throw failure('unavailable')
      return components.get(id)
    },
    async check() {
      await ready
      checking ??= getCatalog(config, fetch, catalogAbort.signal).then(({ entries }) => {
        for (const item of components.values()) {
          item.select(entries)
          item.checkError(null)
        }
      }).catch(error => {
        for (const item of components.values()) item.checkError(error)
      }).finally(() => { checking = null })
      await checking
      return snapshot()
    },
    async close() {
      closed = true
      catalogAbort.abort()
      await Promise.all([...components.values()].map(item => item.interrupt('closing')))
    },
  }
}
