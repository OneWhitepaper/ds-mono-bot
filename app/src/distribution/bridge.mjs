import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { componentIds, defaultOrigin, failure, trustConfig } from './catalog.mjs'
import { createComponentStore } from './components.mjs'

export function loadDistribution(app, here) {
  const development = !app.isPackaged
  const file = development ? process.env.MOMO_DISTRIBUTION_CONFIG : join(here, '../ui/dist/distribution.json')
  try {
    if (file) {
      const config = JSON.parse(readFileSync(file, 'utf8'))
      return trustConfig(config, { development: development || config.preview === true })
    }
    if (process.env.MOMO_DISTRIBUTION_PUBLIC_KEY) return trustConfig({
      origin: process.env.MOMO_DISTRIBUTION_ORIGIN, publicKey: process.env.MOMO_DISTRIBUTION_PUBLIC_KEY,
    })
  } catch { /* A missing trust anchor disables remote downloads. */ }
  return { origin: defaultOrigin }
}

export function createComponentBridge({ app, here, config, profile, channel, fetch, onChange, go, flow, openPath }) {
  const build = join(here, '..', 'build')
  const bundled = app.isPackaged ? {
    'momo-go': join(process.resourcesPath, 'sayhand'),
    'momo-flow': join(process.resourcesPath, 'momo-flow'),
  } : process.env.MOMO_DISTRIBUTION_CONFIG ? {} : {
    'momo-go': join(build, 'sayhand-x64'),
    'momo-flow': join(build, 'momo-flow'),
  }
  const store = createComponentStore({
    config, profile, bundled, desktop: app.getVersion(), fetch, channel: config.nightly ? () => 'nightly' : channel, onChange,
    cache: join(app.getPath('userData'), 'component-cache'),
  })
  let recovery
  const commands = new Map()

  async function manage(id, action) {
    const component = store.get(id)
    if (!component.status().available) throw failure('unavailable')
    if (action === 'open') {
      const directory = component.directory()
      if (directory && await openPath(directory)) throw failure('storage')
      return
    }
    if (action === 'pause' || action === 'cancel') {
      await component.interrupt(action === 'pause' ? 'paused' : 'cancelled')
      await commands.get(id)?.done.catch(() => {})
      return
    }
    const pending = commands.get(id)
    if (pending?.action === action) return pending.done
    const command = { action }
    command.done = (async () => {
      if (pending) {
        if (action === 'uninstall') await component.interrupt('cancelled')
        await pending.done.catch(() => {})
      }
      if (action === 'resume' || action === 'retry') action = component.resumeAction()
      const isFlow = id === 'momo-flow'
      if (action === 'uninstall') {
        if (isFlow) {
          const result = await flow().dispatch('uninstall')
          if (result.state === 'error') throw failure('storage')
        } else {
          await component.interrupt('cancelled')
          await go().dispatch('stop')
          await component.remove()
        }
        return
      }
      if (!['install', 'repair', 'update'].includes(action)) throw failure('command')
      if (action === 'install' && isFlow) {
        const result = await flow().dispatch('install')
        if (result.state === 'error') throw failure('install')
        return
      }
      if (action !== 'install') await (isFlow ? flow() : go()).dispatch('stop')
      await component.ensure(action)
    })()
    commands.set(id, command)
    try { await command.done } finally {
      if (commands.get(id) === command) commands.delete(id)
    }
  }

  async function dispatch(id, action) {
    await store.ready
    if (action === 'check') return store.check()
    if (action !== 'status') {
      try {
        await manage(id, action)
      } catch (error) {
        if (!['paused', 'cancelled'].includes(error.code)) throw error
      }
    }
    return store.snapshot()
  }

  function recover() {
    recovery ??= store.ready.then(() => {
      for (const id of componentIds) {
        if (store.get(id).status().state === 'waiting') void manage(id, 'resume').catch(() => {})
      }
    })
    return recovery
  }

  return { dispatch, recover, get: store.get, ready: store.ready, close: store.close }
}
