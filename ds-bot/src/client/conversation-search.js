import { createElement as h, useEffect, useRef, useState } from 'react'
import { t, hostText } from './i18n.js'
import { CloseIcon, SearchIcon, ChevronLeftIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'
import { DialogSurface } from './ui/dialog.js'
import { NativeSelect } from './ui/controls.js'
import { clockLabel } from './text.js'

const EXIT_MS = 160
const SEARCH_DELAY = 220
const hitKey = hit => `${hit.roomId ?? hit.sessionId}#${hit.seq}`

const CSS = `
.bt-cs-filters{display:flex;flex-wrap:wrap;gap:8px;padding:8px 14px;border-bottom:1px solid var(--bt-line)}
.bt-cs-filters label{display:flex;flex:1;min-width:120px;gap:4px;flex-direction:column;font-size:11px;line-height:16px;color:var(--bt-ink-2)}
.bt-cs-filters select,.bt-cs-filters input{width:100%;box-sizing:border-box;min-height:32px;min-width:0;font:inherit;font-size:12px;color:var(--bt-ink);background:var(--bt-card);border:1px solid var(--bt-line);border-radius:8px;padding:4px 8px}
.bt-cs-warning{padding:8px 14px;color:var(--bt-warn);font-size:12px;line-height:16px}
.bt-cs-message{white-space:pre-wrap;overflow-wrap:anywhere}
.bt-cs-message[data-match]{background:var(--bt-accent-soft);border-radius:8px;padding:8px}
`

export function ConversationSearch({ actions, roster, onClose, onOpenHit, initialFilters = {}, includeAgents = false }) {
  const [query, setQuery] = useState(initialFilters.query ?? '')
  const [scope, setScope] = useState(() => {
    if (includeAgents && initialFilters.agentId) return `agent:${initialFilters.agentId}`
    if (initialFilters.roomId) return `room:${initialFilters.roomId}`
    return initialFilters.botId ? `bot:${initialFilters.botId}` : ''
  })
  const [conversationId, setConversationId] = useState(initialFilters.conversationId ?? '')
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState(null)
  const [detail, setDetail] = useState(null)
  const [leaving, setLeaving] = useState(false)
  const generation = useRef(0)
  const pageRequest = useRef(0)
  const mounted = useRef(true)
  const botId = scope.startsWith('bot:') ? scope.slice(4) : undefined
  const roomId = scope.startsWith('room:') ? scope.slice(5) : undefined
  const agentId = includeAgents && scope.startsWith('agent:') ? scope.slice(6) : undefined
  const searchSessions = Boolean(agentId && initialFilters.searchSessions)
  const searchLabel = searchSessions ? t('Search sessions') : t('Search all conversations')
  const bot = roster.bots.find(item => item.id === botId)
  const titleOf = item => {
    if (item.roomId) return item.title
    const owner = roster.bots.find(candidate => candidate.id === item.botId)
    if ((item.isMain || item.conversationId === item.botId || item.id === item.botId) && item.title === 'Main' && !owner?.conversationTitle) return t('Main conversation')
    return item.title === 'New conversation' ? t('New conversation') : item.title || t('Untitled conversation')
  }
  const text = query.trim()
  const filterKey = JSON.stringify([text, scope, conversationId, from, until, includeAgents, searchSessions])
  const close = () => { if (!leaving) { setLeaving(true); setTimeout(onClose, EXIT_MS) } }
  useEscape(close)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current += 1; pageRequest.current += 1 }
  }, [])
  const body = () => ({
    query: text, ...(botId ? { botId } : {}), ...(roomId ? { roomId } : {}),
    ...(includeAgents ? { includeAgents: true } : {}), ...(agentId ? { agentId } : {}),
    ...(searchSessions ? { searchSessions: true } : {}),
    ...(conversationId && botId ? { conversationId } : {}),
    ...(from ? { fromTime: new Date(`${from}T00:00:00`).getTime() } : {}),
    ...(until ? { toTime: new Date(`${until}T23:59:59.999`).getTime() } : {}),
  })
  useEffect(() => {
    const mine = ++generation.current
    pageRequest.current += 1
    setPicked(null)
    setDetail(null)
    setError('')
    setResult(null)
    if (!text) { setBusy(false); return undefined }
    setBusy(true)
    const timer = setTimeout(() => {
      actions.searchConversations(body()).then(value => {
        if (mounted.current && mine === generation.current) { setResult(value); setBusy(false) }
      }, failure => {
        if (mounted.current && mine === generation.current) { setError(failure?.message ?? String(failure)); setBusy(false) }
      })
    }, SEARCH_DELAY)
    return () => clearTimeout(timer)
  }, [filterKey])
  const more = async () => {
    if (busy || !result?.cursor) return
    const mine = generation.current
    const page = ++pageRequest.current
    setBusy(true)
    setError('')
    try {
      const next = await actions.searchConversations({ ...body(), before: result.cursor })
      if (!mounted.current || mine !== generation.current || page !== pageRequest.current) return
      setResult(previous => {
        const seen = new Set(previous.hits.map(hitKey))
        return { ...next, incomplete: previous.incomplete || next.incomplete, hits: [...previous.hits, ...next.hits.filter(hit => !seen.has(hitKey(hit)))] }
      })
    } catch (failure) {
      if (mounted.current && mine === generation.current && page === pageRequest.current) setError(failure?.message ?? String(failure))
    } finally {
      if (mounted.current && mine === generation.current && page === pageRequest.current) setBusy(false)
    }
  }
  const open = async hit => {
    if (hit.field && onOpenHit) {
      try {
        if (await onOpenHit(hit) !== false) close()
      } catch (failure) { setError(failure?.message ?? String(failure)) }
      return
    }
    const mine = ++pageRequest.current
    setPicked(hit)
    setDetail(null)
    setError('')
    try {
      const page = await actions.readConversation(includeAgents ? { ...hit, includeAgents: true } : hit)
      if (mounted.current && mine === pageRequest.current) setDetail(page)
    } catch (failure) {
      if (mounted.current && mine === pageRequest.current) setError(failure?.message ?? String(failure))
    }
  }
  const go = async () => {
    if (!picked || !onOpenHit) return
    try {
      const opened = await onOpenHit(picked)
      if (opened !== false) close()
    } catch (failure) { setError(failure?.message ?? String(failure)) }
  }
  const changeScope = event => { setScope(event.target.value); setConversationId('') }
  const select = (label, value, onChange, children) => h('label', null, t(label), h(NativeSelect, { value, onChange, 'aria-label': t(label) }, children))
  return h('div', { className: 'bt-palette-layer', 'data-leaving': leaving || undefined },
    h('style', null, CSS),
    h('div', { className: 'bt-backdrop', onMouseDown: close }),
    h(DialogSurface, { as: 'section', className: 'bt-palette bt-gs', 'aria-label': searchLabel },
      h('div', { className: 'bt-palette-head' }, h('span', { className: 'bt-palette-glyph' }, h(SearchIcon)),
        h('input', { autoFocus: true, value: query, 'aria-label': searchLabel, placeholder: searchLabel, onChange: event => setQuery(event.target.value) }),
        h('button', { type: 'button', className: 'bt-palette-clear', 'aria-label': t('Close'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'bt-cs-filters' },
        select('Search scope', scope, changeScope, [h('option', { key: 'all', value: '' }, t('All conversations')),
          ...(includeAgents ? roster.agents ?? [] : []).map(agent => h('option', { key: `agent:${agent.id}`, value: `agent:${agent.id}` }, agent.name)),
          ...roster.bots.map(item => h('option', { key: item.id, value: `bot:${item.id}` }, item.name)),
          ...(roster.rooms ?? []).map(room => h('option', { key: room.id, value: `room:${room.id}` }, room.name))]),
        bot ? select('Conversation', conversationId, event => setConversationId(event.target.value), [h('option', { key: 'all', value: '' }, t('All conversations')),
          ...(bot.conversations ?? [{ id: bot.id, title: 'Main', isMain: true }]).map(item => h('option', { key: item.id, value: item.id }, titleOf({ ...item, botId })))]) : null,
        h('label', null, t('From date'), h('input', { type: 'date', value: from, 'aria-label': t('From date'), onChange: event => setFrom(event.target.value) })),
        h('label', null, t('To date'), h('input', { type: 'date', value: until, 'aria-label': t('To date'), onChange: event => setUntil(event.target.value) }))),
      result?.incomplete ? h('p', { className: 'bt-cs-warning', role: 'status' }, t('Some history could not be searched. Try again to include it.')) : null,
      error ? h('p', { className: 'bt-error', role: 'alert' }, hostText(error)) : null,
      h('div', { className: 'bt-gs-body', 'aria-live': 'polite' },
        picked ? h('div', { className: 'bt-gs-detail' },
          h('button', { type: 'button', className: 'bt-gs-back', onClick: () => { pageRequest.current += 1; setPicked(null); setDetail(null); setError('') } }, h(ChevronLeftIcon), t('Back to results')),
          h('div', { className: 'bt-gs-meta' }, [picked.agentName ?? picked.botName, titleOf(picked), clockLabel(picked.time)].filter(Boolean).join(' · ')),
          !detail ? h('p', { role: 'status' }, error ? null : t('Loading…')) : detail.messages.map(message => h('div', {
            key: hitKey(message), className: 'bt-gs-ctx bt-cs-message', 'data-match': message.seq === picked.seq || undefined,
          }, h('div', { className: 'bt-gs-meta' }, `${message.who ?? ''} · #${message.seq}`), message.text)),
          detail?.exact === false ? h('p', { className: 'bt-note' }, t('The original message is unavailable. Nearby saved messages are shown.')) : null)
          : !text ? h('div', { className: 'bt-palette-empty' }, t('Find messages across current and archived conversations.'))
            : !result && busy ? h('div', { className: 'bt-palette-empty', role: 'status' }, t('Searching…'))
              : result?.hits.length === 0 ? h('div', { className: 'bt-palette-empty' }, t('No messages found'))
                : (result?.hits ?? []).map(hit => h('button', { type: 'button', className: 'bt-gs-row', key: hitKey(hit), onClick: () => { void open(hit) } },
                  h('div', { className: 'bt-gs-meta' }, [hit.agentName ?? hit.botName, titleOf(hit), clockLabel(hit.time)].filter(Boolean).join(' · ')),
                  h('div', { className: 'bt-gs-snippet' }, hit.snippet)))),
      h('div', { className: 'bt-gs-foot' },
        h('span', null, result ? t('{count} matches', { count: result.hits.length }) : ''),
        picked ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void go() }, disabled: !detail }, t('Open conversation'))
          : result?.cursor ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void more() }, disabled: busy }, t('Load more')) : null)))
}
