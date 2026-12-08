import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { addPage, applyFrame, emptyLog, pageBefore } from '../../../ds-bot/src/client/session-log.js'
import { clockLabel } from '../../../ds-bot/src/client/text.js'
import { NativeSelect } from '../../../ds-bot/src/client/ui/controls.js'
import { openSessionFollow } from './api.js'
import { ClassicRecordedModelInput } from './classic-session-ui.js'
import { ClassicTrajectory } from './classic-trajectory.js'
import { buildTrajectoryRows } from './classic-trajectory-model.js'
import { ContextRow } from './context-row.js'
import { buildSessionTrace, traceFocusSeq } from './session-trace-model.js'

export const TRACE_CSS = `
.dsb-trace{display:flex;flex-direction:column;gap:14px;overflow:auto;min-height:0;height:100%;padding:16px;box-sizing:border-box;color:var(--bt-ink);font-size:13px;line-height:1.5}
.dsb-trace-head{display:flex;flex-direction:column;gap:8px}
.dsb-trace-head p{margin:0;color:var(--bt-ink-2);font-size:12px}
.dsb-trace-head code{overflow-wrap:anywhere;color:var(--bt-ink-3);font-size:11px}
.dsb-trace-filters{display:flex;flex-wrap:wrap;gap:8px}
.dsb-trace-filters .bt-input{flex:1;min-width:120px;font:inherit}
.dsb-trace-list{display:flex;flex-direction:column;gap:8px}
.dsb-trace-event{border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);padding:10px 12px;min-width:0}
.dsb-trace-event[data-selected]{border-color:var(--bt-accent);box-shadow:0 0 0 1px var(--bt-accent)}
.dsb-trace-event>summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px;cursor:pointer;list-style:none;color:var(--bt-ink-2)}
.dsb-trace-event>summary strong{font-size:12px;font-weight:600;color:var(--bt-ink);overflow-wrap:anywhere}
.dsb-trace-event>summary code{font-size:11px;color:var(--bt-ink-3)}
.dsb-trace-event[data-category=errors]>summary strong{color:var(--bt-danger)}
.dsb-trace-event pre{margin:10px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:text}
.dsb-trace-event .dsb-context-row{margin-top:10px}
.dsb-trace-meta{margin-left:auto;font-size:11px;color:var(--bt-ink-3)}
`

const CATEGORY_LABELS = { all: 'All events', context: 'Context events', tools: 'Tool events', inference: 'Inference events', errors: 'Retries and errors', other: 'Other events' }

export function SessionTraceView({ log, loading, failed, hasMore, paging, target, onLoadEarlier, onRetry, renderModelInput }) {
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const root = useRef(null)
  const entries = useMemo(() => buildSessionTrace(log), [log?.events])
  const selected = useMemo(() => traceFocusSeq(entries, target), [entries, target])
  useEffect(() => { setFilter('all'); setQuery('') }, [target?.nonce])
  useLayoutEffect(() => {
    if (selected === null) return
    root.current?.querySelector?.(`[data-trace-seq="${selected}"]`)?.scrollIntoView?.({ block: 'center' })
  }, [selected, target?.nonce, entries.length])
  const needle = query.trim().toLowerCase()
  const visible = entries.filter(entry => (filter === 'all' || entry.category === filter)
    && (needle === '' || `${entry.type}\n${JSON.stringify(entry.data)}`.toLowerCase().includes(needle)))
  return h('section', { ref: root, className: 'dsb-trace', 'aria-label': t('Trajectory') },
    h('style', null, TRACE_CSS),
    h('div', { className: 'dsb-trace-head' },
      h('p', null, t('Read-only session events. Credentials are hidden.')),
      log?.header?.id ? h('code', null, log.header.id) : null,
      h('div', { className: 'dsb-trace-filters' },
        h(NativeSelect, { className: 'bt-input', value: filter, 'aria-label': t('Filter trajectory'), onChange: event => setFilter(event.target.value) },
          Object.entries(CATEGORY_LABELS).map(([id, label]) => h('option', { key: id, value: id }, t(label)))),
        h('input', { className: 'bt-input', type: 'search', value: query, placeholder: t('Search events'), 'aria-label': t('Search events'), onChange: event => setQuery(event.target.value) }))),
    hasMore ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: paging || loading, onClick: onLoadEarlier }, paging ? t('Loading…') : t('Load earlier')) : null,
    failed ? h('div', { role: 'status' }, t('Couldn’t load this conversation'), ' ', h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onRetry }, t('Retry'))) : null,
    loading ? h('p', { role: 'status' }, t('Loading…')) : null,
    !loading && visible.length === 0 ? h('p', { className: 'bt-note' }, t('No matching events')) : null,
    h('div', { className: 'dsb-trace-list' }, visible.map(entry => h('details', {
      key: entry.id, className: 'dsb-trace-event', 'data-trace-seq': entry.seq, 'data-category': entry.category,
      'data-selected': selected === entry.seq && selected !== null ? '' : undefined,
      ...(selected === entry.seq && selected !== null ? { open: true } : {}),
    },
    h('summary', null,
      h('strong', null, entry.type),
      entry.seq !== null ? h('code', null, `#${entry.seq}`) : null,
      h('span', { className: 'dsb-trace-meta' }, [entry.turn !== null ? `${t('Turn')} ${entry.turn}` : '', entry.step !== null ? `${t('Step')} ${entry.step}` : '', entry.time !== null ? clockLabel(entry.time) : ''].filter(Boolean).join(' · '))),
    entry.context ? h(ContextRow, { row: entry.context }) : null,
    renderModelInput && entry.type === 'step/start' && entry.turn > 0 && entry.step > 0
      ? renderModelInput(entry) : null,
    h('details', null, h('summary', null, t('Event details')), h('pre', null, JSON.stringify(entry.data, null, 2)))))))
}

