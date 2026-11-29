import { flushDrafts } from '../../../ds-bot/src/client/draft-keep.js'

const RELOADED_ENTRY = 'ds-bot:ui-reloaded-entry'
const RECOVERY_TARGET = 'ds-bot:ui-recovery-target'
const TARGETS = new Set([
  'agent:automations',
  'settings.section:account', 'settings.section:plugins', 'settings.section:agent-presets',
  'settings.section:archived-sessions', 'settings.section:general',
])

export function isModuleLoadError(error) {
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for /iu.test(error?.message ?? '')
}

async function latestEntry() {
  const url = new URL('./index.html', globalThis.location.href)
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(5000) })
  if (!response.ok) return null
  const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
  const src = doc.querySelector('script[type="module"][src]')?.getAttribute('src')
  return src ? new URL(src, url).href : null
}

export function createUiRecovery({
  readEntry = () => globalThis.document?.querySelector?.('script[type="module"][src]')?.src,
  readLatestEntry = latestEntry,
  storage = () => globalThis.sessionStorage,
  flush = flushDrafts,
  reload = () => globalThis.location.reload(),
} = {}) {
  let pending = null
  let reloading = false
  const saveTarget = (slotName) => {
    const target = slotName === 'settings.general.item:session-log-deepseek' ? 'settings.section:general' : slotName
    const store = storage()
    if (TARGETS.has(target)) store?.setItem(RECOVERY_TARGET, target)
    else store?.removeItem(RECOVERY_TARGET)
  }
  const reloadView = (slotName) => {
    if (reloading) return
    try { saveTarget(slotName) } catch { /* manual Retry still works without storage */ }
    flush()
    reloading = true
    reload()
  }
  return {
    recover(error, slotName, isCurrent = () => true) {
      if (reloading || !isModuleLoadError(error)) return Promise.resolve(false)
      if (pending?.isCurrent()) return pending.promise
      const attempt = { isCurrent }
      pending = attempt
      attempt.promise = (async () => {
        try {
          const current = readEntry()
          if (!current) return false
          const latest = await readLatestEntry()
          if (reloading || !isCurrent() || !latest || latest === current || new URL(latest).origin !== new URL(current).origin) return false
          // A rejected React.lazy promise stays rejected. Reload only for a confirmed new
          // entry, once per build per window; unavailable storage disables automatic reload.
          const store = storage()
          if (!store || store.getItem(RELOADED_ENTRY) === latest) return false
          store.setItem(RELOADED_ENTRY, latest)
          reloadView(slotName)
          return true
        } catch { return false }
      })().finally(() => { if (pending === attempt) pending = null })
      return attempt.promise
    },
    retry(error, slotName) {
      if (!isModuleLoadError(error)) return false
      reloadView(slotName)
      return true
    },
    takeTarget() {
      try {
        const store = storage()
        const target = store?.getItem(RECOVERY_TARGET)
        store?.removeItem(RECOVERY_TARGET)
        return TARGETS.has(target) ? target : null
      } catch { return null }
    },
  }
}

export const uiRecovery = createUiRecovery()
