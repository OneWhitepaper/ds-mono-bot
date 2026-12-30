// Shared accessible image lightbox, right-click image context menu, copy/save helpers,
// and tool-card image thumbnail loader.
// Reuses `useEscape` from ds-bot's overlay stack so Esc closes only the topmost overlay
// without triggering approval or composer shortcuts underneath.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, DownloadIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ESCAPE_PRIORITY, useCloseLayer, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { LAYER } from '../../../ds-bot/src/client/ui/layers.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { decodeBase64ToBytes, fileSizeText, previewImageCache, revokeBlobUrl, thumbnailSize, imageSizeCache, isInlineImageUrl, reservedImageStyle } from './image-cache.js'

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
}

const IMAGE_NAME_RE = /^[^/\\:*?"<>|]+\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i

export function defaultImageFilename(src, alt, explicitName) {
  const direct = typeof explicitName === 'string' ? explicitName.trim() : ''
  if (direct !== '') return direct.split(/[\\/]/).filter(Boolean).at(-1) || 'image.png'
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (IMAGE_NAME_RE.test(cleanAlt)) return cleanAlt
  if (typeof src === 'string' && src !== '' && !src.startsWith('data:') && !src.startsWith('blob:')) {
    const bare = src.split(/[?#]/, 1)[0]
    let decoded = bare
    try { decoded = decodeURIComponent(bare) } catch { /* keep raw */ }
    const seg = decoded.split(/[\\/]/).filter(Boolean).at(-1)
    if (seg && IMAGE_NAME_RE.test(seg)) return seg
  }
  const dataMatch = typeof src === 'string' ? /^data:(image\/[a-z\d.+-]+);/i.exec(src) : null
  const ext = dataMatch ? (MIME_TO_EXT[dataMatch[1].toLowerCase()] ?? 'png') : 'png'
  return `image.${ext}`
}

function parseDataImageUrl(src) {
  if (typeof src !== 'string' || !src.startsWith('data:')) return null
  const comma = src.indexOf(',')
  if (comma === -1) return null
  const meta = src.slice(5, comma)
  const payload = src.slice(comma + 1)
  const parts = meta.split(';')
  const mime = (parts[0] || 'image/png').toLowerCase()
  const isBase64 = parts.some(p => p.toLowerCase() === 'base64')
  if (isBase64) return { mime, base64: payload }
  try {
    const decoded = decodeURIComponent(payload)
    const bytes = new TextEncoder().encode(decoded)
    return { mime, base64: bytesToBase64(bytes) }
  } catch {
    return null
  }
}

function bytesToBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) return ''
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64')
}

async function resolveImageData(src) {
  if (typeof src !== 'string' || src === '') return null
  const data = parseDataImageUrl(src)
  if (data) {
    const bytes = decodeBase64ToBytes(data.base64)
    const blob = bytes ? new Blob([bytes], { type: data.mime }) : null
    return { mime: data.mime, base64: data.base64, blob }
  }
  if (typeof fetch !== 'function') return null
  try {
    const res = await fetch(src)
    if (!res.ok) return null
    const blob = await res.blob()
    const mime = blob.type || 'image/png'
    const buf = await blob.arrayBuffer()
    const base64 = bytesToBase64(new Uint8Array(buf))
    return { mime, base64, blob }
  } catch {
    return null
  }
}

export async function convertBlobToPng(blob) {
  if (!blob) return null
  if (blob.type === 'image/png') return blob
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return blob
  const canvas = document.createElement('canvas')
  if (typeof canvas?.getContext !== 'function') return blob
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      try {
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')
        if (!ctx) return blob
        ctx.drawImage(bitmap, 0, 0)
      } finally {
        bitmap.close?.()
      }
      const converted = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      return converted ?? blob
    } catch { /* fall through to Image element */ }
  }
  if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(blob)
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = reject
        el.src = objectUrl
      })
      canvas.width = img.naturalWidth || img.width || 1
      canvas.height = img.naturalHeight || img.height || 1
      const ctx = canvas.getContext('2d')
      if (!ctx) return blob
      ctx.drawImage(img, 0, 0)
      const converted = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      return converted ?? blob
    } catch {
      return blob
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }
  return blob
}

