import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { QuoteIcon } from '../../../ds-bot/src/client/icons.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { serializeMathCopySelection } from './math-render.js'

const MAX_PASSAGE_CHARS = 8000

function headingsOf(article) {
  const occurrences = new Map()
  return Array.from(article.querySelectorAll('h1,h2,h3,h4,h5,h6'), node => {
    const text = node.textContent.trim().replace(/\s+/gu, ' ')
    const level = Number(node.tagName[1])
    const signature = JSON.stringify([level, text])
    const occurrence = (occurrences.get(signature) ?? 0) + 1
    occurrences.set(signature, occurrence)
    return { node, text, level, key: JSON.stringify([signature, occurrence]) }
  }).filter(heading => heading.text)
}

function passageOf(article) {
  const selection = article.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return ''
  const range = selection.getRangeAt(0)
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return ''
  const text = (serializeMathCopySelection(selection, article) ?? selection.toString()).trim()
  return text.length <= MAX_PASSAGE_CHARS ? text : text.slice(0, MAX_PASSAGE_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

export function useReaderPreview({ source, documentKey, enabled, onQuote }) {
  const viewport = useRef(null)
  const article = useRef(null)
  const position = useRef(null)
  const [headings, setHeadings] = useState([])
  const [hasPassage, setHasPassage] = useState(false)

  useLayoutEffect(() => {
    const node = article.current
    const view = viewport.current
    if (!enabled || !node || !view) return undefined
    const next = headingsOf(node)
    setHeadings(next)
    const saved = position.current?.documentKey === documentKey ? position.current : null
    const heading = saved && next.find(item => item.key === saved.key)
    if (heading) view.scrollTop += heading.node.getBoundingClientRect().top - view.getBoundingClientRect().top - saved.offset
    else view.scrollTop = saved?.top ?? 0

    const remember = () => {
      const { top } = view.getBoundingClientRect()
      let lo = 0
      let hi = next.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (next[mid].node.getBoundingClientRect().top <= top + 1) lo = mid + 1
        else hi = mid
      }
      const last = next[lo - 1]
      position.current = {
        documentKey,
        key: last?.key,
        offset: last ? last.node.getBoundingClientRect().top - top : 0,
        top: view.scrollTop,
      }
    }
    remember()
    view.addEventListener('scroll', remember, { passive: true })
    return () => { view.removeEventListener('scroll', remember) }
  }, [documentKey, enabled, source])

  const canQuote = typeof onQuote === 'function'
  useEffect(() => {
    const node = article.current
    if (!enabled || !canQuote || !node) {
      setHasPassage(false)
      return undefined
    }
    const doc = node.ownerDocument
    const update = () => {
      const selection = doc.getSelection()
      setHasPassage(Boolean(selection && !selection.isCollapsed
        && node.contains(selection.anchorNode) && node.contains(selection.focusNode)))
    }
    update()
    doc.addEventListener('selectionchange', update)
    return () => { doc.removeEventListener('selectionchange', update) }
  }, [enabled, canQuote, documentKey, source])

  const readPassage = () => enabled && canQuote && article.current ? passageOf(article.current) : ''
  const quote = () => {
    const passage = readPassage()
    if (passage && onQuote(passage) === true) {
      article.current?.ownerDocument.getSelection()?.removeAllRanges()
      setHasPassage(false)
    }
  }

  return { viewport, article, headings: enabled ? headings : [], canQuote: enabled && canQuote, hasPassage, quote, readPassage }
}

function AskReaderDialog({ passage, onQuote, onSend, onClose }) {
  const [question, setQuestion] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef(false)
  const field = useRef(null)
  const send = async () => {
    if (pending.current || !question.trim()) return
    pending.current = true
    setSending(true)
    setFailed(false)
    try {
      if (await onSend(passage, question)) {
        onClose()
        return
      }
    } catch { /* Keep the passage and question available for retry. */ }
    pending.current = false
    setSending(false)
    setFailed(true)
  }
  const add = () => {
    if (pending.current) return
    if (onQuote(passage, question)) onClose()
  }
  return h(Dialog, {
    portal: true, focusTrap: true, initialFocusRef: field, label: t('Ask about passage'),
    title: t('Ask about passage'), size: 'sm',
    onClose: sending ? null : onClose,
    footer: [
      h('button', {
        key: 'send', type: 'button', className: 'bt-soft bt-soft-sm', disabled: sending || !question.trim(),
        onClick: () => { void send() },
      }, sending ? t('Sending…') : t('Send')),
      h('button', {
        key: 'add', type: 'button', className: 'bt-primary bt-soft-sm', disabled: sending, onClick: add,
      }, t('Add to draft')),
    ],
  },
  h('div', { className: 'dsb-pv-reader-ask' },
    h('blockquote', null, passage),
    h('textarea', {
      ref: field, className: 'bt-bs-input bt-bs-area', rows: 3, value: question, disabled: sending,
      'aria-label': t('Question'), placeholder: t('Question'),
      onChange: event => { setQuestion(event.target.value); setFailed(false) },
    }),
    failed ? h('div', { className: 'bt-danger', role: 'alert' }, t('Message could not be sent')) : null))
}

export function ReaderToolbar({ headings, canQuote, hasPassage, quote, readPassage, onQuotePassage, onSendPassage }) {
  const { button, menu, isOpen, shownPlace, leaving, open, close } = useAnchoredMenu(240, 'left')
  const [askPassage, setAskPassage] = useState('')
  const canAsk = canQuote && typeof onSendPassage === 'function'
  useEffect(() => { if (!canAsk) setAskPassage('') }, [canAsk])
  return h('div', { className: 'dsb-pv-reader-tools' },
    headings.length > 0 ? h('button', {
      type: 'button', ref: button, className: 'bt-soft bt-soft-sm',
      'aria-haspopup': 'menu', 'aria-expanded': isOpen, onClick: isOpen ? close : open,
    }, t('Contents')) : null,
    headings.length > 0 ? h(PopoverMenu, {
      menuRef: menu, place: shownPlace, leaving, label: t('Contents'),
    }, headings.map(heading => h('button', {
      key: heading.key, type: 'button', role: 'menuitem', className: 'bt-menu-item dsb-pv-reader-heading',
      title: heading.text, style: { '--heading-depth': heading.level - 1 },
      onClick: () => {
        close()
        heading.node.tabIndex = -1
        heading.node.focus({ preventScroll: true })
        heading.node.scrollIntoView({ block: 'start', inline: 'nearest' })
      },
    }, h('span', { className: 'bt-menu-label' }, heading.text)))) : null,
    canQuote ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: !hasPassage,
      onMouseDown: event => event.preventDefault(), onClick: quote,
    }, h(QuoteIcon), t('Quote')) : null,
    canAsk ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: !hasPassage,
      onMouseDown: event => event.preventDefault(),
      onClick: () => setAskPassage(readPassage()),
    }, t('Ask about passage')) : null,
    canAsk && askPassage ? h(AskReaderDialog, {
      passage: askPassage, onQuote: onQuotePassage, onSend: onSendPassage, onClose: () => setAskPassage(''),
    }) : null)
}
