import { extname, isAbsolute } from 'node:path'
import { lstat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

const MESSAGE = 'ds-bot:comfyui-runtime'
const RESPONSE = MESSAGE + ':response'
const ACTIONS = new Set([
  'status', 'setupCli', 'cliCommand', 'cancel', 'installManaged', 'installManagedDefault', 'startManaged', 'stopManaged',
  'repairManaged', 'removeManaged', 'checkManaged', 'rollbackManaged', 'openEditor', 'openOutput',
  'addModelDirectory', 'removeModelDirectory', 'externalCandidates', 'invalidateEditor', 'managedWorkflow',
])
const PREVIEWS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.flac', '.ogg', '.pdf'])
const REQUEST_TIMEOUT = { installManaged: 300_000, startManaged: 120_000, addModelDirectory: 300_000, externalCandidates: 2000, managedWorkflow: 4000 }

export function createComfyBridge({ runtimeFactory, pickInstall, pickModelDirectory, openExternal, openPath, showItemInFolder, invalidateEditor, managedWorkflow }) {
  let runtime
  let closed = false
  const getRuntime = () => {
    if (closed) throw new Error('The desktop runtime is closing.')
    runtime ??= Promise.resolve().then(runtimeFactory).catch(error => { runtime = undefined; throw error })
    return runtime
  }
  const dispatch = async (action, body = {}) => {
    if (action === 'invalidateEditor') {
      invalidateEditor?.(body.instanceId)
      return true
    }
    if (action === 'openEditor') {
      const url = new URL(body.url)
      if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
          url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error('Invalid local ComfyUI address.')
      await openExternal(url.href)
      return true
    }
    if (action === 'openOutput') {
      if (typeof body.path !== 'string' || !isAbsolute(body.path) || !(await lstat(body.path)).isFile()) throw new Error('This ComfyUI file is unavailable.')
      if (!PREVIEWS.has(extname(body.path).toLowerCase())) showItemInFolder(body.path)
      else {
        const error = await openPath(body.path)
        if (error) throw new Error('This ComfyUI file could not be opened.')
      }
      return true
    }
    const adapter = await getRuntime()
    if (action === 'managedWorkflow') {
      const { managed } = await adapter.dispatch('status')
      return managed?.state === 'running' ? managedWorkflow?.(managed) ?? null : null
    }
    if (action === 'installManaged') {
      const input = await pickInstall(body.source === 'archive')
      return input ? adapter.dispatch(action, input) : adapter.dispatch('status')
    }
    if (action === 'addModelDirectory') {
      const directory = await pickModelDirectory()
      return directory ? adapter.dispatch(action, { directory }) : adapter.dispatch('status')
    }
    if (action === 'removeModelDirectory') return adapter.dispatch(action, { id: body.id })
    return adapter.dispatch(action)
  }
  return {
    handle(message, send) {
      if (message?.type !== MESSAGE || typeof message.id !== 'string' || !ACTIONS.has(message.action)) return
      void dispatch(message.action, message.body).then(
        result => ({ result }),
        error => ({ error: typeof error?.message === 'string' ? error.message.slice(0, 450) : 'The desktop ComfyUI operation failed.' }),
      ).then(reply => {
        try { send({ type: RESPONSE, id: message.id, ...reply }) } catch { /* host stopped */ }
      })
    },
    async close() {
      closed = true
      const instance = await runtime?.catch(() => null)
      await instance?.close()
    },
  }
}

export function createComfyRuntimeClient({ proc = process, send }) {
  const pending = new Map()
  let closed = false
  const onMessage = message => {
    if (message?.type !== RESPONSE) return
    const match = pending.get(message.id)
    if (match) match(message)
  }
  proc.on('message', onMessage)
  return {
    request(action, body) {
      if (closed) return Promise.reject(new Error('The desktop ComfyUI service is closed.'))
      return new Promise((resolve, reject) => {
        const id = randomUUID()
        const timer = setTimeout(() => finish({ error: 'The desktop ComfyUI operation timed out.' }), REQUEST_TIMEOUT[action] ?? 60_000)
        timer.unref?.()
        function finish(message) {
          clearTimeout(timer)
          pending.delete(id)
          if (message.error) reject(Object.assign(new Error(message.error), { code: 'comfyui/runtime' }))
          else resolve(message.result)
        }
        pending.set(id, finish)
        Promise.resolve().then(() => send({ type: MESSAGE, id, action, body })).catch(error => finish({ error: error.message }))
      })
    },
    close() {
      closed = true
      proc.off('message', onMessage)
      for (const finish of pending.values()) finish({ error: 'The desktop ComfyUI service closed.' })
    },
  }
}