/**
 * Copies an image (`data:`, `blob:`, or URL) to the clipboard.
 * Uses the Electron native bridge (`window.dsBotApp.copyImage`) when available, falling back
 * to `navigator.clipboard.write` with JPEG/WebP-to-PNG offscreen `<canvas>` conversion.
 */
export async function copyImageSource(src) {
  const resolved = await resolveImageData(src)
  if (!resolved) return false
  const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
  if (typeof bridge?.copyImage === 'function' && resolved.base64) {
    try {
      const res = await bridge.copyImage(resolved.base64, resolved.mime)
      if (res?.ok === true) return true
    } catch { /* fall through to browser clipboard */ }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem === 'function' && resolved.blob) {
    try {
      const pngBlob = resolved.blob.type === 'image/png' ? resolved.blob : await convertBlobToPng(resolved.blob)
      const type = pngBlob?.type || 'image/png'
      await navigator.clipboard.write([new ClipboardItem({ [type]: pngBlob })])
      return true
    } catch {
      return false
    }
  }
  return false
}

/**
 * Saves an image (`data:`, `blob:`, or URL) with `filename`.
 * Uses Electron's native Save dialog (`window.dsBotApp.saveImage`) when available,
 * falling back to an anchor `download` trigger in the browser.
 */
export async function saveImageSource(src, filename, workspaceContext) {
  if (typeof src !== 'string' || src === '') return false
  const name = defaultImageFilename(src, '', filename)
  const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
  if (typeof bridge?.saveImage === 'function') {
    const resolved = await resolveImageData(src)
    if (resolved?.base64) {
      try {
        const args = [resolved.base64, name, ...(workspaceContext ? [workspaceContext] : [])]
        const saved = await bridge.saveImage(...args)
        return saved?.ok !== false
      } catch { /* fall through to browser download */ }
    }
  }
  if (typeof document !== 'undefined' && document.body) {
    const link = document.createElement('a')
    link.href = src
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    return true
  }
  return false
}

/**
 * Portaled right-click context menu for chat images offering Copy Image and Save As.
 */
export function ImageContextMenu({
  menu, src, loadFull, filename, workspaceContext, onClose, portal = true, escapePriority = ESCAPE_PRIORITY.MENU,
}) {
  const open = Boolean(menu && src)
  const menuRef = useRef(null)
  const [pos, setPos] = useState(() => ({ left: menu?.x ?? 16, top: menu?.y ?? 16 }))

  useEscape(() => onClose?.(), open, { priority: escapePriority })

  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (!menuRef.current?.contains(event.target)) onClose?.()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onClose, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onClose, true)
    }
  }, [open, onClose])

  useLayoutEffect(() => {
    if (!open) return
    const pad = 8
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1280) : 1280
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800
    const rect = menuRef.current?.getBoundingClientRect?.()
    const w = rect?.width || 168
    const ht = rect?.height || 76
    const left = Math.max(pad, Math.min(vw - w - pad, Math.round(menu.x)))
    const top = Math.max(pad, Math.min(vh - ht - pad, Math.round(menu.y)))
    setPos({ left, top })
  }, [open, menu?.x, menu?.y])

  const resolveLatestSrc = useCallback(async () => {
    if (typeof loadFull === 'function') {
      try {
        const full = await Promise.resolve(loadFull())
        if (typeof full === 'string' && full !== '') {
          return { url: full, owned: full.startsWith('blob:') && full !== src }
        }
      } catch { /* fall back to preview src */ }
    }
    return { url: src, owned: false }
  }, [loadFull, src])

  if (!open) return null

  const runCopy = async () => {
    onClose?.()
    const { url, owned } = await resolveLatestSrc()
    try { await copyImageSource(url) } finally { if (owned) revokeBlobUrl(url) }
  }

  const runSave = async () => {
    onClose?.()
    const { url, owned } = await resolveLatestSrc()
    try { await saveImageSource(url, filename, workspaceContext) } finally { if (owned) revokeBlobUrl(url) }
  }

  const node = h('div', {
    ref: menuRef,
    className: 'bt-menu dsb-img-menu',
    role: 'menu',
    'aria-label': t('Image actions'),
    style: { position: 'fixed', left: `${pos.left}px`, top: `${pos.top}px`, zIndex: LAYER.LIGHTBOX + 20 },
    onClick: event => event.stopPropagation(),
  },
  h('button', {
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-img-action': 'copy',
    onClick: () => { void runCopy() },
  }, h(CopyIcon), h('span', null, t('Copy image'))),
  h('button', {
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-img-action': 'save',
    onClick: () => { void runSave() },
  }, h(DownloadIcon), h('span', null, t('Save image as…'))))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return portal && target ? createPortal(node, target) : node
}

