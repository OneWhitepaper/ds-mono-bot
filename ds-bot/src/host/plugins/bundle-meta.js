// DSH core/management bundles that belong to the host shell itself and are never
// shown or toggled as user-installable Bot plugins.
const SYSTEM_BUNDLES = new Set([
  'ds-bot',
  '@deepseek-ai/ds-bot',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
])

// DSH `PluginLocalizedMeta.title` / `description` can be either a plain string or a
// `LocalizedText` map `{ en: '...', zh: '...' }`.
export function resolveLocalizedText(value, fallback = '') {
  if (typeof value === 'string') return value.trim() || fallback
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const pick = value.en ?? value['en-US'] ?? Object.values(value).find(v => typeof v === 'string' && v.trim())
    if (typeof pick === 'string' && pick.trim()) return pick.trim()
  }
  return fallback
}

export function extractMetaLocales(meta) {
  if (!meta || typeof meta !== 'object') return null
  const out = {}
  const addField = (field, source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return
    for (const [lang, text] of Object.entries(source)) {
      if (typeof text !== 'string' || !text.trim()) continue
      const key = lang.toLowerCase()
      ;(out[key] ??= {})[field] = text.trim()
    }
  }
  addField('name', meta.title)
  addField('description', meta.description)
  return Object.keys(out).length > 0 ? out : null
}

function bundleMatchesCatalog(bundleName, catalogEntry) {
  if (!bundleName || !catalogEntry || catalogEntry.kind !== 'dsh') return false
  if (catalogEntry.install?.packageName === bundleName) return true
  return Array.isArray(catalogEntry.install?.aliases) && catalogEntry.install.aliases.includes(bundleName)
}

export function formatBundleError(error) {
  if (!error || typeof error !== 'object') return null
  if (typeof error.diagnostic === 'string' && error.diagnostic.trim() !== '') return error.diagnostic.trim()
  if (error.code === 'incompatible-version' && Array.isArray(error.incompatible) && error.incompatible.length > 0) {
    const item = error.incompatible[0]
    const reqs = Object.entries(item?.requirements ?? {}).map(([k, v]) => `${k} ${v}`).join(', ')
    if (item?.name && item?.version && item?.runtimeVersion) {
      return reqs
        ? `Incompatible with DSH ${item.runtimeVersion}: ${item.name}@${item.version} requires ${reqs}`
        : `Incompatible with DSH ${item.runtimeVersion}: ${item.name}@${item.version}`
    }
    return 'Incompatible with the running DSH version.'
  }
  return typeof error.code === 'string' && error.code.trim() !== '' ? error.code.trim() : null
}

export function isBundleAvailable(bundle) {
  return Boolean(bundle && (bundle.availability === 'installation' || bundle.availability === 'profile')
    && (bundle.installed || bundle.enabled))
}

export function isSystemBundle(bundle, catalogEntries) {
  if (!bundle?.name) return true
  if (SYSTEM_BUNDLES.has(bundle.name)) return true
  if (catalogEntries.some(entry => bundleMatchesCatalog(bundle.name, entry))) return false
  return bundle.readOnlyReason === 'management-required' && !bundle.removable && !bundle.optional
}
