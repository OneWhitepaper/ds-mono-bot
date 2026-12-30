import { createElement as h, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CloseIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { OverlayBoundary } from '../../../ds-bot/src/client/overlay-boundary.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { useModalFocusTrap } from '../../../ds-bot/src/client/focus-trap.js'

const FrameIcon = ({ fullscreen = false }) => h('svg', {
  width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
  strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: fullscreen ? 'M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4' : 'M11 3h6v6m0-6-8 8M7 3H3v14h14v-4' }))

export function isOfficePreview(file) {
  return file?.kind === 'spreadsheet' || file?.kind === 'pdf'
}

export function spreadsheetSelectionText(rows, selection) {
  if (!selection || !Array.isArray(rows)) return ''
  const r1 = Math.min(selection.anchorR ?? selection.r, selection.r)
  const r2 = Math.min(rows.length - 1, Math.max(selection.anchorR ?? selection.r, selection.r))
  const c1 = Math.min(selection.anchorC ?? selection.c, selection.c)
  const c2 = Math.max(selection.anchorC ?? selection.c, selection.c)
  return rows.slice(Math.max(0, r1), r2 + 1).map(row => Array.from({ length: c2 - c1 + 1 }, (_, offset) => {
    const value = String(row?.[c1 + offset]?.v ?? '')
    return /[\t\n\r"]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value
  }).join('\t')).join('\n')
}

export function OfficePreview({ file, children }) {
  const [expanded, setExpanded] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [problem, setProblem] = useState('')
  const root = useRef(null)
  const closeButton = useRef(null)
  const presentation = /^(?:\.pptx?|\.odp)$/iu.test(file?.convertedFrom ?? '')
  const doc = typeof document === 'undefined' ? null : document

  const close = () => {
    if (doc?.fullscreenElement === root.current) {
      void doc.exitFullscreen?.().catch(() => {})
      return
    }
    setExpanded(false)
  }
  useEscape(close, expanded || fullscreen, { priority: ESCAPE_PRIORITY.LIGHTBOX })
  useModalFocusTrap(root, expanded, { initialFocusRef: closeButton })
  useEffect(() => {
    setExpanded(false)
    setProblem('')
  }, [file?.path])
  useEffect(() => {
    if (!doc?.addEventListener) return undefined
    const changed = () => setFullscreen(doc.fullscreenElement === root.current)
    doc.addEventListener('fullscreenchange', changed)
    return () => {
      doc.removeEventListener('fullscreenchange', changed)
      if (doc.fullscreenElement === root.current) void doc.exitFullscreen?.().catch(() => {})
    }
  }, [doc])

  const toggleFullscreen = async () => {
    setProblem('')
    try {
      if (doc?.fullscreenElement === root.current) await doc.exitFullscreen()
      else if (typeof root.current?.requestFullscreen === 'function') await root.current.requestFullscreen()
      else { setExpanded(true); setProblem(t('Fullscreen is unavailable. The expanded preview remains available.')) }
    } catch { setProblem(t('Fullscreen is unavailable. The expanded preview remains available.')); setExpanded(true) }
  }
  const content = h('section', {
    ref: root,
    className: 'dsb-office-preview',
    'data-expanded': expanded || undefined,
    role: expanded ? 'dialog' : undefined,
    'aria-modal': expanded || undefined,
    'aria-label': expanded ? file.name || t('Document preview') : undefined,
    tabIndex: expanded ? -1 : undefined,
  },
  h('div', { className: 'dsb-office-preview-bar' },
    h('span', { className: 'dsb-office-preview-label', title: expanded ? file.path : undefined }, expanded ? file.name : t('Document preview')),
    h('div', { className: 'dsb-office-preview-actions' },
      h('button', {
        type: 'button', className: 'bt-icon-btn', onClick: () => setExpanded(value => !value),
        title: expanded ? t('Return to panel') : t('Expand preview'),
        'aria-label': expanded ? t('Return to panel') : t('Expand preview'),
        disabled: fullscreen,
      }, h(FrameIcon)),
      h('button', {
        type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void toggleFullscreen() },
        title: fullscreen ? t('Exit fullscreen') : presentation ? t('Present') : t('Fullscreen'),
        'aria-label': fullscreen ? t('Exit fullscreen') : presentation ? t('Present') : t('Fullscreen'),
      }, h(FrameIcon, { fullscreen: true }), fullscreen ? t('Exit fullscreen') : presentation ? t('Present') : t('Fullscreen')),
      expanded ? h('button', { ref: closeButton, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), title: t('Close'), onClick: close }, h(CloseIcon)) : null)),
  file.convertedFrom ? h('div', { className: 'dsb-office-preview-note', role: 'note' }, t('PDF compatibility preview. Use the PDF viewer to select and copy text.')) : null,
  problem ? h('div', { className: 'dsb-office-preview-note', role: 'status' }, problem) : null,
  h('div', { className: 'dsb-office-preview-content' }, children))

  if (!expanded) return content
  const layer = h(OverlayBoundary, { name: 'office-preview', reset: file.path, onDismiss: () => setExpanded(false) },
    h('div', { className: 'dsb-office-preview-layer', onMouseDown: event => { if (event.target === event.currentTarget) close() } }, content))
  return doc?.body ? createPortal(layer, doc.body) : layer
}