/**
 * Full-screen image viewer portaled to `document.body`, dismissed via Esc, backdrop click, or close button.
 * Supports Copy Image (native Electron or canvas PNG fallback), Save As for every image, and right-click menu.
 * Any full-size `blob:` URL returned by `loadFull` is owned by the lightbox and revoked on close or unmount.
 */
export function ImageLightbox({ open, src, loadFull, alt, caption, downloadName, workspaceContext, onClose, imageKey, gallery }) {
  const [fullImage, setFullImage] = useState(null)
  const [copyState, setCopyState] = useState('idle')
  const [ctxMenu, setCtxMenu] = useState(null)
  const ownedFullUrlRef = useRef(null)
  const copyTimerRef = useRef(0)
  const closeBtn = useRef(null)
  const returnFocus = useRef(null)
  const galleryMode = Boolean(gallery)

  const releaseOwnedFullUrl = useCallback(() => {
    const owned = ownedFullUrlRef.current
    if (owned !== null) {
      ownedFullUrlRef.current = null
      revokeBlobUrl(owned)
    }
  }, [])

  useEscape(() => onClose?.(), open && !galleryMode && !ctxMenu, { priority: ESCAPE_PRIORITY.LIGHTBOX })
  useCloseLayer(() => onClose?.(), open && !galleryMode, { priority: ESCAPE_PRIORITY.LIGHTBOX })

  useEffect(() => {
    if (open && !galleryMode) {
      returnFocus.current = typeof document !== 'undefined' ? document.activeElement : null
      closeBtn.current?.focus?.()
    }
    if (open) return undefined
    const prev = returnFocus.current
    returnFocus.current = null
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (prev && prev.isConnected !== false && typeof prev.focus === 'function'
      && (!active || active === document.body || active === document.documentElement)) {
      prev.focus({ preventScroll: true })
    }
    return undefined
  }, [open, galleryMode])

  const loadFullRef = useRef(loadFull)
  loadFullRef.current = loadFull
  const srcRef = useRef(src)
  srcRef.current = src
  const viewRef = useRef(null)

  useEffect(() => {
    releaseOwnedFullUrl()
    setFullImage(null)
    setCopyState('idle')
    setCtxMenu(null)
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = 0
    }
    if (!open) return undefined
    const view = {}
    viewRef.current = view
    const load = loadFullRef.current
    if (typeof load === 'function') {
      let pending
      try { pending = Promise.resolve(load()) } catch (error) { pending = Promise.reject(error) }
      void pending.then((next) => {
        if (viewRef.current !== view) {
          if (next !== srcRef.current) revokeBlobUrl(next)
          return
        }
        if (typeof next === 'string' && next !== '') {
          ownedFullUrlRef.current = next.startsWith('blob:') && next !== srcRef.current ? next : null
          setFullImage({ key: imageKey, src: next })
        } else setFullImage({ key: imageKey, src: null })
      }).catch(() => { if (viewRef.current === view) setFullImage({ key: imageKey, src: null }) })
    }
    return () => {
      viewRef.current = null
      releaseOwnedFullUrl()
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [open, imageKey, releaseOwnedFullUrl])

  if (!open && !gallery?.leaving) return null
  const fullSrc = fullImage?.key === imageKey ? fullImage?.src : null
  const shown = fullSrc || src
  if (!shown && !galleryMode) return null

  const label = alt || t('Image')
  const saveName = defaultImageFilename(shown, alt, downloadName)
  const copyLabel = copyState === 'copied'
    ? t('Copied')
    : copyState === 'error'
      ? t('Copy failed')
      : t('Copy image')

  const handleCopy = async (source = shown) => {
    const view = viewRef.current
    const ok = await copyImageSource(source)
    if (view !== viewRef.current) return
    setCopyState(ok ? 'copied' : 'error')
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = 0; setCopyState('idle') }, ok ? 1200 : 1800)
  }

  const handleSave = (event) => {
    if (typeof window !== 'undefined' && typeof window.dsBotApp?.saveImage === 'function') {
      event.preventDefault()
      void saveImageSource(shown, saveName, workspaceContext)
    }
  }

  const picture = shown ? h('img', {
    className: 'dsb-lightbox-img',
    src: shown,
    alt: label,
    onContextMenu: (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (!galleryMode || fullSrc) setCtxMenu({ x: event.clientX, y: event.clientY })
    },
  }) : null
  const actionsMenu = h(ImageContextMenu, {
    menu: !galleryMode || fullSrc ? ctxMenu : null,
    src: shown,
    filename: saveName,
    workspaceContext,
    portal: !galleryMode,
    escapePriority: galleryMode ? ESCAPE_PRIORITY.LIGHTBOX + 1 : undefined,
    onClose: () => setCtxMenu(null),
  })

  if (galleryMode) {
    const { title, sheet, position, previous, next, onBack, reference, referenceError, leaving } = gallery
    const galleryButton = (name, icon, action, key) => h('button', {
      key, type: 'button', className: 'bt-icon-btn', 'aria-label': name, title: name,
      'aria-disabled': !action || undefined, onClick: action || undefined,
    }, icon)
    return h(Dialog, {
      open, leaving, portal: true, focusTrap: true, size: 'lg', label: title,
      className: 'dsb-image-gallery-view', onClose, initialFocusRef: closeBtn,
      escapePriority: ESCAPE_PRIORITY.LIGHTBOX,
      onKeyDownCapture: (event) => {
        if (ctxMenu || sheet || !['ArrowLeft', 'ArrowRight'].includes(event.key)
          || event.altKey || event.metaKey || event.ctrlKey) return
        event.preventDefault()
        event.stopPropagation()
        ;(event.key === 'ArrowLeft' ? previous : next)?.()
      },
      header: h('div', { className: 'bt-ui-dialog-head' },
        h('div', { className: 'dsb-gallery-heading' },
          onBack ? galleryButton(t('Back to all images'), h(ChevronLeftIcon), onBack, 'back') : null,
          h('h2', { className: 'bt-ui-dialog-title' }, title)),
        h('button', { ref: closeBtn, type: 'button', className: 'bt-icon-btn bt-ui-dialog-close',
          'aria-label': t('Close'), onClick: onClose }, h(CloseIcon))),
      footer: sheet ? null : h(Fragment, null,
        h('div', { className: 'dsb-gallery-page' },
          galleryButton(t('Previous image'), h(ChevronLeftIcon), previous, 'previous'),
          h('span', { 'aria-live': 'polite' }, position),
          galleryButton(t('Next image'), h(ChevronRightIcon), next, 'next')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !fullSrc, onClick: () => { void handleCopy(fullSrc) } }, copyLabel),
        fullSrc
          ? h('a', { className: 'bt-soft bt-soft-sm', href: fullSrc, download: saveName, onClick: handleSave }, t('Save'))
          : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: true }, t('Save')),
        reference),
    }, sheet || h(Fragment, null,
      h('figure', { className: 'dsb-gallery-figure' },
        picture || h('span', { role: 'status' },
          gallery.previewUnavailable && fullImage?.key === imageKey ? t('Image unavailable') : t('Loading image…')),
        caption ? h('figcaption', null, caption) : null),
      referenceError ? h('div', { className: 'bt-card-error dsb-gallery-reference-error', role: 'alert' }, referenceError) : null,
      actionsMenu))
  }

  const node = h('div', {
    className: 'dsb-lightbox',
    role: 'dialog',
    'aria-modal': true,
    'aria-label': label,
    onClick: (event) => { if (event.target === event.currentTarget) onClose?.() },
  },
  h('button', {
    ref: closeBtn,
    type: 'button',
    className: 'dsb-lightbox-close',
    'aria-label': t('Close'),
    title: t('Close'),
    onClick: () => onClose?.(),
  }, h(CloseIcon)),
  h('a', {
    className: 'dsb-lightbox-save',
    href: shown,
    download: saveName,
    onClick: handleSave,
  }, h(DownloadIcon), h('span', null, t('Save'))),
  h('button', {
    type: 'button',
    className: 'dsb-lightbox-copy',
    'data-copy-state': copyState,
    'aria-label': copyLabel,
    title: copyLabel,
    onClick: () => { void handleCopy() },
  }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), h('span', null, copyLabel)),
  h('figure', { className: 'dsb-lightbox-fig' },
    picture,
    caption ? h('figcaption', { className: 'dsb-lightbox-cap' }, caption) : null),
  actionsMenu)

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

