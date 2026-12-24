export const PREVIEW_WIDTHS = { fit: null, desktop: 1280, tablet: 768, phone: 390 }
export const PREVIEW_APPEARANCES = ['system', 'light', 'dark']
export const PREVIEW_ZOOM = [100, 150, 200]

export function isLocalDevPage(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
  const host = url.hostname.replace(/\.$/u, '')
  if (['localhost', '[::1]', '0.0.0.0'].includes(host) || host.endsWith('.localhost') || (/^\d+(?:\.\d+){3}$/u.test(host) && host.startsWith('127.'))) return true
  return Boolean(url.port && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d[\d.]*$/u.test(host))
}

export function browserReferenceUrl(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) return ''
  return `${url.origin}${url.pathname}`.slice(0, 500)
}

export function previewBounds(rect, viewport) {
  const width = Math.min(rect.width, PREVIEW_WIDTHS[viewport] ?? rect.width)
  return { left: rect.left + (rect.width - width) / 2, top: rect.top, width, height: rect.height }
}

export function elementReference(element) {
  if (!element?.selector) return ''
  const lines = [`Selector: ${element.selector}`, `Size: ${element.width} × ${element.height} px`]
  if (element.component) lines.push(`Component: ${element.component}`)
  return lines.join('\n')
}
