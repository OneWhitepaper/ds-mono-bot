import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, t } from './i18n.js'
import { agentWorkTarget } from './agent-work-model.js'

export function AgentWorkResult({ work, sessionId }) {
  const [pages, setPages] = useState(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(null)
  const current = useRef(null)
  current.current = { work, sessionId, mounted: true }
  useLayoutEffect(() => {
    current.current.mounted = true
    setPages(null)
    setOpen(false)
    setBusy(false)
    setError('')
    return () => {
      current.current.mounted = false
      pending.current?.abort()
      pending.current = null
    }
  }, [work, sessionId])
  const preview = typeof work.result === 'string' ? work.result : ''
  const length = Number.isSafeInteger(work.resultLength) ? work.resultLength : preview.length
  const truncated = work.resultTruncated === true || work.resultComplete === false || length > preview.length
  const available = work.resultNextOffset !== null && (length > preview.length || Number.isSafeInteger(work.resultNextOffset))
  const load = async (reset = false) => {
    const target = agentWorkTarget(work, sessionId)
    const offset = reset ? 0 : pages?.next
    if (!target || pending.current || !Number.isSafeInteger(offset) || offset < 0) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setError('')
    try {
      const next = await call('agent-work-read', { ...target, offset, limit: 16000 }, controller.signal)
      if (controller.signal.aborted || !current.current.mounted || current.current.work !== work || current.current.sessionId !== sessionId) return
      if (!agentWorkTarget(next, sessionId) || next.id !== work.id || next.targetBotId !== work.targetBotId
        || (!next.result && next.resultLength === 0 && next.resultComplete === false)) throw new Error(t('Agent work is no longer available.'))
      if (next.revision !== work.revision || next.resultOffset !== offset || typeof next.result !== 'string'
        || !Number.isSafeInteger(next.resultLength) || next.resultLength < 0
        || (Number.isSafeInteger(work.resultLength) && next.resultLength !== work.resultLength)
        || (offset === 0 && (work.resultOffset ?? 0) === 0 && !next.result.startsWith(preview))
        || (next.resultComplete === true && next.resultNextOffset === null && offset + next.result.length !== next.resultLength)
        || (next.resultNextOffset !== null && (next.resultNextOffset !== offset + next.result.length || next.resultNextOffset <= offset))) {
        throw new Error(t('This work changed. Refresh before reading the result.'))
      }
      setPages({ text: (reset ? '' : pages.text) + next.result, next: next.resultNextOffset, length: next.resultLength, complete: next.resultComplete === true })
    } catch (failure) {
      if (!controller.signal.aborted && current.current.mounted && current.current.work === work && current.current.sessionId === sessionId) {
        // A failed authorization must also remove previously fetched pages and the cached preview.
        setPages(null)
        setError(hostText(failure?.message ?? 'Request failed'))
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        if (current.current.mounted && current.current.work === work && current.current.sessionId === sessionId) setBusy(false)
      }
    }
  }
  if (!preview && !length) return null
  const toggle = event => {
    const expanded = event.currentTarget.open
    setOpen(expanded)
    if (expanded) void load(true)
    else {
      pending.current?.abort()
      pending.current = null
      setBusy(false)
      setPages(null)
    }
  }
  return h('section', { className: 'bt-agent-work-result', 'aria-label': t('Delegated result'), 'aria-busy': busy },
    truncated && !open ? h('p', { className: 'bt-agent-work-note' }, t('Result preview · {shown} of {total} characters', { shown: preview.length, total: length })) : null,
    !open && !error ? h('div', { className: 'bt-agent-work-content' }, preview) : null,
    work.resultComplete === false ? h('p', { className: 'bt-agent-work-note', role: 'status' }, t('The saved result is incomplete. Only the available text can be read.')) : null,
    truncated && available ? h('details', { className: 'bt-agent-work-result-reader', open, onToggle: toggle },
      h('summary', null, t('Read full result')),
      pages ? h('div', { className: 'bt-agent-work-content' }, pages.text) : null,
      pages ? h('p', { className: 'bt-agent-work-note', role: 'status' }, t(pages.complete && pages.next === null && pages.text.length === pages.length
        ? 'Full result · {total} characters' : 'Read {shown} of {total} characters', { shown: pages.text.length, total: pages.length })) : null,
      pages && pages.next !== null ? h('button', { type: 'button', disabled: busy, onClick: () => { void load() } }, t('Load more result')) : null,
      pages && !pages.complete && pages.next === null ? h('p', { className: 'bt-agent-work-note', role: 'status' }, t('The saved result is incomplete. Only the available text can be read.')) : null,
      busy ? h('p', { className: 'bt-agent-work-note', role: 'status' }, t('Loading…')) : null) : null,
    error ? h('p', { className: 'bt-agent-work-error', role: 'alert' }, error) : null)
}