export function imageMetaLabel(attachment) {
  if (!attachment || typeof attachment !== 'object') return ''
  const orig = attachment.originalDimensions
  const w = orig?.width ?? attachment.width
  const hgt = orig?.height ?? attachment.height
  const dims = Number.isFinite(w) && Number.isFinite(hgt) && w > 0 && hgt > 0 ? `${w}×${hgt}` : ''
  const size = Number.isFinite(attachment.bytes) && attachment.bytes > 0 ? fileSizeText(attachment.bytes) : ''
  return [dims, size].filter(Boolean).join(' · ')
}

export function useToolImage(attachment, loadImage, fallbackLoader) {
  const attachmentId = attachment?.attachmentId
  const direct = typeof attachment?.previewUrl === 'string' && attachment.previewUrl !== '' ? attachment.previewUrl : null
  const [preview, setPreview] = useState(null)

  useEffect(() => {
    if (direct) {
      setPreview(null)
      return undefined
    }
    if (!attachmentId) {
      setPreview(null)
      return undefined
    }
    let alive = true
    let releasePreview = () => {}
    setPreview(null)
    const run = async () => {
      let resolved = null
      if (typeof loadImage === 'function') {
        try {
          const value = await loadImage(attachmentId, { preview: true })
          if (typeof value === 'string' && value !== '') resolved = value
        } catch { /* fall through to optional fallback loader */ }
      }
      if (!resolved && typeof fallbackLoader === 'function') {
        try {
          const value = await fallbackLoader(attachmentId)
          if (typeof value === 'string' && value !== '') resolved = value
        } catch { /* unavailable */ }
      }
      if (!alive) return
      if (resolved) releasePreview = previewImageCache.acquireUrl(resolved)
      setPreview({ attachmentId, src: resolved })
    }
    void run()
    return () => { alive = false; releasePreview() }
  }, [direct, attachmentId, loadImage, fallbackLoader])

  const loadFull = useCallback(() => {
    if (!attachmentId || typeof loadImage !== 'function') return Promise.resolve(null)
    return loadImage(attachmentId, { preview: false })
  }, [attachmentId, loadImage])

  const loaded = preview !== null && preview.attachmentId === attachmentId
  const src = direct || (loaded ? preview.src : null)
  const state = src ? 'ready' : !attachmentId ? 'empty' : loaded ? 'error' : 'loading'
  return { src, state, loadFull }
}

