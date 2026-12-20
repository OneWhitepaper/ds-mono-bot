import { isAbsolute, join } from 'node:path'
import { createComfyCli } from './cli.mjs'
import { createManagedComfy } from './managed.mjs'
import { comfyDesktopAddresses } from './external-discovery.mjs'

export function createComfyRuntime({ dataDir, runtimeDir, pythonPath, fetchImpl = fetch }) {
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) throw new TypeError('ComfyUI data directory must be absolute.')
  const root = join(dataDir, 'comfyui')
  const cli = createComfyCli({ root, runtimeDir, pythonPath, fetchImpl })
  const managed = createManagedComfy({ root, fetchImpl, cli })
  let active = null
  let cliState = null
  let closed = false
  let closing

  async function status() {
    const [ready, managedStatus] = await Promise.all([cli.ready(), managed.status()])
    if (ready) cliState = null
    const managedState = active?.kind === 'managed' && ['missing', 'stopped', 'paused'].includes(managedStatus.state)
      ? { ...managedStatus, state: 'installing' } : managedStatus
    return {
      cli: cliState ?? (ready ? { state: 'ready', version: cli.version } : { state: 'missing' }),
      managed: managedState,
    }
  }

  function begin(kind, work) {
    if (closed) throw new Error('ComfyUI is shutting down.')
    if (active) throw new Error('Another ComfyUI setup operation is in progress.')
    const controller = new AbortController()
    const op = { kind, controller }
    active = op
    op.finished = Promise.resolve().then(() => work(controller.signal)).finally(() => {
      if (active === op) active = null
    })
    return op.finished
  }

  async function dispatch(action, payload = {}) {
    if (closed && action !== 'status') throw new Error('ComfyUI is shutting down.')
    switch (action) {
      case 'status':
        return status()
      case 'externalCandidates': {
        const urls = await comfyDesktopAddresses().catch(() => [])
        return { urls, managedUrls: managed.localAddresses() }
      }
      case 'cliCommand':
        return cli.command()
      case 'setupCli':
        if (await cli.ready() || active?.kind === 'cli' || active?.kind === 'managed') return status()
        void begin('cli', async signal => {
          try {
            cliState = { state: 'installing' }
            await cli.install(signal)
            cliState = null
          } catch (error) {
            cliState = signal.aborted ? { state: 'cancelled' } : { state: 'error', error: error.message }
          }
        })
        return status()
      case 'cancel':
        active?.controller.abort()
        return status()
      case 'installManagedDefault':
        managed.assertSupported()
        if ((await managed.status()).installed || active?.kind === 'managed') return status()
        void begin('managed', signal => managed.install({}, signal))
        return status()
      case 'installManaged':
      case 'repairManaged':
        managed.assertSupported()
        if (managed.running()) throw new Error('Stop the managed ComfyUI instance before repairing or replacing its environment.')
        void begin('managed', signal => managed.install(payload, signal, { repair: action === 'repairManaged' }))
        return status()
      case 'ensureStarted':
      case 'startManaged':
        managed.assertSupported()
        if (active?.kind === 'start') await active.finished
        else if (!managed.running()) await begin('start', signal => managed.start(signal))
        return status()
      case 'stopManaged':
        await begin('stop', () => managed.stop())
        return status()
      case 'checkManaged':
        await managed.check()
        return status()
      case 'removeManaged':
        await begin('remove', () => managed.remove())
        return status()
      case 'rollbackManaged':
        await begin('rollback', () => managed.rollback())
        return status()
      case 'addModelDirectory':
      case 'removeModelDirectory':
        managed.assertSupported()
        if (managed.running()) throw new Error('Stop the managed ComfyUI instance before changing model directories.')
        await begin('models', () => action === 'addModelDirectory' ? managed.models.add(payload.directory) : managed.models.remove(payload.id))
        return status()
      default:
        throw new Error('Unknown ComfyUI runtime action.')
    }
  }

  function close() {
    if (closing) return closing
    closed = true
    const operation = active
    operation?.controller.abort()
    closing = (async () => {
      await operation?.finished.catch(() => {})
      await managed.stop()
    })()
    return closing
  }
  return { dispatch, close }
}
