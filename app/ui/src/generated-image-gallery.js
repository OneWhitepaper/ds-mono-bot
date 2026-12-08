import { createElement as h, Fragment, useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { ChevronLeftIcon, ChevronRightIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { useLinger } from '../../../ds-bot/src/client/motion.js'
import { ActionCard } from '../../../ds-bot/src/client/ui/card.js'
import { IMAGE_EDIT_TOOL } from '../../../ds-bot/src/shared/generated-image.js'
import { decodeBase64ToBytes } from './image-cache.js'
import { defaultImageFilename, ImageLightbox, imageMetaLabel, ToolImageThumb, useToolImage } from './image-lightbox.js'
import { useImageStrip } from './use-image-strip.js'

const SHEET = Symbol('all images')
const isEditing = (row) => row.toolName === IMAGE_EDIT_TOOL
const isReady = (row) => row.status === 'complete' && Boolean(row.image?.attachmentId)
const imageNumber = (index) => t('Image {number}', { number: index + 1 })

function useImageScope({ sessionId, parent, mode, ancestors, botId, onUseImage, loadAttachment }) {
  const loadImage = useCallback((id, { preview } = {}) => loadAttachment(sessionId, id, { parent, mode, ancestors, preview }),
    [loadAttachment, sessionId, parent, mode, ancestors])
  return { loadImage, workspaceContext: typeof onUseImage === 'function' && !parent ? { sessionId, ...(botId ? { botId } : {}) } : undefined }
}

function useReferenceImage(image, { sessionId, parent, onUseImage }, afterAttach) {
  const request = useRef()
  const [attaching, setAttaching] = useState(false)
  const [failed, setFailed] = useState(false)
  const attachmentId = image?.attachmentId
  const editable = typeof onUseImage === 'function' && !parent && Boolean(attachmentId)
  useLayoutEffect(() => {
    setAttaching(false)
    setFailed(false)
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [editable, sessionId, attachmentId])
  const attach = async () => {
    if (!editable || request.current) return
    const controller = new AbortController()
    request.current = controller
    setAttaching(true)
    setFailed(false)
    try {
      const result = await call('image', { sessionId, attachmentId, preview: false }, controller.signal)
      if (controller.signal.aborted) return
      if (result?.mime !== image.mediaType || typeof result?.data !== 'string' || result.data.length !== Math.ceil(image.bytes / 3) * 4) {
        throw new Error('Unexpected image attachment')
      }
      const bytes = decodeBase64ToBytes(result.data)
      if (bytes?.byteLength !== image.bytes) throw new Error('Unexpected image attachment length')
      const filename = defaultImageFilename(`data:${image.mediaType};base64,`, '', image.name)
      if (onUseImage(sessionId, new File([bytes], filename, { type: image.mediaType })) !== false) afterAttach?.()
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (request.current === controller) {
        request.current = null
        setAttaching(false)
      }
    }
  }
  return { editable, attaching, failed, attach }
}

function GeneratedImageSingle({ row, actionProps }) {
  const { loadImage, workspaceContext } = useImageScope(actionProps)
  const { editable, attaching, failed, attach } = useReferenceImage(row.image, actionProps)
  const editing = isEditing(row)
  if (row.status === 'running') {
    return h(ActionCard, { title: editing ? t('Editing image…') : t('Generating image…'), icon: h(ImageIcon), busy: true, role: 'status' })
  }
  if (row.status === 'failed') {
    const title = editing ? t('Image editing failed') : t('Image generation failed')
    const error = row.message ? t(row.message) : undefined
    return h(ActionCard, { title, icon: h(ImageIcon), error: error === `${title}.` ? undefined : error })
  }
  const title = editing ? t('Edited image') : t('Generated image')
  return h(ActionCard, {
    title,
    icon: h(ImageIcon),
    error: failed ? t('Image unavailable') : undefined,
    buttons: editable ? [{
      label: attaching ? t('Loading image…') : t('Use as reference'),
      title: t('Add the image to your draft, then describe the changes you want.'),
      disabled: attaching,
      onClick: attach,
    }] : null,
  }, h(ToolImageThumb, { attachment: row.image, loadImage, alt: title, workspaceContext }))
}

function GalleryTile({ row, index, loadImage, workspaceContext, onSelect }) {
  const label = imageNumber(index)
  const failed = row.status === 'failed'
  const status = failed
    ? (isEditing(row) ? t('Image editing failed') : t('Image generation failed'))
    : (isEditing(row) ? t('Editing image…') : t('Generating image…'))
  return h('div', {
    className: 'dsb-gallery-tile', 'data-result': row.status,
  }, isReady(row)
    ? h(ToolImageThumb, {
      attachment: row.image, loadImage, alt: label, workspaceContext, showMeta: false,
      onOpen: event => onSelect(row.key, event.currentTarget),
    })
    : h('div', { className: 'dsb-gallery-placeholder', 'data-failed': failed || undefined, title: failed && row.message ? t(row.message) : undefined },
      h(ImageIcon), h('span', null, status)),
  h('span', { className: 'dsb-gallery-tile-label' }, label))
}

function ImageGalleryBatch({ rows, actionProps }) {
  const stripId = useId()
  const [view, setView] = useState(null)
  const opener = useRef()
  const [displayView, leaving] = useLinger(view, 160)
  const { loadImage, workspaceContext } = useImageScope(actionProps)
  const selectedIndex = displayView === SHEET ? -1 : rows.findIndex(row => row.key === displayView && isReady(row))
  const selected = rows[selectedIndex]?.image
  const isSheet = displayView === SHEET || (displayView !== null && selectedIndex < 0)
  const { src, state, loadFull } = useToolImage(selected, loadImage)
  const closeView = () => setView(null)
  const openView = (next, button) => {
    if (view === null) opener.current = button
    setView(next)
  }
  useLayoutEffect(() => {
    if (view !== null || !opener.current) return
    const trigger = opener.current
    opener.current = null
    const doc = trigger.ownerDocument
    doc?.defaultView?.requestAnimationFrame(() => {
      if (!trigger.isConnected || trigger.closest('[inert]')) return
      const active = doc.activeElement
      if (!active || active === doc.body || active.closest('.dsb-image-gallery-view[data-leaving]')) trigger.focus({ preventScroll: true })
    })
  }, [view])
  const { editable, attaching, failed, attach } = useReferenceImage(view ? selected : undefined, actionProps, () => {
    opener.current = null
    closeView()
  })
  const hasStrip = rows.length > 2
  const strip = useImageStrip({ active: hasStrip, itemCount: rows.length, resetKey: actionProps.sessionId })
  const total = rows.length
  const ready = rows.filter(isReady).length
  const trouble = rows.filter(row => row.status === 'failed').length
  const pending = total - ready - trouble
  const count = t('{count} images', { count: total })
  const title = rows.every(isEditing) ? t('Edited images') : rows.some(isEditing) ? t('Image results') : t('Generated images')
  const summary = pending > 0
    ? t('{done} / {total} completed', { done: ready, total })
    : trouble ? t('{done} completed · {failed} unsuccessful', { done: ready, failed: trouble })
      : `${count} · ${t('Completed')}`
  const tiles = () => rows.map((row, index) => h(GalleryTile, {
    key: row.key, row, index, loadImage, workspaceContext, onSelect: openView,
  }))
  const step = delta => {
    for (let i = selectedIndex + delta; i >= 0 && i < rows.length; i += delta) {
      if (isReady(rows[i])) return () => setView(rows[i].key)
    }
    return undefined
  }
  const stripArrow = (label, Icon, move, disabled) => h('button', {
    type: 'button', className: 'bt-icon-btn', 'aria-label': label, title: label,
    'aria-controls': stripId, 'aria-disabled': disabled || undefined,
    onClick: disabled ? undefined : move,
  }, h(Icon))
  return h(Fragment, null,
    h(ActionCard, {
      className: 'dsb-image-gallery',
      title, icon: h(ImageIcon),
      detail: h('span', { className: 'dsb-gallery-summary', 'aria-live': 'polite' }, summary),
      badge: hasStrip ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm dsb-gallery-all', onClick: event => openView(SHEET, event.currentTarget) },
        t('View all {count} images', { count: total })) : null,
    },
    h('div', {
      id: stripId, ref: strip.ref, className: 'dsb-gallery-strip', 'data-scroll': hasStrip || undefined,
      role: 'group', 'aria-label': title, onKeyDown: strip.onKeyDown,
    }, tiles()),
    strip.range ? h('div', { className: 'dsb-gallery-strip-nav', onKeyDown: strip.onKeyDown },
      h('span', null, t('{range} / {total} images', {
        range: strip.range.from === strip.range.to ? strip.range.from : `${strip.range.from}–${strip.range.to}`, total,
      })),
      h('div', { className: 'dsb-gallery-arrows' },
        stripArrow(t('Browse images left'), ChevronLeftIcon, strip.previous, strip.previousDisabled),
        stripArrow(t('Browse images right'), ChevronRightIcon, strip.next, strip.nextDisabled))) : null,
    pending > 0 ? h('progress', { className: 'dsb-gallery-progress', max: total, value: ready + trouble, 'aria-label': summary }) : null),
    h(ImageLightbox, {
      open: view !== null,
      imageKey: selected ? displayView : undefined,
      src, loadFull: selected ? loadFull : undefined,
      alt: selected ? imageNumber(selectedIndex) : undefined,
      caption: imageMetaLabel(selected), downloadName: selected?.name, workspaceContext,
      onClose: closeView,
      gallery: {
        title: isSheet ? t('All {count} images', { count: total }) : imageNumber(selectedIndex),
        leaving, previewUnavailable: state === 'error',
        sheet: isSheet ? h('div', { className: 'dsb-gallery-sheet', role: 'group', 'aria-label': title }, tiles()) : null,
        position: `${selectedIndex + 1} / ${total}`,
        previous: selectedIndex >= 0 ? step(-1) : undefined,
        next: selectedIndex >= 0 ? step(1) : undefined,
        onBack: !isSheet && hasStrip ? () => setView(SHEET) : undefined,
        reference: editable ? h('button', {
          type: 'button', className: 'bt-q-submit dsb-gallery-reference',
          disabled: attaching, onClick: attach,
          title: t('Add the image to your draft, then describe the changes you want.'),
        }, attaching ? t('Loading image…') : t('Use as reference')) : null,
        referenceError: failed ? t('Image unavailable') : undefined,
      },
    }))
}

export function GeneratedImageGallery({ rows, actionProps }) {
  return rows.length > 1
    ? h(ImageGalleryBatch, { rows, actionProps })
    : h(GeneratedImageSingle, { row: rows[0], actionProps })
}