export function SessionTrace({ sessionId, target, feed, readOnly = false, visible = true, showModelInput = false, presentation = 'events' }) {
  const view = useTraceLog({ sessionId, enabled: visible && Boolean(sessionId), feed, readOnly })
  const rows = useMemo(() => presentation === 'timeline' ? buildTrajectoryRows(view.log.events) : null, [presentation, view.log.events])
  const requestedPages = useRef(0)
  useEffect(() => { requestedPages.current = 0 }, [sessionId, target?.nonce])
  const firstSeq = view.log.events[0]?.seq
  const firstTurn = view.log.events.find(event => Number.isSafeInteger(event.data?.turn))?.data.turn
  const focusIsEarlier = Number.isSafeInteger(target?.seq) ? target.seq < firstSeq : Number.isSafeInteger(target?.turn) && target.turn < firstTurn
  useEffect(() => {
    if (!visible || !focusIsEarlier || !view.hasMore || view.loading || view.paging || view.pageFailed || requestedPages.current >= 40) return
    requestedPages.current += 1
    view.loadEarlier()
  }, [visible, focusIsEarlier, view.hasMore, view.loading, view.paging, view.pageFailed, firstSeq, view.loadEarlier])
  const renderModelInput = showModelInput && visible ? ({ turn, step }) => h(ClassicRecordedModelInput, { key: `${sessionId}:${turn}:${step}`, sessionId, turn, step }) : undefined
  if (presentation === 'timeline') return h(ClassicTrajectory, { key: sessionId, rows, state: view, target, renderModelInput })
  return h(SessionTraceView, { log: view.log, loading: view.loading, failed: view.failed || view.pageFailed,
    hasMore: view.hasMore, paging: view.paging, target,
    onLoadEarlier: () => view.loadEarlier(), onRetry: view.failed ? view.retry : () => view.loadEarlier(),
    renderModelInput,
  })
}

function useTraceLog({ sessionId, enabled, feed, readOnly }) {
  const [view, setView] = useState(() => ({ sessionId, log: emptyLog(), loading: true, failed: false, paging: false, pageFailed: false }))
  const log = useRef(emptyLog())
  const follow = useRef(null)
  const pageRequest = useRef(null)
  const lifetime = useRef(0)
  const resetCursor = useRef(false)
  const resetFollow = useCallback(() => {
    resetCursor.current = true
    pageRequest.current?.abort()
    pageRequest.current = null
    setView(current => ({ ...current, loading: true, failed: false, paging: false, pageFailed: false }))
    follow.current?.reopen()
  }, [])
  useEffect(() => {
    if (!enabled) return undefined
    const own = ++lifetime.current
    if (log.current.header?.id !== sessionId) {
      log.current = emptyLog()
      resetCursor.current = false
    }
    setView({ sessionId, log: log.current, loading: true, failed: false, paging: false, pageFailed: false })
    const handle = openSessionFollow({ sessionId, max: 40, after: () => resetCursor.current ? undefined : log.current.cursor }, (event, frame) => {
      if (lifetime.current !== own) return
      if (event === 'frame') {
        // The trajectory contains durable events; transient audio/token deltas do
        // not create new entries or repaint a recorded request while it streams.
        if (frame?.type === 'assistant-stream') return
        const next = applyFrame(resetCursor.current && frame?.type === 'snapshot' ? emptyLog() : log.current, frame)
        if (next.reopen) { resetFollow(); return }
        resetCursor.current = false
        log.current = next.log
        setView(current => ({ ...current, log: next.log, loading: false, failed: false }))
      } else if (event === 'error' || event === 'lost') {
        setView(current => ({ ...current, loading: false, failed: true }))
      } else if (event === 'end') {
        setView(current => ({ ...current, loading: false, failed: log.current.header === null }))
      }
    })
    follow.current = handle
    const off = feed?.on?.((event, data) => {
      if (readOnly && (event === 'revision' || event === 'hello' && data?.resumed !== true)) {
        resetFollow()
      }
    })
    return () => {
      lifetime.current += 1
      handle.close()
      off?.()
      pageRequest.current?.abort()
      pageRequest.current = null
      if (follow.current === handle) follow.current = null
    }
  }, [sessionId, enabled, feed, readOnly, resetFollow])
  const loadEarlier = useCallback(async () => {
    const beforeSeq = pageBefore(log.current)
    if (!enabled || resetCursor.current || beforeSeq === undefined || pageRequest.current) return
    const own = lifetime.current
    const request = new AbortController()
    pageRequest.current = request
    setView(current => ({ ...current, paging: true, pageFailed: false }))
    try {
      const page = await call('session-page', { sessionId, beforeSeq, maxMessages: 40 }, request.signal)
      if (own !== lifetime.current || request.signal.aborted) return
      log.current = addPage(log.current, page)
      setView(current => ({ ...current, log: log.current, paging: false }))
    } catch {
      if (own === lifetime.current && !request.signal.aborted) setView(current => ({ ...current, paging: false, pageFailed: true }))
    } finally { if (pageRequest.current === request) pageRequest.current = null }
  }, [sessionId, enabled])
  const current = view.sessionId === sessionId ? view : { log: emptyLog(), loading: true, failed: false, paging: false, pageFailed: false }
  return { ...current, hasMore: pageBefore(current.log) !== undefined, loadEarlier, retry: resetFollow }
}
