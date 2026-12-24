import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { SelectMenu, StatusAlert } from './ui/controls.js'
import { browserReferenceUrl, elementReference, PREVIEW_APPEARANCES, PREVIEW_ZOOM } from '../shared/browser-preview.js'

export const PREVIEW_VIEWPORT_OPTIONS = [['fit', 'Fit'], ['desktop', 'Desktop'], ['tablet', 'Tablet'], ['phone', 'Phone']]
const APPEARANCE_LABELS = ['Auto', 'Light', 'Dark']
const control = (value, label, onChange, options) => h(SelectMenu, { value, label: t(label), onChange, options, variant: 'compact' })
const button = (label, onClick, props) => h('button', { type: 'button', className: 'bt-browser-preview-button', onClick, ...props }, t(label))

export function BrowserPreviewTools({ actions, ownerId, tabId, page, viewport, onViewport, canPick, draft }) {
  const [selection, setSelection] = useState(null)
  const [picking, setPicking] = useState(false)
  const [reviewErrors, setReviewErrors] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const pickButton = useRef(null)
  const preview = (operation, value) => actions.browserPreview(ownerId, tabId, operation, value)
  const cancel = () => {
    generation.current += 1
    setPicking(false)
    void preview('cancel-pick').catch(() => {})
  }
  useEffect(() => () => {
    generation.current += 1
    void preview('cancel-pick').catch(() => {})
  }, [ownerId, tabId])
  useEffect(() => {
    if (!canPick && picking) cancel()
  }, [canPick, picking])
  useEscape(cancel, picking, { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  const run = async (operation, value) => {
    setError('')
    try {
      if (await preview(operation, value) === false) setError(t('Could not change this preview.'))
    } catch { setError(t('Could not change this preview.')) }
  }
  const startPick = async () => {
    if (picking) { cancel(); return }
    setSelection(null)
    setReviewErrors(false)
    setNote('')
    setError('')
    const current = ++generation.current
    setPicking(true)
    try {
      const result = await preview('pick')
      if (current !== generation.current) return
      if (result === false) setError(t('Could not select an element.'))
      else if (result) setSelection(result)
    } catch {
      if (current === generation.current) setError(t('Could not select an element.'))
    } finally {
      if (current === generation.current) {
        setPicking(false)
        pickButton.current?.focus({ preventScroll: true })
      }
    }
  }
  const report = async (send, details, defaultNote = '') => {
    if (!details || busy) return
    setBusy(true)
    setError('')
    const url = selection?.url ?? browserReferenceUrl(page.url)
    const annotation = [url, note.trim() || defaultNote].filter(Boolean).join('\n')
    try {
      let ok
      if (draft) {
        ok = await (send ? draft.sendQuote : draft.addQuote)?.(draft.sessionId, details, annotation)
      } else {
        await navigator.clipboard.writeText([annotation, details].filter(Boolean).join('\n\n'))
        ok = true
      }
      if (ok) { setSelection(null); setReviewErrors(false); setNote('') }
      else setError(t('Could not add the browser reference.'))
    } catch {
      setError(t('Could not add the browser reference.'))
    } finally { setBusy(false) }
  }
  const errors = page.previewErrors ?? []
  const errorsText = errors.map(item => [item.message, item.source ? `(${item.source}${item.line ? `:${item.line}` : ''})` : ''].filter(Boolean).join(' ')).join('\n')
  const availableErrors = reviewErrors && errors.length > 0
  const details = selection ? elementReference(selection) : errorsText
  return h('div', { className: 'bt-browser-preview' },
    h('div', { className: 'bt-browser-preview-row' },
      control(viewport, 'Viewport', onViewport, PREVIEW_VIEWPORT_OPTIONS.map(([value, label]) => ({ value, label: t(label) }))),
      control(page.previewAppearance ?? 'system', 'Appearance', value => void run('appearance', value), PREVIEW_APPEARANCES.map((value, index) => ({ value, label: t(APPEARANCE_LABELS[index]) }))),
      control(page.previewZoom ?? 100, 'Zoom', value => void run('zoom', value), PREVIEW_ZOOM.map(value => ({ value, label: `${value}%` }))),
      button(picking ? 'Cancel picking' : 'Pick element', () => void startPick(), {
        ref: pickButton, disabled: !canPick && !picking, 'aria-pressed': picking,
      }),
      errors.length ? h('button', {
        type: 'button', className: 'bt-browser-preview-button', 'aria-expanded': availableErrors,
        onClick: () => { setSelection(null); setReviewErrors(!reviewErrors); setNote(''); setError('') },
      }, t('Console errors ({count})', { count: errors.length })) : null),
    availableErrors || selection ? h('div', { className: 'bt-browser-preview-report' },
      h('pre', null, details),
      h('textarea', {
        value: note, maxLength: 1000, rows: 2, placeholder: t('Instructions (optional)'),
        'aria-label': t('Instructions (optional)'), onChange: event => setNote(event.target.value),
      }),
      h('div', { className: 'bt-browser-preview-row' },
        button(draft ? 'Add to chat' : 'Copy', () => void report(false, details), { disabled: busy }),
        draft?.sendQuote ? button('Send to chat', () => void report(true, details, availableErrors ? t('Help me investigate these preview errors.') : ''), { disabled: busy }) : null,
        button('Dismiss', () => { setSelection(null); setReviewErrors(false); setNote(''); setError('') }, { disabled: busy }))) : null,
    h(StatusAlert, { error }))
}

export const BROWSER_PREVIEW_CSS = `
.bt-browser-preview{display:grid;gap:6px;flex:none;padding:7px 10px;border-bottom:.5px solid var(--bt-line);font-size:12px;background:var(--bt-main)}
.bt-browser-preview-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.bt-browser-preview-button{min-height:28px;border:1px solid var(--bt-line);padding:3px 8px;border-radius:8px;font:inherit;color:var(--bt-ink);background:var(--bt-main);cursor:pointer}
.bt-browser-preview-button[aria-pressed=true],.bt-browser-preview-button:hover:not(:disabled){background:var(--bt-hover)}
.bt-browser-preview-button:disabled{opacity:.45;cursor:default}
.bt-browser-preview-button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-browser-preview-report{display:grid;gap:6px;min-width:0}
.bt-browser-preview-report pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:7em;overflow:auto;margin:0;font:inherit;font-family:monospace;color:var(--bt-ink-2);user-select:text}
.bt-browser-preview-report textarea{resize:vertical;min-height:34px;max-height:120px;box-sizing:border-box;width:100%;background:var(--bt-main);color:var(--bt-ink);border:1px solid var(--bt-line);border-radius:8px;padding:6px 8px;font:inherit}
.bt-browser-scheme[data-local]{color:var(--bt-green,var(--bt-accent))}
.bt-browser-frame[data-preview-matte]{background:var(--bt-hover)}
`
