export function redactBrowserDiagnosticUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin.slice(0, 160)
    if (url.href === 'about:blank') return 'about:blank'
    return `${url.protocol}<redacted>`
  } catch {
    return '<invalid-url>'
  }
}
