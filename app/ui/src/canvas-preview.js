import { CANVAS_MAX_ASSETS, CANVAS_MAX_PAGE_BYTES, canvasMime, canvasPath, canvasReference } from '../../../ds-bot/src/shared/canvas-assets.js'
import { themeCssWithoutImports } from '../../../ds-bot/src/shared/theme-css.js'
import { HTML_PREVIEW_CSP, prepareHtmlPreview } from './html-preview.js'

const CSS_URL = /url\(\s*(?:"([^"\\\r\n]+)"|'([^'\\\r\n]+)'|([^"'()\\\s]+))\s*\)/giu
const LINK_SELECTOR = 'a[href],area[href]'
const IMAGE_SELECTOR = 'img[src],svg image[href],svg image[xlink\\:href]'
const STYLE_SELECTOR = 'style,[style]'
const MAX_MARKUP = 12 * 1024 * 1024
const LINK_ATTR = 'data-momo-canvas-link'

// This is the only script authorized in a static Canvas. The hash is derived
// from this exact string, without bundler-dependent function serialization.
const BRIDGE = `(function () {
  const script = document.currentScript
  const nonce = script.dataset.nonce
  const fragment = script.dataset.fragment
  script.remove()
  window.addEventListener('click', event => {
    if (!event.isTrusted || event.button !== 0) return
    const link = event.target.closest?.('a[data-momo-canvas-link],area[data-momo-canvas-link]')
    if (!link) return
    event.preventDefault()
    event.stopImmediatePropagation()
    parent.postMessage({ type: 'momo-canvas-link', nonce, index: Number(link.dataset.momoCanvasLink) }, '*')
  }, true)
  if (fragment) window.addEventListener('DOMContentLoaded', () => {
    location.replace('about:srcdoc' + fragment)
  }, { once: true })
}());`
const BRIDGE_HASH = 'sha256-Z1xuJRfyVf0q25RCPQQYjwF70w9aXeoDubR+GLXmHX8='

const parse = text => new DOMParser().parseFromString(text, 'text/html')
const dataUrl = asset => asset?.base64 ? `data:${asset.mime};base64,${asset.base64}` : null
const stylesheetText = css => css.replace(/</gu, '\\3c ')

function readStylesheet(asset) {
  if (asset?.mime !== 'text/css' || typeof asset.base64 !== 'string') return null
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(asset.base64), c => c.charCodeAt(0))) } catch { return null }
}

function applyBridge(preview, { interactive, nonce, fragment }) {
  const doc = parse(preview.html)
  const meta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')
  if (!meta || (!interactive && meta.content !== HTML_PREVIEW_CSP)) return preview
  if (!interactive) meta.content = meta.content.replace("script-src 'none'", `script-src '${BRIDGE_HASH}'`)
  const script = doc.createElement('script')
  script.dataset.nonce = nonce
  script.dataset.fragment = fragment
  script.textContent = BRIDGE
  meta.after(script)
  return { ...preview, html: `<!doctype html>${doc.documentElement.outerHTML}`, nonce, hasBridge: true }
}