/**
 * Loads and displays a tool-result image attachment as a clickable thumbnail that opens `ImageLightbox`.
 */
export function ToolImageThumb({
  attachment,
  loadImage,
  fallbackLoader,
  alt,
  label,
  compact = false,
  showMeta = true,
  workspaceContext,
  sessionId = workspaceContext?.sessionId,
  onOpen,
}) {
  const { src, state, loadFull } = useToolImage(attachment, loadImage, fallbackLoader)
  const attachmentId = attachment?.attachmentId
  const [decodedSrc, setDecodedSrc] = useState(null)
  const [failedSrc, setFailedSrc] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const imgRef = useRef(null)
  const dimKey = attachmentId ? `tool-img:${sessionId || ''}:${attachmentId}` : null

  useEffect(() => {
    const img = imgRef.current
    if (!src || !img) return
    if (img.complete && img.naturalWidth > 0) {
      if (dimKey) imageSizeCache.set(dimKey, img.naturalWidth, img.naturalHeight)
      setDecodedSrc(src)
    }
  }, [src, dimKey])

  const meta = imageMetaLabel(attachment)
  const caption = [label || attachment?.name || alt, meta].filter(Boolean).join(' · ')
  const title = alt || label || attachment?.name || t('Image')
  const downloadName = defaultImageFilename(src, title, attachment?.name)
  const width = attachment?.width
  const height = attachment?.height
  const size = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : undefined

  if (state === 'loading') {
    const placeholder = compact ? undefined : thumbnailSize(size ?? { width: 176, height: 112 }, 360, 220)
    return h('div', {
      className: compact ? 'dsb-timg-placeholder is-compact' : 'dsb-timg-placeholder',
      role: 'status',
      'aria-label': t('Loading image…'),
      'data-bt-img-pending': '',
      style: placeholder ? { width: placeholder.width, minHeight: placeholder.height, maxWidth: '100%' } : undefined,
    },
    h('span', { className: 'dsb-timg-ph-ico', 'aria-hidden': true }, h(ImageIcon)),
    h('span', { className: 'dsb-timg-ph-text' }, t('Loading image…')))
  }

  if (!src) {
    return h('div', { className: compact ? 'dsb-timg-placeholder is-compact' : 'dsb-timg-placeholder' },
      h('span', { className: 'dsb-timg-ph-ico', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'dsb-timg-ph-text' }, label || t('Image unavailable')),
      showMeta && meta ? h('span', { className: 'dsb-timg-ph-meta' }, meta) : null)
  }

  const savedDims = !compact && dimKey ? imageSizeCache.peek(dimKey) ?? size : size
  const imgPending = !compact && !savedDims && decodedSrc !== src && failedSrc !== src
  return h(Fragment, null,
    h('div', {
      className: compact ? 'dsb-timg-wrap is-compact' : 'dsb-timg-wrap',
      'data-bt-img-pending': imgPending ? '' : undefined,
    },
      h('button', {
        type: 'button',
        className: 'dsb-timg-btn',
        title: t('Click to enlarge'),
        'aria-label': `${title} · ${t('Click to enlarge')}`,
        onClick: onOpen ?? (() => setZoomed(true)),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          setCtxMenu({ x: event.clientX, y: event.clientY })
        },
      },
      h('img', {
        ref: imgRef,
        draggable: false,
        className: 'dsb-timg',
        src,
        alt: title,
        loading: isInlineImageUrl(src) ? undefined : 'lazy',
        width: savedDims?.width,
        height: savedDims?.height,
        style: reservedImageStyle(savedDims, '220px', '360px'),
        onLoad: (event) => {
          if (dimKey) imageSizeCache.set(dimKey, event?.currentTarget?.naturalWidth, event?.currentTarget?.naturalHeight)
          setDecodedSrc(src)
        },
        onError: () => {
          if (dimKey) imageSizeCache.delete(dimKey)
          setFailedSrc(src)
        },
      }),
      label ? h('span', { className: 'dsb-timg-label' }, label) : null),
      showMeta && meta && !compact ? h('div', { className: 'dsb-timg-meta' }, meta) : null),
    h(ImageContextMenu, {
      menu: ctxMenu,
      src,
      loadFull,
      filename: downloadName,
      workspaceContext,
      onClose: () => setCtxMenu(null),
    }),
    !onOpen ? h(ImageLightbox, {
      open: zoomed,
      src,
      loadFull,
      alt: title,
      caption,
      downloadName,
      workspaceContext,
      onClose: () => setZoomed(false),
    }) : null)
}
