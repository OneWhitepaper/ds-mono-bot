import { FileIcon } from '../../../ds-bot/src/client/icons.js'

export const SIDE_APP_ID_PREFIX = 'side-app:'

export function sideAppOptions({ files = false, extensions, width } = {}) {
  if (typeof files !== 'boolean' || (!files && extensions !== undefined)
    || (files && (!Array.isArray(extensions) || extensions.length === 0 || extensions.length > 32
      || extensions.some(extension => typeof extension !== 'string' || !/^\.[a-z0-9][a-z0-9.+_-]{0,23}$/i.test(extension))))) {
    throw new TypeError('A file Side App requires a list of file extensions such as .csv')
  }
  let sizes
  if (width !== undefined) {
    const min = width?.min ?? 360
    const initial = width?.initial ?? Math.max(min, 480)
    const max = width?.max ?? null
    if (width === null || typeof width !== 'object' || Array.isArray(width)
      || !Number.isInteger(min) || min < 240 || !Number.isInteger(initial) || initial < min || initial > 1_600
      || (max !== null && (!Number.isInteger(max) || max < initial || max > 1_600))) {
      throw new TypeError('A Side App width requires pixel values in min, initial, max order')
    }
    sizes = Object.freeze({ min, initial, max })
  }
  return Object.freeze({
    files,
    ...(files ? { extensions: Object.freeze([...new Set(extensions.map(extension => extension.toLowerCase()))]) } : {}),
    ...(sizes ? { width: sizes } : {}),
  })
}

export function resolvePluginTabs(pluginEntries = []) {
  if (!Array.isArray(pluginEntries)) return []
  return pluginEntries.flatMap(entry => {
    if (!entry || typeof entry.id !== 'string' || !entry.component) return []
    let sideApp = null
    if (entry.id.startsWith(SIDE_APP_ID_PREFIX)) {
      try { sideApp = sideAppOptions(entry.meta?.sideApp ?? {}) } catch { sideApp = null }
      if (!sideApp) return []
    }
    return [{
      id: `plugin:${entry.id}`,
      slotId: entry.id,
      pluginId: entry.pluginId ?? entry.meta?.pluginId ?? null,
      runtime: entry.runtime ?? entry.meta?.runtime ?? null,
      onRetry: typeof entry.onRetry === 'function' ? entry.onRetry : null,
      label: typeof entry.meta?.label === 'function' ? entry.meta.label() : (entry.meta?.label ?? entry.id),
      icon: entry.meta?.icon ?? FileIcon,
      component: entry.component,
      entry,
      teamOnly: entry.meta?.teamOnly === true,
      ...(sideApp ?? {}),
    }]
  })
}

export function matchingFileSideApps(tabs, file) {
  if (typeof file?.path !== 'string' || typeof file.text !== 'string') return []
  const name = file.path.split(/[\\/]/).at(-1).toLowerCase()
  return tabs.filter(tab => tab.files && tab.extensions.some(extension => name.length > extension.length && name.endsWith(extension)))
}