export async function prepareCanvasHtml(text, { entry, current = entry, fragment = '', interactive, load, signal }) {
  const fallback = () => prepareHtmlPreview(text, { interactive })
  if (text.length > CANVAS_MAX_PAGE_BYTES || !canvasPath(entry) || !canvasPath(current) || canvasMime(current) !== 'text/html' || typeof load !== 'function') return fallback()
  const doc = parse(text)
  const refs = new Map()
  const resources = new Map()
  let remainingMarkup = MAX_MARKUP - text.length
  const embed = asset => {
    if (!asset?.base64 || asset.base64.length + 64 > remainingMarkup) return null
    remainingMarkup -= asset.base64.length + 64
    return dataUrl(asset)
  }
  const ref = (url, from, mimes) => {
    const target = canvasReference(entry, from, url)
    if (!target || !mimes(target.mime)) return null
    if (!refs.has(target.path) && refs.size >= CANVAS_MAX_ASSETS) return null
    refs.set(target.path, target)
    return target
  }
  const loadMissing = async () => {
    const pending = [...refs.keys()].filter(path => !resources.has(path))
    if (!pending.length) return
    signal?.throwIfAborted()
    const results = await load(pending, signal)
    for (const path of pending) resources.set(path, null)
    for (const value of Array.isArray(results) ? results : []) {
      const requested = refs.get(value?.path)
      if (requested && requested.mime === value.mime && resources.has(value.path)) resources.set(value.path, value)
    }
  }

  const cssMime = mime => mime === 'text/css'
  const htmlMime = mime => mime === 'text/html'
  const imageMime = mime => mime.startsWith('image/')
  const cssResourceMime = mime => imageMime(mime) || mime.startsWith('font/')
  const cssUrls = (css, from, lookup) => css.replace(CSS_URL, (raw, quoted, single, plain) => {
    const path = ref(quoted ?? single ?? plain, from, cssResourceMime)?.path
    const url = path === undefined ? null : lookup(resources.get(path))
    return url ? `url("${url}")` : raw
  })

  for (const node of doc.querySelectorAll(`[${LINK_ATTR}]`)) node.removeAttribute(LINK_ATTR)
  const anchors = [...doc.querySelectorAll(LINK_SELECTOR)].map(node => [node, ref(node.getAttribute('href'), current, htmlMime)])
  const images = [...doc.querySelectorAll(IMAGE_SELECTOR)].map(node => {
    const attr = node.hasAttribute('src') ? 'src' : node.hasAttribute('href') ? 'href' : 'xlink:href'
    return [node, attr, ref(node.getAttribute(attr), current, imageMime)]
  })
  const sheets = [...doc.querySelectorAll('link[rel~="stylesheet"][href]')].map(node => [node, ref(node.getAttribute('href'), current, cssMime)])
  const styles = [...doc.querySelectorAll(STYLE_SELECTOR)].map(node => {
    const tag = node.localName === 'style'
    return [node, tag, tag ? node.textContent : node.getAttribute('style'), current]
  })
  try {
    for (const [, , css, from] of styles) cssUrls(css ?? '', from, () => null)
    await loadMissing()
    for (const [node, target] of sheets) {
      const asset = target && resources.get(target.path)
      if (!asset?.base64 || asset.base64.length > remainingMarkup) continue
      const css = readStylesheet(asset)
      if (css === null) continue
      remainingMarkup -= css.length
      const replacement = doc.createElement('style')
      if (node.media) replacement.media = node.media
      node.replaceWith(replacement)
      const stripped = themeCssWithoutImports(css)
      styles.push([replacement, true, stripped, target.path])
      cssUrls(stripped, target.path, () => null)
    }
    await loadMissing()
  } catch {
    return fallback()
  }
  signal?.throwIfAborted()

  for (const [node, attr, target] of images) {
    const url = target && embed(resources.get(target.path))
    if (url) node.setAttribute(attr, url)
  }
  for (const [node, isTag, css, from] of styles) {
    const next = cssUrls(css ?? '', from, embed)
    if (isTag) node.textContent = stylesheetText(next)
    else node.setAttribute('style', next)
  }
  const links = []
  for (const [node, target] of anchors) {
    if (!target || !resources.get(target.path) || links.length >= 256) continue
    node.setAttribute(LINK_ATTR, String(links.length))
    node.setAttribute('href', 'about:srcdoc#')
    node.removeAttribute('target')
    links.push({ path: target.path, fragment: target.fragment })
  }
  const markup = doc.documentElement.outerHTML
  if (markup.length > MAX_MARKUP) return fallback()
  const safe = prepareHtmlPreview(markup, { interactive })
  if (!safe || (!links.length && !fragment)) return safe
  const nonce = crypto.randomUUID()
  return { ...applyBridge(safe, { interactive, nonce, fragment }), links }
}

export function canvasLinkFromMessage(event, frame, preview) {
  if (!preview?.hasBridge || !frame || event.origin !== 'null' || event.source !== frame.contentWindow) return null
  const data = event.data
  if (data?.type !== 'momo-canvas-link' || data.nonce !== preview.nonce || !Number.isSafeInteger(data.index)) return null
  return preview.links[data.index] ?? null
}
