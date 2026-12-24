export function localPreviewHref(href) {
  if (typeof href !== 'string' || href.length > 2000 || !/^https?:\/\//iu.test(href)) return null
  const url = URL.parse(href)
  if (!url || url.username || url.password) return null
  const host = url.hostname.replace(/\.$/u, '')
  const isLoopback = host === 'localhost' || host === '[::1]' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/u.test(host)
  return isLoopback ? url.href : null
}
