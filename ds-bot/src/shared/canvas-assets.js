export const CANVAS_MAX_ASSETS = 64
export const CANVAS_MAX_ASSET_BYTES = 2 * 1024 * 1024
export const CANVAS_MAX_BUNDLE_BYTES = 4 * 1024 * 1024
export const CANVAS_MAX_PAGE_BYTES = 8 * 1024 * 1024

const TYPES = new Map(Object.entries({
  html: 'text/html', htm: 'text/html', css: 'text/css',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', woff: 'font/woff', woff2: 'font/woff2',
}))
const SENSITIVE = /(?:^|[ ._-])(?:credentials?|secrets?|passwords?|private[ _-]?keys?|id_rsa|id_ed25519|keystore|keychain|tokens?|auth)(?:$|[ ._-])/iu
const DEV_NAMES = /^(?:desktop\.ini|thumbs\.db|node_modules|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu

export function canvasPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1200) return null
  return path.split('/').every(part => (
    part.length > 0 && !part.startsWith('.') && !/[ .]$/u.test(part)
    && !/[\\<>:"|?*#\p{Cc}]/u.test(part) && !SENSITIVE.test(part) && !DEV_NAMES.test(part)
  )) ? path : null
}

export function canvasMime(path) {
  return TYPES.get(/\.([a-z0-9]+)$/iu.exec(path)?.[1].toLowerCase()) ?? null
}

export function canvasDirectory(path) {
  return path.slice(0, path.lastIndexOf('/') + 1)
}

export function canvasReference(entry, current, value) {
  if (!canvasPath(entry) || !canvasPath(current) || typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw.length || raw.length > 1600 || /^[a-z][a-z0-9+.-]*:|^[\\/#]/iu.test(raw)) return null
  const [rawPath] = raw.split(/[?#]/u, 1)
  if (!rawPath) return null
  const floor = canvasDirectory(entry)
  if (!current.startsWith(floor)) return null
  const parts = canvasDirectory(current).split('/').filter(Boolean)
  const floorDepth = floor.split('/').filter(Boolean).length
  for (const segment of rawPath.split('/')) {
    let part
    try { part = decodeURIComponent(segment) } catch { return null }
    if (part === '.') continue
    if (part === '..') {
      if (parts.length <= floorDepth) return null
      parts.pop()
      continue
    }
    if (part.includes('/') || !canvasPath(part)) return null
    parts.push(part)
  }
  const path = parts.join('/')
  const mime = canvasMime(path)
  const hash = raw.indexOf('#')
  const fragment = hash === -1 ? '' : raw.slice(hash, hash + 300)
  return canvasPath(path) && mime ? { path, mime, fragment } : null
}
